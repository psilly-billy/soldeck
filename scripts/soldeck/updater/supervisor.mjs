// The supervisor `pnpm start` runs (launch.mjs): it starts start.ts, which builds, backs up and runs the web app
// and the worker, and it carries out an update from the app once start.ts has stopped them for it.
//
// Ordinary runs: start.ts is started with an IPC channel and the terminal; this ends with its exit code.
//
// An update (state.mjs has the steps): start.ts prepares it in the running app (checks the release, waits for
// running work), stops the web app and worker, backs the database up, sends `handoff` over IPC and exits with code
// 75. (When the backup fails it sends `restart` instead: nothing changed, and the same version starts again.) Then
// the supervisor, the only Soldeck process left:
// 1. answers on the app's address with the progress page (maintenance-server.mjs);
// 2. swapping: waits on Windows until nothing runs from this folder, moves the build aside, moves the checkout to
//    the release (git-release.mjs);
// 3. installing: pnpm install --frozen-lockfile (install.mjs);
// 4. starting_new: starts the new start.ts with SOLDECK_UPDATE_TARGET. It builds, then, right before it starts the
//    web app and worker, sends `committed` with willMigrate; the supervisor writes `committed`, frees the port and
//    answers `port-free`; verifying: the new start.ts sends `ready` once /api/health is ready, with its version.
//    A new version that is not ready within verifyLimitMs is stopped and rolled back only when it upgrades no
//    schema; one that may be upgrading the database is never stopped by the supervisor (a migration cut off
//    halfway is worse than a slow one): it is told, and keeps waiting;
// 5. done. A failure goes where nextStep says: rollback.mjs and the old start.ts, or a guided repair while the
//    progress page stays up until Ctrl-C.
// When the supervisor starts and finds an update that did not finish (a crash, a closed terminal), it applies the
// same rules first, before it starts anything, unless another supervisor of this folder still runs (owner.mjs):
// then that one carries the update out, and this one leaves without touching it. After a failure that needs a
// person, every start prints the repair steps again until a start answers ready.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { applyRelease, NOTHING_CHANGED_CODES } from './git-release.mjs';
import { killTree, pnpmCommand, runInstall, waitUntilFolderFree } from './install.mjs';
import { startMaintenanceServer } from './maintenance-server.mjs';
import { noteSupervisor, olderLiveSupervisors, processStartTime, supervisorsDir } from './owner.mjs';
import { PHASE_LABELS } from './phase-labels.mjs';
import { forgetSavedBuild, manualRollbackCommands, moveBuildAside, restoreAfterMigrationCommands, rollback } from './rollback.mjs';
import {
  clearRequests, isFinalPhase, LAUNCHER_PROTOCOL, LAUNCHER_PROTOCOL_SETTING, logLine, nextStep, publicState, readState,
  UPDATE_EXIT_CODE, UPDATE_TARGET_SETTING, UPDATER_SETTING, VERIFY_LIMIT_MS, writeState,
} from './state.mjs';

/** How long after a stop signal a second one counts as the same press (stop-warning.ts has the same rule). */
const SIGNAL_REPEAT_MS = 750;

class HardStop extends Error {}

/** The arguments for the start of a new or restored version: no browser is opened again (the page reloads itself). */
export function argsWithoutOpen(args) {
  return [...args.filter(arg => arg !== '--open' && arg !== '--no-open'), '--no-open'];
}

const BEFORE_HANDOFF = new Set(['requested', 'preparing', 'waiting_for_work', 'stopping', 'backing_up']);
/** The phase start.ts hands over in: the web app and worker stopped, the database backed up. */
const HANDOFF_PHASE = 'backing_up';
/** Failures after which each start prints the repair steps again, until a start answers ready. */
const REMIND = new Set(['failed_after_migration', 'needs_manual_repair']);

/** What the user reads when the supervisor finds an update that did not finish. */
function interruptedMessage(record) {
  if (BEFORE_HANDOFF.has(record.phase)) return `Soldeck stopped before the update to ${record.to} began. Nothing was changed.`;
  return `The update to ${record.to} was interrupted (${PHASE_LABELS[record.phase] ?? record.phase}).`;
}

export class Supervisor {
  /**
   * @param {object} options
   * - rootDir, args (for start.ts), env, platform;
   * - html: the progress page; startCommand(args): `{ command, args }` for start.ts (tests: a fake);
   * - pnpm: `{ command, args }` (tests: a fake); deps: replacements of applyRelease, waitUntilFolderFree,
   *   runInstall, rollback steps (tests); out: `{ log, error }`;
   * - verifyLimitMs; waitAfterFailure: keep the progress page up until a stop signal after a failure that needs a
   *   person (false in tests).
   */
  constructor(options) {
    this.rootDir = options.rootDir;
    this.args = options.args ?? [];
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.html = options.html;
    this.startCommand = options.startCommand ?? (args => ({
      command: process.execPath, args: ['--import', 'tsx', join(this.rootDir, 'scripts', 'soldeck', 'start.ts'), ...args],
    }));
    this.pnpm = options.pnpm ?? pnpmCommand(this.env);
    this.deps = options.deps ?? {};
    this.out = options.out ?? { log: line => console.log(line), error: line => console.error(line) };
    this.verifyLimitMs = options.verifyLimitMs ?? VERIFY_LIMIT_MS;
    this.waitAfterFailure = options.waitAfterFailure ?? true;
    /** The update in progress (state.mjs record), or null. */
    this.record = null;
    this.child = null;
    this.maintenance = null;
    this.handoffInfo = null;
    this.stopRequested = false;
    /** When each kind of stop signal last counted (onSignal). */
    this.lastSignalAt = new Map();
    this.settled = false;
    this.forget = () => undefined;
    this.abort = new AbortController();
    this.hardStop = new Promise((_, reject) => {
      this.abort.signal.addEventListener('abort', () => reject(new HardStop()), { once: true });
    });
    this.hardStop.catch(() => undefined);
  }

  log(line) {
    logLine(this.rootDir, line);
  }

  say(line) {
    this.out.log(line);
    this.log(line);
  }

  /** Moves the update on by `event` and writes the state before the step starts. */
  step(event) {
    this.record = nextStep(this.record, { at: new Date().toISOString(), ...event });
    writeState(this.rootDir, this.record);
    this.log(`Update ${this.record.id}: ${this.record.phase}${this.record.message ? ` (${this.record.message})` : ''}`);
    if (!isFinalPhase(this.record.phase) && event.type === 'ok') this.out.log(`Update: ${PHASE_LABELS[this.record.phase]}...`);
    return this.record;
  }

  patch(fields) {
    this.record = { ...this.record, ...fields, updatedAt: new Date().toISOString() };
    writeState(this.rootDir, this.record);
  }

  /** A stop signal (Ctrl-C, SIGTERM, ...). `forward`: hand it to start.ts (macOS/Linux; Windows' console did). */
  onSignal(signal, forward) {
    // One press can arrive twice (the terminal and pnpm): the same kind of signal again within SIGNAL_REPEAT_MS is
    // that press. A different kind (SIGTERM after SIGINT) is a new request.
    const now = Date.now();
    const last = this.lastSignalAt.get(signal);
    if (last !== undefined && now - last >= 0 && now - last < SIGNAL_REPEAT_MS) return;
    this.lastSignalAt.set(signal, now);
    const updating = this.record && !isFinalPhase(this.record.phase);
    if (this.child && !this.child.exited && !this.child.gone) {
      this.child.signalled = true;
      if (updating) this.stopRequested = true;
      if (forward) {
        try { this.child.process.kill(signal); } catch { /* gone */ }
      }
      return;
    }
    if (!updating && !this.waitingForStop) return;
    if (this.stopRequested || this.waitingForStop) {
      this.out.log('Stopping now, as asked.');
      this.abort.abort();
      return;
    }
    this.stopRequested = true;
    this.out.log('Soldeck is in the middle of an update: it puts the previous version back, then stops. '
      + 'Press Ctrl-C again to stop at once (the next pnpm start finishes putting it back).');
  }

  /** The parent (pnpm) went away: stop what runs here and leave; the next start recovers the update. */
  abandon() {
    this.abort.abort();
  }

  /** Waits for `promise`, or a second stop signal (HardStop). */
  guard(promise) {
    return Promise.race([promise, this.hardStop]);
  }

  /** The JSON the progress page polls: the shape of GET /api/update/status. */
  statusNow() {
    const record = readState(this.rootDir) ?? this.record;
    return {
      enabled: this.handoffInfo?.status?.enabled ?? true,
      current: this.handoffInfo?.status?.current ?? record?.from ?? 'unknown',
      channel: this.handoffInfo?.status?.channel ?? 'stable',
      canUpdate: { ok: false, reason: 'An update is running.' },
      ...(record ? { state: publicState(record) } : {}),
    };
  }

  async openProgressPage() {
    if (this.maintenance || !this.handoffInfo || !this.html) return;
    try {
      this.maintenance = await startMaintenanceServer({
        port: this.handoffInfo.port, keyHash: this.handoffInfo.keyHash, html: this.html, readStatus: () => this.statusNow(),
      });
    } catch (error) {
      this.log(`The progress page could not be served on port ${this.handoffInfo.port}: ${error.message}`);
    }
  }

  async closeProgressPage() {
    const server = this.maintenance;
    this.maintenance = null;
    if (server) await server.close();
  }

  /** Runs start.ts once. Resolves `{ code, signal, handoff }` when it has exited. */
  runStart(target, again = false) {
    const env = { ...this.env, [UPDATER_SETTING]: '1', [LAUNCHER_PROTOCOL_SETTING]: LAUNCHER_PROTOCOL };
    delete env[UPDATE_TARGET_SETTING];
    if (target) env[UPDATE_TARGET_SETTING] = target;
    const { command, args } = this.startCommand(target || again ? argsWithoutOpen(this.args) : this.args);
    return new Promise(resolve => {
      const child = spawn(command, args, { cwd: this.rootDir, env, stdio: ['inherit', 'inherit', 'inherit', 'ipc'], windowsHide: false });
      // verifyTimer: the limit for `ready` (onMessage). It belongs to this child: cleared when it answers ready and
      // when it exits, and its callback acts only on this child while it is still being verified.
      // `gone`: the process has ended (nothing left to stop or signal). `exited`: its end is read too ('close'), so
      // every message it sent has arrived. A `ready` it sent just before exiting still counts: 'exit' can come
      // before that message, 'close' never does.
      const entry = {
        process: child, spawned: false, gone: false, exited: false, handoff: null, restart: false, notStarted: false, signalled: false, verifyTimer: undefined,
      };
      this.child = entry;
      let settled = false;
      const settle = result => {
        if (settled) return;
        settled = true;
        entry.exited = true;
        clearTimeout(entry.verifyTimer);
        resolve(result);
      };
      child.on('spawn', () => { entry.spawned = true; });
      child.on('message', message => void this.onMessage(entry, message));
      // 'error' means start.ts could not be started only before it ran. Once it runs, an error is about the IPC
      // channel (an answer written as it exits: EPIPE), and its end comes with 'close', after its last messages:
      // ending here would read the run before `not-started` or `handoff` arrived.
      child.on('error', error => {
        if (entry.spawned) {
          this.log(`start.ts: ${error.message} (its end is waited for)`);
          return;
        }
        this.out.error(`Soldeck could not be started: ${error.message}`);
        settle({ code: 1, signal: null, handoff: null, restart: false, notStarted: false, signalled: entry.signalled });
      });
      child.on('exit', () => {
        entry.gone = true;
      });
      // 'close' comes once the IPC channel is closed too, so every message start.ts sent has arrived.
      child.on('close', (code, signal) => {
        settle({ code, signal, handoff: entry.handoff, restart: entry.restart, notStarted: entry.notStarted, signalled: entry.signalled });
      });
    });
  }

  /**
   * Sends start.ts an answer. It may be exiting at that moment: the write then fails (EPIPE), which the callback
   * takes, so it never comes back as the child's 'error' event.
   */
  answer(entry, message) {
    if (!entry.process.connected) return;
    try {
      entry.process.send(message, error => {
        if (error) this.log(`start.ts did not get ${message.type}: ${error.message}`);
      });
    } catch (error) {
      this.log(`start.ts did not get ${message.type}: ${error.message}`);
    }
  }

  /** Whether `entry` is the start.ts that runs now, still running, while the update is in `phase`. */
  current(entry, phase) {
    return this.child === entry && !entry.exited && this.record?.phase === phase;
  }

  async onMessage(entry, message) {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'phase' && typeof message.phase === 'string') {
      this.log(`start.ts: ${message.phase}${typeof message.detail === 'string' ? ` (${message.detail})` : ''}`);
    } else if (message.type === 'handoff') {
      entry.handoff = message;
    } else if (message.type === 'restart') {
      entry.restart = true;
    } else if (message.type === 'not-started') {
      // The new start.ts ends without having started its web app and worker (no `port-free` in time).
      entry.notStarted = true;
    } else if (message.type === 'committed') {
      if (!this.current(entry, 'starting_new')) {
        this.answer(entry, { type: 'port-free' });
        return;
      }
      this.step({ type: 'ok', patch: { willMigrate: message.willMigrate !== false } });
      await this.closeProgressPage();
      // The new start.ts may have ended while the page closed: then the run loop settles the update from `committed`.
      if (!this.current(entry, 'committed')) return;
      this.answer(entry, { type: 'port-free' });
      this.step({ type: 'ok' });
      clearTimeout(entry.verifyTimer);
      entry.verifyTimer = setTimeout(() => this.onVerifyLimit(entry), this.verifyLimitMs);
      entry.verifyTimer.unref?.();
    } else if (message.type === 'ready') {
      clearTimeout(entry.verifyTimer);
      entry.verifyTimer = undefined;
      if (!this.current(entry, 'verifying')) {
        this.settleReminder();
        return;
      }
      if (message.version !== this.record.to) {
        this.versionMismatch = String(message.version).slice(0, 64);
        this.stopChild(entry);
        return;
      }
      this.verifyTimedOut = false;
      this.step({ type: 'ok', message: `Soldeck updated from ${this.record.from} to ${this.record.to}.` });
      this.say(`Soldeck ${this.record.to} is running. The update is done.`);
      forgetSavedBuild(this.rootDir);
      clearRequests(this.rootDir);
      this.record = null;
    }
  }

  /**
   * The new version did not answer ready within verifyLimitMs. Without a schema upgrade it is stopped (then rolled
   * back). With one it is left running: it may be upgrading the database, and stopping that halfway is the one
   * outcome worse than waiting. The user is told, and can stop it with Ctrl-C.
   */
  onVerifyLimit(entry) {
    entry.verifyTimer = undefined;
    if (!this.current(entry, 'verifying')) return;
    const minutes = Math.round(this.verifyLimitMs / 60_000);
    if (this.record.willMigrate !== false) {
      const line = `Soldeck ${this.record.to} has not answered ready within ${minutes} minutes. It may still be upgrading the database, `
        + 'so it is left running: stopping it now could leave the database half upgraded. Its output is above; '
        + 'press Ctrl-C to stop it (Soldeck then shows how to restore the backup from before the update).';
      this.out.error(line);
      this.patch({ message: line });
      this.log(line);
      return;
    }
    this.verifyTimedOut = true;
    this.stopChild(entry);
  }

  /** A start answered ready: a failed update that needed a person is no longer reminded of at the next start. */
  settleReminder() {
    if (this.settled) return;
    this.settled = true;
    const saved = readState(this.rootDir);
    if (!saved || !REMIND.has(saved.phase) || saved.settledAt) return;
    try {
      writeState(this.rootDir, { ...saved, settledAt: new Date().toISOString() });
    } catch {
      // Reminded once more at the next start.
    }
  }

  stopChild(entry) {
    if (entry.exited || entry.gone) return;
    if (this.platform === 'win32') killTree(entry.process.pid, 'win32');
    else try { entry.process.kill('SIGTERM'); } catch { /* gone */ }
  }

  /** After a step failed: where nextStep says. Answers what to do next: `{ start }` or `{ exit }`. */
  async afterFailure() {
    const record = this.record;
    if (record.phase === 'failed_before_stop') return this.stopRequested ? { exit: 130 } : { start: null };
    if (record.phase === 'failed_after_migration') {
      this.patch({
        repair: restoreAfterMigrationCommands(record),
        ...(record.message ? {} : { message: `Soldeck ${record.to} started upgrading the database, then did not start.` }),
      });
      this.printRepair(this.record, 'The update stopped after the new version started upgrading the database. Soldeck does not undo that by itself.');
      return this.holdForRepair();
    }
    // rolling_back
    await this.openProgressPage();
    this.say(`Putting Soldeck ${record.from} back${record.message ? `: ${record.message}` : '.'}`);
    let result;
    try {
      result = await this.guard((this.deps.rollback ?? rollback)({
        rootDir: this.rootDir, record, pnpm: this.pnpm, log: line => this.log(line), deps: this.deps,
      }));
    } catch (error) {
      if (error instanceof HardStop) return this.leaveNow();
      result = { ok: false, step: 'unexpected', detail: error.message };
    }
    if (result.ok) {
      this.step({ type: 'ok' });
      this.say(`Soldeck ${record.from} is back.`);
      this.record = null;
      await this.closeProgressPage();
      return this.stopRequested ? { exit: 130 } : { start: null };
    }
    const moved = result.step === 'moved';
    this.step({
      type: 'fail',
      message: `${record.message ? `${record.message} ` : ''}${moved ? 'Soldeck did not put the previous version back' : 'Putting the previous version back failed too'} (${result.detail}).`,
      patch: { repair: moved ? ['git status', ...manualRollbackCommands(record)] : manualRollbackCommands(record) },
    });
    this.printRepair(this.record, moved
      ? 'Soldeck did not put the previous version back: this folder was moved to another commit. Look at it first (git status); the commands below throw away what is not committed.'
      : 'Soldeck could not put the previous version back by itself.');
    return this.holdForRepair();
  }

  /** The repair steps of a failed update, in the terminal (and the log). */
  printRepair(record, headline) {
    this.out.error(`\n${headline}`);
    if (record.message) this.out.error(`  ${record.message}`);
    if (record.backupFile) this.out.error(`  The database backup from before the update: ${record.backupFile}`);
    this.out.error('  In this folder, run:');
    for (const line of record.repair ?? []) this.out.error(`    ${line}`);
    if (record.phase === 'failed_after_migration') this.out.error(`  To try Soldeck ${record.to} again instead, run pnpm start.`);
    this.out.error('  The full log is in .local/logs/update.log.\n');
    this.log(`Repair: ${(record.repair ?? []).join(' | ')}`);
  }

  /** Keeps the progress page (with the repair steps) up until a stop signal; then ends with exit code 1. */
  async holdForRepair() {
    if (!this.waitAfterFailure) {
      await this.closeProgressPage();
      return { exit: 1 };
    }
    await this.openProgressPage();
    if (this.maintenance) {
      this.out.error('Soldeck stays stopped; its page shows these steps. Press Ctrl-C to close it.');
      this.waitingForStop = true;
      await this.hardStop.catch(() => undefined);
    }
    await this.closeProgressPage();
    return { exit: 1 };
  }

  async leaveNow() {
    this.out.error('Stopped in the middle of the update. The next pnpm start finishes putting the previous version back.');
    this.log('Stopped during the update (a second stop signal).');
    await this.closeProgressPage();
    return { exit: 130 };
  }

  /** The update after start.ts handed over: swapping, installing, then the new start.ts (`{ start: version }`). */
  async handoff(message) {
    const saved = readState(this.rootDir);
    const record = message.record && typeof message.record === 'object' ? message.record : null;
    if (!record || !saved || saved.id !== record.id || saved.phase !== HANDOFF_PHASE) {
      this.out.error('start.ts stopped for an update, but the update is not recorded as it should be. Nothing was changed.');
      if (saved && !isFinalPhase(saved.phase)) {
        this.record = saved;
        this.step({ type: 'crash', message: interruptedMessage(saved) });
        return this.afterFailure();
      }
      return { exit: 1 };
    }
    this.record = { ...saved, ...record, phase: HANDOFF_PHASE };
    this.handoffInfo = {
      port: Number(message.port), keyHash: typeof message.keyHash === 'string' ? message.keyHash : '',
      status: message.status && typeof message.status === 'object' ? message.status : null,
    };
    if (this.stopRequested) {
      this.step({ type: 'fail', message: `Soldeck was stopped before the update to ${this.record.to} began. Nothing was changed.` });
      return { exit: 130 };
    }
    await this.openProgressPage();
    this.step({ type: 'ok' });
    try {
      const running = await this.guard((this.deps.waitUntilFolderFree ?? waitUntilFolderFree)(this.rootDir));
      if (running.length) {
        throw new Error(`programs still run from this folder (${running.map(entry => `${entry.name} ${entry.pid}`).join(', ')}), so its files cannot be replaced`);
      }
      const moved = moveBuildAside(this.rootDir);
      this.log(moved ? 'The previous build was moved aside.' : 'There was no previous build to move aside.');
      await this.guard((this.deps.applyRelease ?? applyRelease)({
        rootDir: this.rootDir, commit: this.record.commit, oldHead: this.record.oldHead, oldBranch: this.record.oldBranch ?? null,
        version: this.record.to, log: line => this.log(line),
      }));
    } catch (error) {
      if (error instanceof HardStop) return this.leaveNow();
      // Refused before git changed a file: there is no checkout to undo, only the build moved aside.
      const nothingChanged = NOTHING_CHANGED_CODES.includes(error?.code);
      this.step({
        type: 'fail', message: `The new version's files could not be put in place: ${error.message}`,
        ...(nothingChanged ? { patch: { nothingChanged: true } } : {}),
      });
      return this.afterFailure();
    }
    if (this.stopRequested) {
      this.step({ type: 'fail', message: 'Stopped during the update, as asked.' });
      return this.afterFailure();
    }
    this.step({ type: 'ok' });
    let install;
    try {
      install = await this.guard((this.deps.runInstall ?? runInstall)({ rootDir: this.rootDir, pnpm: this.pnpm, signal: this.abort.signal }));
    } catch (error) {
      if (error instanceof HardStop) return this.leaveNow();
      install = { ok: false, detail: error.message };
    }
    if (!install.ok) {
      this.step({ type: 'fail', message: `Installing the new version's dependencies failed (${install.detail}).` });
      return this.afterFailure();
    }
    if (this.stopRequested) {
      this.step({ type: 'fail', message: 'Stopped during the update, as asked.' });
      return this.afterFailure();
    }
    this.step({ type: 'ok' });
    return { start: this.record.to };
  }

  /** At start-up: an update that did not finish is settled before anything starts. Answers `{ start }` or `{ exit }`. */
  async recoverAtBoot() {
    const saved = readState(this.rootDir);
    if (!saved || isFinalPhase(saved.phase)) {
      clearRequests(this.rootDir);
      if (saved && REMIND.has(saved.phase) && !saved.settledAt && saved.repair?.length) {
        this.printRepair(saved, saved.phase === 'needs_manual_repair'
          ? `The update to ${saved.to} still needs the steps below (Soldeck starts as it is now).`
          : `The update to ${saved.to} stopped after the new version started upgrading the database. If you have not yet, restore as below.`);
      }
      return { start: null };
    }
    this.record = saved;
    this.say(interruptedMessage(saved));
    this.step({ type: 'crash', message: interruptedMessage(saved) });
    clearRequests(this.rootDir);
    if (this.record.phase === 'failed_before_stop') {
      this.record = null;
      return { start: null };
    }
    const outcome = await this.afterFailure();
    if (this.record?.phase === 'failed_after_migration') return { exit: 1 };
    return outcome;
  }

  /** The whole run. Resolves `{ code, signal }` for the exit of `pnpm start`. */
  async run() {
    const deps = {
      startTime: this.deps.processStartTime ?? processStartTime,
      ...(this.deps.processAlive ? { alive: this.deps.processAlive } : {}),
      ...(this.deps.bootTime ? { boot: this.deps.bootTime } : {}),
    };
    // This start's note first, then the others: of two starts at once, only the older one goes on (owner.mjs).
    const { note, forget } = noteSupervisor(this.rootDir, { startTime: deps.startTime, ...(deps.boot ? { boot: deps.boot } : {}) });
    this.forget = forget;
    // Another pnpm start of this folder runs an update: leave it to that one, and change nothing here.
    const saved = readState(this.rootDir);
    if (saved && !isFinalPhase(saved.phase)) {
      const others = olderLiveSupervisors(this.rootDir, note, deps);
      if (others.length) {
        this.forget();
        this.out.error(`An update is running in another terminal (pnpm start, process ${others.map(other => other.pid).join(', ')}): `
          + `Soldeck is being updated to ${saved.to}. Wait for it to finish there; this start changed nothing.`);
        this.out.error(`If no other pnpm start of this folder is running, delete ${others.map(other => join(supervisorsDir(this.rootDir), `${other.pid}.json`)).join(' and ')}, then run pnpm start again.`);
        return { code: 1 };
      }
    }
    try {
      return await this.runNoted();
    } finally {
      this.forget();
    }
  }

  async runNoted() {
    let next;
    try {
      next = await this.recoverAtBoot();
    } catch (error) {
      if (error instanceof HardStop) return { code: 130 };
      throw error;
    }
    for (;;) {
      if (next.exit !== undefined) return { code: next.exit };
      if (this.abort.signal.aborted) return { code: 130 };
      // The new version's start.ts builds while the progress page stays up; it frees the port with `committed`.
      if (next.start) await this.openProgressPage();
      const result = await this.runStart(next.start, next.again === true);
      this.child = null;
      if (this.record && !isFinalPhase(this.record.phase)) {
        // The new version's start.ts ended before it was ready.
        await this.closeProgressPage().catch(() => undefined);
        const why = this.verifyTimedOut ? `Soldeck ${this.record.to} did not become ready within ${Math.round(this.verifyLimitMs / 60_000)} minutes.`
          : this.versionMismatch ? `The started version says it is ${this.versionMismatch}, not ${this.record.to}.`
          : this.stopRequested ? 'Stopped during the update, as asked.'
          : `Soldeck ${this.record.to} stopped while starting (${result.signal ?? `exit code ${result.code}`}); the end of its output is above, the build's in .local/logs/web-build.log.`;
        this.verifyTimedOut = false;
        this.versionMismatch = undefined;
        // It said it started nothing: nothing upgraded the schema, so the previous version can come back.
        this.step({ type: 'fail', message: why, ...(result.notStarted ? { patch: { willMigrate: false } } : {}) });
        try {
          next = await this.afterFailure();
        } catch (error) {
          if (error instanceof HardStop) return { code: 130 };
          throw error;
        }
        continue;
      }
      if (result.code === UPDATE_EXIT_CODE && result.restart) {
        // start.ts stopped the web app and worker for an update, then it could not go on (the backup failed):
        // nothing changed, and the same version starts again. The state says why.
        const state = readState(this.rootDir);
        if (result.signalled || this.abort.signal.aborted) {
          // Ctrl-C (or another stop signal) while it stopped: stop, as asked, instead of starting again.
          this.say(`The update did not start${state?.message ? `: ${state.message}` : '.'} Stopped, as asked.`);
          return { code: 130 };
        }
        this.say(`The update did not start${state?.message ? `: ${state.message}` : '.'} Starting Soldeck again.`);
        // The browser tab is still open on Soldeck's address: no new one.
        next = { start: null, again: true };
        continue;
      }
      if (result.code === UPDATE_EXIT_CODE && result.handoff) {
        try {
          next = await this.handoff(result.handoff);
        } catch (error) {
          if (error instanceof HardStop) return { code: 130 };
          throw error;
        }
        continue;
      }
      // start.ts ended without handing over while an update was being prepared (stopped, crashed): settle it.
      const saved = readState(this.rootDir);
      if (saved && !isFinalPhase(saved.phase) && BEFORE_HANDOFF.has(saved.phase)) {
        this.record = saved;
        this.step({ type: 'crash', message: interruptedMessage(saved) });
        this.record = null;
      }
      return { code: result.code, signal: result.signal };
    }
  }
}

export async function runSupervisor(options) {
  return new Supervisor(options).run();
}
