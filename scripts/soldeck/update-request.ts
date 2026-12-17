// The part of an update from the app that runs in pnpm start's start.ts, while the app still runs, and start.ts's
// side of the protocol with the supervisor (launch.mjs, updater/supervisor.mjs).
//
// The web app writes a request (`.local/update/request.json`, `{ id, version }`) and the state `requested`. Here,
// with the code that is installed now (never the release's):
// - preparing: the release list is asked again (the release must still be the newest), this copy is checked (a clean
//   clone of the official repository, started by pnpm start, no other start of this folder), and the release tag is
//   fetched and checked (updater/git-release.mjs: signed by a release key, a fast-forward of this copy, ...). Then
//   the new version's packages are downloaded into pnpm's store (updater/prefetch.mjs), so the install after the
//   stop has less to do. Only a help: when it fails the update goes on, and a cancel stops it;
// - waiting_for_work: running work in Google Cloud (stop-warning.ts's ACTIVE_WORK_QUERIES) is waited for: none,
//   twice two seconds apart, looked at again right before anything stops. The user can cancel until here
//   (`.local/update/cancel.json`), and a cancel is looked for once more after `stopping` is written;
// - stopping: start.ts stops the web app and worker the gentle way, as Ctrl-C does (the worker finishes what it
//   does), and waits until they have;
// - backing_up: then, with nothing writing to the database, a backup of it at its current schema version, of the
//   kind taken before a schema upgrade. Always, whatever SOLDECK_AUTO_BACKUP says: an update that upgrades the
//   schema and then fails is restored from it. The new version's start counts this backup, and only this one, as
//   the backup before its schema upgrade (backup-run.ts backupBeforeMigration `updateBackup`). Then the supervisor
//   is told what it needs (the update, the port, a SHA-256 of the access key for its progress page), and start.ts
//   exits with code 75.
// Each step is written to the state before it starts. A failure here changed nothing: failed_before_stop. After
// the web app and worker stopped, start.ts then asks the supervisor to start the same version again (`restart`).
import { createHash } from 'node:crypto';
import { accessDirectory, readOrCreateAccessKey } from '../../packages/core/src/local-access-key';
import { databaseUrlFromEnv } from '../../packages/db/src/local-database-url';
import { displayPath, restoreInstructions } from './backup-commands';
import { BackupFailed, planBackup, readSchemaState, systemBackupDeps, writeBackup, type MigrationBackupOutcome } from './backup-run';
import { otherRunningStarts } from './start-build';
import { readActiveWorkViaUrl, type ActiveWork } from './stop-warning';
import { getUpdateStatus, type UpdateStatus } from './update-check';
import { prepareRelease, type PreparedRelease } from './updater/git-release.mjs';
import { pnpmCommand } from './updater/install.mjs';
import { prefetchPackages, type PrefetchResult } from './updater/prefetch.mjs';
import { isReleaseVersion } from './updater/version.mjs';
import {
  cancelRequested, clearRequests, LAUNCHER_PROTOCOL, LAUNCHER_PROTOCOL_SETTING, logLine, nextStep, readState, takeRequest,
  UPDATE_EXIT_CODE, UPDATE_TARGET_SETTING, UPDATER_SETTING, writeState, type UpdateEvent, type UpdateRecord,
} from './updater/state.mjs';

type Env = Record<string, string | undefined>;

// ---------------------------------------------------------------------------------------------------------
// The protocol with the supervisor
// ---------------------------------------------------------------------------------------------------------

/** start.ts's line to the supervisor. Null when start.ts was not started by it (then nothing here runs). */
export interface LauncherLink {
  /** The version this start.ts must turn out to be: set for the start of a new version after an update. */
  target: string | null;
  send(message: Record<string, unknown>): Promise<void>;
  /**
   * Right before the web app and worker start (which may upgrade the schema): tells the supervisor, which writes
   * `committed` and frees the port its progress page held. Resolves once it has (true), or after `timeoutMs` (false).
   */
  commit(willMigrate: boolean, timeoutMs?: number): Promise<boolean>;
  /** The new version answers ready (once). */
  ready(version: string | null): void;
}

interface IpcProcess {
  send?: NodeJS.Process['send'];
  on(event: 'message', listener: (message: unknown) => void): unknown;
  off(event: 'message', listener: (message: unknown) => void): unknown;
  channel?: { unref(): void } | undefined;
}

/** The link when the supervisor started this process (its settings and an IPC channel), else null. */
export function connectLauncher(env: Env, proc: IpcProcess = process): LauncherLink | null {
  if (env[UPDATER_SETTING] !== '1' || env[LAUNCHER_PROTOCOL_SETTING] !== LAUNCHER_PROTOCOL || typeof proc.send !== 'function') return null;
  // The channel alone must not keep start.ts running.
  proc.channel?.unref();
  const wanted = env[UPDATE_TARGET_SETTING];
  const send = (message: Record<string, unknown>) => new Promise<void>(resolve => {
    try {
      proc.send!(message, undefined, undefined, () => resolve());
    } catch {
      resolve();
    }
  });
  let readySent = false;
  return {
    target: isReleaseVersion(wanted) ? wanted! : null,
    send,
    commit: (willMigrate, timeoutMs = 15_000) => new Promise<boolean>(resolve => {
      const listener = (message: unknown) => {
        if ((message as { type?: unknown } | null)?.type !== 'port-free') return;
        clearTimeout(timer);
        proc.off('message', listener);
        resolve(true);
      };
      const timer = setTimeout(() => {
        proc.off('message', listener);
        resolve(false);
      }, timeoutMs);
      proc.on('message', listener);
      void send({ type: 'committed', willMigrate });
    }),
    ready: version => {
      if (readySent) return;
      readySent = true;
      void send({ type: 'ready', version });
    },
  };
}

/**
 * Whether starting the web app and worker will upgrade the schema, from the decision of the backup before a schema
 * upgrade: only a current schema, a newer one (refused before anything changes) or a database Soldeck never set up
 * is left as it is. A database that could not be read counts as upgraded: never a rollback onto a newer schema.
 */
export function willMigrateAfter(outcome: MigrationBackupOutcome): boolean {
  if (outcome.outcome !== 'not_needed') return true;
  return !['current', 'newer', 'not_soldeck'].includes(outcome.decision.why);
}

// ---------------------------------------------------------------------------------------------------------
// The steps while the app runs
// ---------------------------------------------------------------------------------------------------------

/** The backup the update took: its file and how to restore it, or that the database had no Soldeck data yet. */
export type UpdateBackup = { backupFile: string; restoreCommands: string[] } | { databaseWasEmpty: true } | { notSoldeck: true };

export interface UpdateRequestDeps {
  /** The release list asked again, and this copy checked; without the update that runs. */
  recheck(): Promise<UpdateStatus>;
  prepare(version: string, current: string, log: (line: string) => void): Promise<PreparedRelease>;
  /** Downloads the release's packages ahead (best effort; never throws). `signal`: the update was cancelled. */
  prefetch(release: PreparedRelease, log: (line: string) => void, signal: AbortSignal): Promise<PrefetchResult>;
  activeWork(): Promise<ActiveWork>;
  backup(): Promise<UpdateBackup>;
  keyHash(): string;
  sleep(ms: number): Promise<void>;
}

export interface UpdateRequestContext {
  rootDir: string;
  env: Env;
  port: number;
  link: LauncherLink;
  /** Whether start.ts is stopping (Ctrl-C, a child that exited): no update then. */
  isStopping(): boolean;
  /** Stops the web app and worker the way Ctrl-C does (start.ts stopAll('update')); resolves once they have stopped. */
  stopForUpdate(): Promise<void>;
  /** Whether a stop signal came after stopForUpdate began: the update is given up, and start.ts ends. */
  interrupted(): boolean;
  /** Ends start.ts with this exit code (75: the supervisor takes over, or starts the same version again). */
  exit(code: number): void;
  say(line: string): void;
  deps?: Partial<UpdateRequestDeps>;
}

/** What the app shows while the new version's packages download. */
export const PREFETCH_MESSAGE = 'Downloading the new version\'s packages while Soldeck keeps running, so it is stopped for less time.';
/** How often a cancel (or a stop of Soldeck) is looked for while the packages download. */
const PREFETCH_WATCH_MS = 500;

const firstLine = (error: unknown) => (error instanceof Error ? error.message : String(error)).split(/\r?\n/)[0]!.slice(0, 500);

/**
 * The backup before the update, taken after the web app and worker stopped: of the pre-upgrade kind, at the schema
 * version the database has now. Taken whatever SOLDECK_AUTO_BACKUP says. Throws when it cannot be taken.
 */
async function backupBeforeUpdate(rootDir: string, env: Env): Promise<UpdateBackup> {
  const schema = await readSchemaState(databaseUrlFromEnv(env), rootDir);
  if (schema.state === 'unreachable') throw new Error(`the database could not be read (${schema.reason})`);
  if (schema.state === 'empty') return { databaseWasEmpty: true };
  // Not Soldeck's: the new version refuses it before it changes anything, as the old one does.
  if (schema.state === 'not_soldeck') return { notSoldeck: true };
  const deps = systemBackupDeps();
  try {
    const plan = await planBackup(rootDir, env, deps);
    const written = await writeBackup({
      rootDir, env, deps, plan, naming: { kind: 'pre-migration', schemaVersion: schema.version, installId: schema.installId ?? null },
    });
    const backupFile = displayPath(rootDir, written.file);
    const viaDocker = plan.route.kind === 'container' || plan.route.kind === 'shared';
    const restoreCommands = restoreInstructions({
      composeDb: plan.route.kind === 'container', target: plan.target, file: backupFile,
      shell: viaDocker && process.platform === 'win32' ? 'powershell' : 'posix',
      ...(plan.route.kind === 'shared' ? { container: plan.route.container.name } : {}),
    });
    return { backupFile, restoreCommands };
  } catch (error) {
    if (error instanceof BackupFailed) throw new Error(`the backup of the database failed: ${error.message}${error.fix.length ? ` ${error.fix.join(' ')}` : ''}`, { cause: error });
    throw error;
  }
}

/** The state's fields for a backup the update took. */
function backupFields(backup: UpdateBackup): Partial<UpdateRecord> {
  if ('backupFile' in backup) return { backupFile: backup.backupFile, restoreCommands: backup.restoreCommands };
  if ('databaseWasEmpty' in backup) return { databaseWasEmpty: true };
  return {};
}

function defaultDeps(ctx: UpdateRequestContext): UpdateRequestDeps {
  return {
    recheck: async () => {
      const others = otherRunningStarts(ctx.rootDir);
      return getUpdateStatus({
        rootDir: ctx.rootDir, env: ctx.env, refresh: 'force', state: 'skip',
        supervisor: others.length
          ? { ok: false, reason: 'Another pnpm start of this folder is running. Stop it first: an update would change the files it runs from.' }
          : { ok: true },
      });
    },
    prepare: (version, current, log) => prepareRelease({ rootDir: ctx.rootDir, version, current, log }),
    prefetch: (release, log, signal) => prefetchPackages({
      rootDir: ctx.rootDir, commit: release.commit, pnpm: pnpmCommand(ctx.env),
      // The same environment the install after the stop gets (process.env), not .env merged in: nothing in the
      // download needs Soldeck's settings or its database password.
      env: process.env, signal, log,
    }),
    activeWork: () => readActiveWorkViaUrl(databaseUrlFromEnv(ctx.env), ctx.rootDir),
    backup: () => backupBeforeUpdate(ctx.rootDir, ctx.env),
    keyHash: () => {
      try {
        return createHash('sha256').update(readOrCreateAccessKey(accessDirectory(ctx.env)), 'utf8').digest('hex');
      } catch {
        return '';
      }
    },
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  };
}

/**
 * Carries out one request up to the handoff (see the top of this file). Never throws: a failure is written to the
 * state. Resolves with the phase it ended in.
 */
export async function runUpdateRequest(ctx: UpdateRequestContext, request: { id: string; version: string }): Promise<string> {
  const dir = ctx.rootDir;
  const deps = { ...defaultDeps(ctx), ...ctx.deps };
  const log = (line: string) => logLine(dir, line);
  let record: UpdateRecord | null = readState(dir);
  if (!record || record.id !== request.id || record.phase !== 'requested' || record.to !== request.version) {
    log(`A request to update to ${request.version} was ignored: it does not match the update recorded.`);
    return record?.phase ?? 'none';
  }
  const move = (event: UpdateEvent) => {
    record = nextStep(record!, { at: new Date().toISOString(), ...event });
    writeState(dir, record);
    log(`Update ${record.id}: ${record.phase}${record.message ? ` (${record.message})` : ''}`);
    void ctx.link.send({ type: 'phase', phase: record.phase });
    return record;
  };
  const cancelled = () => cancelRequested(dir, record!.id);
  /** Once the web app and worker are being stopped, a failure starts the same version again (or ends, when asked). */
  let stopped = false;
  const end = (event: UpdateEvent) => {
    move(event);
    clearRequests(dir);
    if (event.type === 'cancel') ctx.say('The update was cancelled. Soldeck keeps running.');
    else if (stopped) ctx.say(`The update did not start: ${record!.message}`);
    else ctx.say(`The update did not start: ${record!.message} Soldeck keeps running.`);
    return record!.phase;
  };
  /** After the stop: nothing changed, so the supervisor starts this version again; or start.ts ends, when asked. */
  const endAfterStop = async (event: UpdateEvent) => {
    const phase = end(event);
    if (ctx.interrupted()) {
      ctx.exit(130);
    } else {
      await ctx.link.send({ type: 'restart' });
      ctx.exit(UPDATE_EXIT_CODE);
    }
    return phase;
  };
  try {
    if (cancelled()) return end({ type: 'cancel', message: 'Cancelled before it began. Nothing was changed.' });
    if (ctx.isStopping()) return end({ type: 'fail', message: 'Soldeck is stopping.' });
    ctx.say(`Updating Soldeck to ${request.version}, as asked in the app. Checking the release...`);
    move({ type: 'ok' });
    const status = await deps.recheck();
    if (status.error) return end({ type: 'fail', message: status.error });
    if (status.latest?.version !== request.version) {
      return end({ type: 'fail', message: `Soldeck ${request.version} is no longer the newest release${status.latest ? ` (${status.latest.version} is)` : ''}. Check for updates again.` });
    }
    if (!status.canUpdate.ok) return end({ type: 'fail', message: status.canUpdate.reason ?? 'This copy cannot be updated from the app.' });
    const release = await deps.prepare(request.version, record.from, log);
    if (cancelled()) return end({ type: 'cancel', message: 'Cancelled. Nothing was changed.' });
    if (ctx.isStopping()) return end({ type: 'fail', message: 'Soldeck is stopping.' });
    // The packages of the new version, downloaded now while the app runs (the install after the stop then finds
    // them). A failure only means the install downloads them later; a cancel or a stop of Soldeck ends it.
    move({ type: 'note', patch: {}, message: PREFETCH_MESSAGE });
    ctx.say('Downloading the new version\'s packages while Soldeck keeps running...');
    const stopPrefetch = new AbortController();
    const watch = setInterval(() => {
      if (cancelled() || ctx.isStopping()) stopPrefetch.abort();
    }, PREFETCH_WATCH_MS);
    try {
      await deps.prefetch(release, log, stopPrefetch.signal);
    } catch (error) {
      log(`The new version's packages were not downloaded ahead (${firstLine(error)}); the install after the stop downloads them.`);
    } finally {
      clearInterval(watch);
    }
    if (cancelled()) return end({ type: 'cancel', message: 'Cancelled. Nothing was changed.' });
    if (ctx.isStopping()) return end({ type: 'fail', message: 'Soldeck is stopping.' });
    move({ type: 'ok', patch: { commit: release.commit, oldHead: release.oldHead, oldBranch: release.oldBranch } });
    // No running work, twice two seconds apart, right before anything stops; else wait, and look again.
    let shown = '';
    for (;;) {
      if (cancelled()) return end({ type: 'cancel', message: 'Cancelled. Nothing was changed.' });
      if (ctx.isStopping()) return end({ type: 'fail', message: 'Soldeck is stopping.' });
      const first = await deps.activeWork();
      let work = first;
      if (first.ok && !first.labels.length) {
        await deps.sleep(2_000);
        work = await deps.activeWork();
        if (work.ok && !work.labels.length) {
          // The last look for a cancel, and for a stop of Soldeck, before the web app and worker stop.
          if (cancelled()) return end({ type: 'cancel', message: 'Cancelled. Nothing was changed.' });
          if (ctx.isStopping()) return end({ type: 'fail', message: 'Soldeck is stopping.' });
          break;
        }
      }
      if (!work.ok) return end({ type: 'fail', message: `Soldeck could not check whether it is changing something in Google Cloud (${work.reason}).` });
      const now = work.labels.join('|');
      if (now && now !== shown) {
        shown = now;
        move({ type: 'note', patch: { waitingFor: work.labels }, message: 'The update starts once this work is done. You can cancel until then.' });
        ctx.say(`The update waits for running work in Google Cloud to finish (${work.labels.join(', ')}).`);
      }
      await deps.sleep(5_000);
    }
    move({ type: 'ok' });
    // A cancel the app accepted while `stopping` was being written: nothing has stopped yet, so it still counts.
    if (cancelled()) return end({ type: 'cancel', message: 'Cancelled. Nothing was changed.' });
    ctx.say(`Stopping the web app and worker to install Soldeck ${request.version}. The page in your browser shows the progress.`);
    stopped = true;
    await ctx.stopForUpdate();
    if (ctx.interrupted()) return await endAfterStop({ type: 'fail', message: 'Stopped, as asked, before the update changed anything.' });
    move({ type: 'ok' });
    ctx.say('Backing up the database before the update...');
    const backup = await deps.backup();
    if (ctx.interrupted()) return await endAfterStop({ type: 'fail', message: 'Stopped, as asked, before the update changed anything.' });
    move({ type: 'note', patch: backupFields(backup) });
    if ('backupFile' in backup) ctx.say(`Backed up the database to ${backup.backupFile}.`);
    await ctx.link.send({
      type: 'handoff', record, port: ctx.port, keyHash: deps.keyHash(),
      status: { enabled: status.enabled, current: status.current, channel: status.channel },
    });
    ctx.exit(UPDATE_EXIT_CODE);
    return record.phase;
  } catch (error) {
    const event: UpdateEvent = { type: 'fail', message: `Soldeck could not prepare the update: ${firstLine(error)}` };
    return stopped ? endAfterStop(event) : end(event);
  }
}

/**
 * Looks for a request of the web app once a second while start.ts runs, and carries it out (one at a time).
 * Answers a function that stops looking.
 */
export function watchUpdateRequests(ctx: UpdateRequestContext, intervalMs = 1_000): () => void {
  let busy = false;
  const timer = setInterval(() => {
    if (busy || ctx.isStopping()) return;
    let request: { id: string; version: string } | null;
    try {
      request = takeRequest(ctx.rootDir);
    } catch {
      return;
    }
    if (!request) return;
    busy = true;
    void runUpdateRequest(ctx, request).finally(() => { busy = false; });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
