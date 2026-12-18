// pnpm start — builds the web app when needed, then runs its production server and the worker together with
// prefixed output. Ctrl-C stops both (a second Ctrl-C forces it; while a change in Google Cloud runs, the first one warns first).
// First, when this folder's own database container is stopped (a restart of the computer), it starts it (local-tools.ts).
// Before that, when the web app and worker would upgrade the database's schema, it backs the database up
// (backup-run.ts) and does not start when that backup fails (SOLDECK_SKIP_BACKUP=1 starts without it).
// The build: when there is no production build yet, or it was made from other files than the ones in this
// folder now (start-build.ts), the web app is built first, with its output in .local/logs/web-build.log. A build
// that fails stops the start with the end of that log. The web server listens on 127.0.0.1 only (next-dev.mjs). Web port: SOLDECK_WEB_PORT (default 3000) or `pnpm start --port N`.
// When Soldeck is ready it prints a one-time link, and opens it in your default browser while no browser has
// been linked yet (`--open` always, `--no-open` or SOLDECK_OPEN_BROWSER=0 never): see start-open.ts.
// Then it looks once for a newer release of Soldeck and prints one line when there is one (update-check.ts).
// pnpm start runs this file under its supervisor (launch.mjs), which carries out an update from the app: here the
// update is prepared while the app runs (update-request.ts), the web app and worker are stopped for it (gently, as
// Ctrl-C does; on Windows the worker is asked through parent-guard.mjs), the database is backed up, and this
// process exits with code 75. The new version's start.ts tells the supervisor right before it starts the web app
// and worker (`committed`, which may upgrade the schema; with no answer it does not start them) and once it is ready.
// `pnpm dev` (the development server, for changing Soldeck itself) and `pnpm worker` still work on their own in
// separate terminals.
//
// How stopping works, so that no process is left behind:
// - macOS/Linux: each child runs in its own process group. On Ctrl-C (or SIGTERM/SIGHUP, or when one child exits,
//   or when this process loses its parent) we send SIGINT to both groups, wait until both groups are empty,
//   and SIGKILL whatever is left after GRACE_MS. We exit only once nothing is left.
// - Windows: the children share this console, so Ctrl-C reaches them directly and they shut down by themselves.
//   We wait for them, then `taskkill /T /F` whatever is left. When a child exits on its own, the other one's
//   tree is killed with `taskkill /T /F` straight away.
// - The first Ctrl-C while the worker is changing something in Google Cloud (an apply, a teardown, ...) warns
//   first (stop-warning.ts): macOS/Linux wait for that change to be done, Windows waits for the children
//   without forcing them. Ctrl-C again stops (or forces) as before.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createWriteStream, mkdirSync, readFileSync, rmSync, writeFileSync, type WriteStream } from 'node:fs';
import { basename, dirname, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { loadRootEnv } from './env.mjs';
import { unknownSettingLines } from './known-settings';
import {
  checkComposeProject, checkDocker, composeDataVolume, describeDatabaseUrl, fetchHealth, inspectDocker, newAccessLink, portInUse, rootDirFrom, runDocker,
  usesComposeDatabase, webPort,
} from './checks';
import { composeUpDatabase, startStoppedDatabase } from './local-tools';
import {
  buildState, buildLogPath, lastLines, noteRunningStart, otherRunningStarts, sourceFingerprint, startsDir, writeBuildStamp,
} from './start-build';
import { buildCommand, startCommands, type StartCommand } from './start-commands';
import { backupBeforeMigration, failedMigrationBackupLines, migrationBackupLines } from './backup-run';
import { autoBackupEnabled, MIGRATION_BACKUP_CHECKED_SETTING, SKIP_BACKUP_SETTING, skipBackupRequested } from './backup-policy';
import { secureEnvFile } from './env-privacy';
import { securePrivateFolders } from './folder-privacy';
import { getUpdateStatus, readCurrentVersion, updateCheckEnabled, updateNoticeLines } from './update-check';
import { connectLauncher, watchUpdateRequests, willMigrateAfter } from './update-request';
import {
  LAUNCHER_PROTOCOL_SETTING, readState, START_PID_SETTING, stopRequestFile, UPDATE_EXIT_CODE, UPDATE_TARGET_SETTING, UPDATER_SETTING,
} from './updater/state.mjs';
import { openChoiceFromArgs, readyLines, repeatUntilDone, shouldOpenBrowser } from './start-open';
import { firstStopDecision, isRepeatSignal, readActiveWorkViaUrl, waitingLine, type ActiveWork } from './stop-warning';
import { accessDirectory, browserWasLinked } from '../../packages/core/src/local-access-key';
import { browserOpeningUnavailable, openInBrowser } from '../../packages/core/src/local-access-open';
import { databaseUrlFromEnv, localDatabasePort, parsePort } from '../../packages/db/src/local-database-url';
import { windowsSystem32Program } from '../../packages/core/src/windows-system-root.mjs';

// A closed terminal or a pipe whose reader went away (`pnpm start | tee log`, then Ctrl-C) must not crash us
// before the children are stopped.
process.stdout.on('error', () => undefined);
process.stderr.on('error', () => undefined);

const rootDir = rootDirFrom(import.meta.url);
const env = loadRootEnv(rootDir);
if ((process.env.VITEST ?? env.VITEST)?.trim()) {
  console.error('Refusing to start Soldeck while VITEST is set in the environment. Unset VITEST and run again.');
  process.exit(2);
}
const args = process.argv.slice(2);
const portIndex = args.findIndex(a => a === '--port' || a.startsWith('--port='));
const port = portIndex === -1
  ? webPort(env)
  : parsePort(args[portIndex].includes('=') ? args[portIndex].split('=')[1] : args[portIndex + 1]);
if (!port) {
  console.error('Usage: pnpm start [--port <port>] [--open | --no-open]');
  process.exit(2);
}
const openChoice = openChoiceFromArgs(args);
const url = `http://127.0.0.1:${port}`;
/** The supervisor that started this process (launch.mjs), when it did. Its settings come from it, never from .env. */
const launcher = connectLauncher(process.env);

// Fail fast with a fix instead of two screens of connection errors. After an update the supervisor's progress page
// holds the port until this start frees it (launcher.commit below).
if (!launcher?.target && await portInUse(port)) {
  console.error((await fetchHealth(port, 3_000, env))
    ? `Soldeck is already running at ${url}.`
    : `Port ${port} is already in use. Set SOLDECK_WEB_PORT to a free port in .env, or run pnpm start --port <free port>.`);
  process.exit(1);
}
// This folder's own database container is stopped (after a restart of the computer, or `docker stop`): start it.
if (usesComposeDatabase(env) && !await portInUse(localDatabasePort(env))) {
  const docker = await inspectDocker(env);
  const dockerProgram = docker.docker!;
  const started = await startStoppedDatabase(`127.0.0.1:${localDatabasePort(env)}`, {
    dockerProblem: async () => checkDocker(docker, true).find(result => result.status !== 'pass') ?? null,
    // The other folder's database is not running, so this folder's settings cannot sign in to it now.
    otherFolder: async () => (await checkComposeProject(docker, rootDir, env, async () => ({ error: 'not running' })))?.notOurs?.folder ?? null,
    ownDatabaseExists: async () => !!(await runDocker(dockerProgram, ['compose', '--project-directory', rootDir, 'ps', '-a', '-q'])).stdout
      || await composeDataVolume(dockerProgram, rootDir) === 'existing',
    composeUp: () => composeUpDatabase(dockerProgram, rootDir, { quiet: true }),
  }, line => console.log(line));
  if (!started.ok) {
    for (const line of started.lines) console.error(line);
    process.exit(1);
  }
}

const color = !!process.stdout.isTTY && !process.env.NO_COLOR;
const tag = (name: string, code: string) => color ? `\x1b[${code}m[${name}]\x1b[0m` : `[${name}]`;
const isWindows = process.platform === 'win32';
const GRACE_MS = 10_000;

// Colour only when we print to a terminal. (FORCE_COLOR=0 would turn colour ON in Next's logger, so leave it unset.)
const childEnv: NodeJS.ProcessEnv = { ...process.env };
if (color && childEnv.FORCE_COLOR === undefined) childEnv.FORCE_COLOR = '1';
// The web app offers the Update button only under the supervisor, through this start (update-check.ts).
delete childEnv[UPDATE_TARGET_SETTING];
if (launcher) {
  childEnv[START_PID_SETTING] = String(process.pid);
} else {
  for (const name of [UPDATER_SETTING, LAUNCHER_PROTOCOL_SETTING, START_PID_SETTING]) delete childEnv[name];
}

interface Proc { name: string; prefix: string; child: ChildProcess; pid: number | undefined; exited: boolean }
const procs: Proc[] = [];

let stopping = false;
/** Stops the wait for the server to be ready. Set where that wait starts, at the end of this file. */
let stopAnnouncing: () => void = () => undefined;
let forced = false;
let exitCode = 0;
/** The timer that forces the children to stop after GRACE_MS. */
let forceTimer: NodeJS.Timeout | undefined;
/** The first Ctrl-C is being looked at (checking) or Soldeck waits for a change to be done (waiting): stop-warning.ts. */
let ctrlC: 'none' | 'checking' | 'waiting' = 'none';
/** When the last stop signal that counted arrived (isRepeatSignal). */
let lastSignalAt: number | undefined;
/** The web app and worker are stopping for an update (update-request.ts), and this process goes on after that. */
let updateStop = false;
/** A stop signal came while stopping for an update: the update is given up. */
let updateInterrupted = false;
/** What happens once every child has stopped: this process ends; for an update, the update goes on (once). */
let afterStopped: () => void = () => process.exit(exitCode);
let stoppedOnce = false;
const allStopped = () => {
  if (stoppedOnce) return;
  stoppedOnce = true;
  afterStopped();
};

interface RunOptions {
  /** Where the output goes instead of this terminal. */
  log?: WriteStream;
  /** Called when the process ends while Soldeck is not stopping, instead of stopping the other processes. */
  onExit?: (code: number) => void;
}

function run(command: StartCommand, colorCode: string, options: RunOptions = {}): Proc {
  const { name, cwd, args: nodeArgs } = command;
  // Children inherit the real environment only. Each reads the env files itself, so apps/web/.env.local
  // keeps precedence over the root .env for the web app.
  const child = spawn(process.execPath, nodeArgs, {
    cwd,
    env: command.env ? { ...childEnv, ...command.env } : childEnv,
    // Windows: an inherited stdin keeps the children on this console (with no inherited stdio, Node gives them
    // a hidden console of their own), so Ctrl-C reaches them. macOS/Linux: they get no terminal input at all.
    stdio: [isWindows ? 'inherit' : 'ignore', 'pipe', 'pipe'],
    detached: !isWindows, // own process group, so the whole tree can be signalled on macOS/Linux
    windowsHide: true,
  });
  const proc: Proc = { name, prefix: tag(name, colorCode), child, pid: child.pid, exited: false };
  for (const stream of [child.stdout!, child.stderr!]) {
    createInterface({ input: stream }).on('line', line => {
      if (options.log) options.log.write(`${line}\n`);
      else console.log(`${proc.prefix} ${line}`);
    });
  }
  child.on('exit', (code, signal) => {
    proc.exited = true;
    // Whoever waits for the result reads the output: wait until all of it arrived ('close', below).
    if (options.onExit) return;
    if (!stopping) {
      console.log(`${proc.prefix} exited (${signal ?? `code ${code}`}); stopping the other process.`);
      exitCode = code || 1;
      stopAll('child-exit');
    }
  });
  // 'close' comes after 'exit', once the output pipes are drained, so the log holds every line.
  child.on('close', code => {
    if (!stopping && options.onExit) options.onExit(code ?? 1);
  });
  child.on('error', error => {
    proc.exited = true;
    console.error(`${proc.prefix} could not start: ${error.message}`);
    if (!stopping && options.onExit) {
      options.onExit(1);
    } else if (!stopping) {
      exitCode = 1;
      stopAll('child-exit');
    }
  });
  procs.push(proc);
  return proc;
}

/** POSIX: is any process of the child's process group still alive? */
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function finished(proc: Proc): boolean {
  if (proc.pid === undefined) return true;
  return isWindows ? proc.exited : !groupAlive(proc.pid);
}

function signalGroup(proc: Proc, signal: NodeJS.Signals) {
  if (proc.pid === undefined) return;
  try { process.kill(-proc.pid, signal); } catch { /* group already gone */ }
}

function killTreeWindows(proc: Proc) {
  if (proc.pid === undefined || proc.exited) return;
  // The full path, so a taskkill earlier on PATH (Git for Windows, a tool folder) is never the one that runs.
  spawnSync(windowsSystem32Program('taskkill'), ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
}

function forceAll() {
  if (forced) return;
  forced = true;
  const left = procs.filter(p => !finished(p)).map(p => p.name);
  if (left.length) console.log(`Forcing ${left.join(' and ')} to stop.`);
  for (const proc of procs) {
    if (isWindows) killTreeWindows(proc);
    else signalGroup(proc, 'SIGKILL');
  }
  // SIGKILL / TerminateProcess take effect at once; give the OS a moment to reap, then leave (or go on) regardless.
  setTimeout(allStopped, 2_000).unref();
}

/**
 * Windows, for an update: there is no console Ctrl-C to stop the children by. The worker is asked to stop through
 * the file its parent guard looks for (parent-guard.mjs), and stops as after Ctrl-C, finishing what it does. The
 * web app holds no work of its own: its tree is ended at once.
 */
function askChildrenToStop() {
  const file = stopRequestFile(rootDir, process.pid);
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, '', { mode: 0o600 });
    process.on('exit', () => rmSync(file, { force: true }));
  } catch {
    // Without it the worker is ended after GRACE_MS, as a child that does not stop is.
  }
  for (const proc of procs) if (proc.name !== 'worker') killTreeWindows(proc);
}

/** `update`: an update from the app stops the web app and worker; this process then exits with code 75. */
type StopReason = 'signal' | 'child-exit' | 'parent-gone' | 'update';

function stopAll(reason: StopReason) {
  if (stopping) {
    if (reason === 'signal') {
      // Ctrl-C while stopping for an update: give the update up (update-request.ts ends it), and force the stop.
      if (updateStop) {
        updateInterrupted = true;
        exitCode = 130;
      }
      forceAll(); // second Ctrl-C
    }
    return;
  }
  stopping = true;
  stopAnnouncing();
  if (reason === 'update') exitCode = UPDATE_EXIT_CODE;
  const running = procs.filter(p => !finished(p)).map(p => p.name === 'build' ? 'the build' : p.name);
  console.log(`Stopping ${running.join(' and ') || 'Soldeck'}${reason === 'update' ? ' for the update' : ''}...${reason === 'signal' ? ' (Ctrl-C again to force)' : ''}`);
  if (isWindows) {
    // After a console Ctrl-C the children are already stopping by themselves. For an update they are asked to.
    // Otherwise they got no signal, and Windows has no gentle way to stop a console process from outside: end the
    // trees now.
    if (reason === 'update') askChildrenToStop();
    else if (reason !== 'signal') for (const proc of procs) killTreeWindows(proc);
  } else {
    for (const proc of procs) signalGroup(proc, 'SIGINT');
  }
  forceTimer = setTimeout(forceAll, GRACE_MS);
  forceTimer.unref();
  const wait = setInterval(() => {
    if (procs.every(finished)) {
      clearInterval(wait);
      clearTimeout(forceTimer);
      allStopped();
    }
  }, 100);
}

/** For an update: stops the web app and worker as stopAll does, and resolves once they have stopped (no exit). */
function stopForUpdate(): Promise<void> {
  return new Promise(resolve => {
    updateStop = true;
    afterStopped = resolve;
    stopAll('update');
  });
}

/**
 * Is this stop signal a new press? One Ctrl-C can arrive twice: on macOS (and Linux where /bin/sh is bash)
 * pnpm forwards the SIGINT it gets to us, and the terminal sends us one too. The second, within
 * SIGNAL_REPEAT_MS, is the same press: counted, it would skip the warning below or force the stop. Every
 * signal handler asks this first, so stopAll's "second Ctrl-C forces it" only sees new presses.
 */
function newPress(): boolean {
  const now = Date.now();
  if (isRepeatSignal(now, lastSignalAt)) return false;
  lastSignalAt = now;
  return true;
}

const lookForActiveWork = (): Promise<ActiveWork> => readActiveWorkViaUrl(databaseUrlFromEnv(env), rootDir);
const workerRunning = () => procs.some(p => p.name === 'worker' && !finished(p));

/**
 * Ctrl-C. While the worker runs, the first one looks for a change in Google Cloud in progress and warns about
 * it (stop-warning.ts). Ctrl-C again, or any Ctrl-C while stopping, goes straight to stopAll.
 */
function onCtrlC() {
  if (!newPress()) return;
  if (stopping || ctrlC !== 'none' || !workerRunning()) {
    if (!stopping && ctrlC !== 'none') console.log('Stopping now, as asked.');
    ctrlC = 'none';
    stopAll('signal');
    return;
  }
  ctrlC = 'checking';
  // Windows: this Ctrl-C reached the children too, and they are stopping already.
  if (isWindows) stopAll('signal');
  else console.log('Checking for running changes...');
  void lookForActiveWork().then(work => {
    if (ctrlC !== 'checking') return; // Ctrl-C again while looking
    const decision = firstStopDecision(work, isWindows);
    for (const line of decision.lines) console.log(line);
    if (decision.action === 'stop-patiently') clearTimeout(forceTimer);
    if (decision.action !== 'wait') {
      ctrlC = 'none';
      // Windows is stopping already (above): a second stopAll('signal') would force it.
      if (!stopping) stopAll('signal');
      return;
    }
    ctrlC = 'waiting';
    let lastProgress = Date.now();
    const waitForChange = async () => {
      if (ctrlC !== 'waiting' || stopping) return;
      const now = await lookForActiveWork();
      if (ctrlC !== 'waiting' || stopping) return;
      // A look that fails keeps waiting: the change may well still run. Ctrl-C stops at any time.
      if (now.ok && !now.labels.length) {
        console.log('The change in Google Cloud is done.');
        ctrlC = 'none';
        stopAll('signal');
        return;
      }
      if (Date.now() - lastProgress >= 60_000) {
        lastProgress = Date.now();
        console.log(waitingLine(now));
      }
      setTimeout(() => void waitForChange(), 5_000);
    };
    setTimeout(() => void waitForChange(), 5_000);
  });
}

process.on('SIGINT', onCtrlC);
for (const signal of ['SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) {
  process.on(signal, () => {
    if (newPress()) stopAll('signal');
  });
}

// If whatever started us goes away without telling us (e.g. `kill <pid of pnpm>` with no terminal involved),
// do not leave the web app and worker running on their own.
const parentPid = process.ppid;
setInterval(() => {
  if (!stopping && (process.ppid !== parentPid || !pidAlive(parentPid))) {
    console.log('The process that ran pnpm start has exited.');
    stopAll('parent-gone');
  }
}, 1_000).unref();

console.log(`Starting Soldeck: web ${url}, worker; database ${describeDatabaseUrl(databaseUrlFromEnv(env))}. Press Ctrl-C to stop both.`);

/**
 * Builds the web app when there is no production build or it was made from other files (start-build.ts).
 * Its output goes to the build log only; this terminal gets a line now and then. A failed build ends the start
 * with the end of the log and where the whole log is.
 */
async function buildIfNeeded(): Promise<void> {
  const fingerprint = sourceFingerprint(rootDir);
  const state = buildState(rootDir, fingerprint);
  if (!state.needed) return;
  // `next build` empties the folder another start of this folder builds into or serves from.
  const others = otherRunningStarts(rootDir);
  if (others.length) {
    console.error(`Soldeck must be built again, but another pnpm start of this folder is still running (process ${others.join(', ')}). `
      + 'Building now would break it. Stop it (Ctrl-C in its terminal), then run pnpm start again.');
    console.error(`If no other Soldeck runs from this folder, delete the folder ${startsDir(rootDir)} and start again.`);
    process.exit(1);
  }
  void launcher?.send({ type: 'phase', phase: 'building' });
  const logPath = buildLogPath(rootDir);
  mkdirSync(dirname(logPath), { recursive: true });
  const log = createWriteStream(logPath);
  const shownLog = relative(rootDir, logPath);
  // A log that cannot be written (a full disk, a file another program holds) must not end the start with an
  // uncaught error: the build goes on, and only its output is lost.
  let logFailed = false;
  log.on('error', error => {
    if (!logFailed) console.error(`Warning: the build output could not be written to ${shownLog} (${error.message}); building without it.`);
    logFailed = true;
  });
  console.log(state.reason === 'none'
    ? `Building Soldeck for its first start. This takes one to three minutes; later starts skip it. Output: ${shownLog}`
    : `Soldeck's files changed since it was last built (an update, an edit or pnpm install): building it again. This takes one to three minutes. Output: ${shownLog}`);
  const began = Date.now();
  const seconds = () => Math.round((Date.now() - began) / 1000);
  const progress = setInterval(() => console.log(`Still building (${seconds()} s)...`), 30_000);
  const code = await new Promise<number>(resolve => run(buildCommand(rootDir), '33', { log, onExit: resolve }));
  clearInterval(progress);
  if (!logFailed) await new Promise<void>(resolve => log.end(() => resolve()));
  // On Windows a Ctrl-C reaches the build and this process at the same moment: the build may end first.
  await new Promise(resolve => setTimeout(resolve, 300));
  if (stopping) return;
  if (code !== 0) {
    let tail: string[] = [];
    try {
      tail = lastLines(readFileSync(logPath, 'utf8'));
    } catch {
      // The log could not be read; its path is printed below.
    }
    console.error(`\nSoldeck could not be built (exit code ${code}). The end of the build output:\n`);
    for (const line of tail) console.error(`  ${line}`);
    console.error(`\nThe whole output is in ${logPath}.`);
    console.error('If you changed files in this folder, undo the change. Otherwise run pnpm install, then pnpm start again.');
    process.exit(1);
  }
  try {
    writeBuildStamp(rootDir, fingerprint);
  } catch (error) {
    console.error(`The build worked, but Soldeck could not note it, so the next start builds again: ${error instanceof Error ? error.message : String(error)}`);
  }
  console.log(`Built in ${seconds()} s.`);
}

// .env (and apps/web/.env.local, when there is one) holds the database password. An install from before this rule
// may have one other users can read (on Windows the folder's access list applies to it): make it readable by you
// only. A file that stays open is a warning, not a reason to stop (pnpm doctor keeps warning).
{
  const privacy = await secureEnvFile(rootDir);
  if (privacy.changed && privacy.status !== 'warn') console.log(`${privacy.detail}.`);
  if (privacy.status === 'warn') {
    console.error(`Warning: ${privacy.detail}.`);
    for (const step of privacy.fix ?? []) console.error(`  Fix: ${step}`);
  }
}
{
  const folders = await securePrivateFolders(rootDir, env);
  if (folders.changed && folders.status !== 'warn') console.log(`${folders.detail}.`);
  if (folders.status === 'warn') {
    console.error(`Warning: ${folders.detail}.`);
    for (const step of folders.fix ?? []) console.error(`  Fix: ${step}`);
  }
}

// A SOLDECK_* name Soldeck does not read (misspelt, made up or removed) has no effect: say so, once, here.
for (const line of unknownSettingLines(env)) console.error(line);

// The web app and the worker upgrade the database's schema when they start. When that will change the schema,
// back the database up first, and do not start when that fails (docs/backup-and-restore.md). The worker is
// told this was decided here, so it does not take a second backup. The same decision says whether the schema will be
// upgraded (willMigrate), which an update needs to know before the web app and worker start.
let willMigrate: boolean;
{
  // After an update, the backup the update took (once the old web app and worker had stopped) is the one before
  // this schema upgrade, and only it: an older backup taken minutes before does not count.
  const updateBackup = launcher?.target ? readState(rootDir)?.backupFile ?? null : undefined;
  const outcome = await backupBeforeMigration({
    rootDir, env, announce: line => console.log(line), ...(updateBackup !== undefined ? { updateBackup: updateBackup && basename(updateBackup) } : {}),
  });
  willMigrate = willMigrateAfter(outcome);
  if (outcome.outcome === 'failed') {
    for (const line of failedMigrationBackupLines(outcome, 'pnpm start')) console.error(line);
    process.exit(1);
  }
  if (outcome.outcome === 'not_needed' && outcome.decision.why === 'unreachable' && autoBackupEnabled(env) && !skipBackupRequested(env)) {
    // Not read, so not known whether the schema would change: starting could upgrade it without a backup.
    console.error(`Soldeck did not start: ${outcome.decision.detail}.`);
    console.error('  Run pnpm doctor to see why, fix it, then run pnpm start again.');
    console.error(`  To start anyway (the database is upgraded without a backup if it needs it): set ${SKIP_BACKUP_SETTING}=1 for one start.`);
    process.exit(1);
  }
  for (const line of migrationBackupLines(outcome, rootDir)) console.log(line);
  childEnv[MIGRATION_BACKUP_CHECKED_SETTING] = '1';
}

// Noted while this start runs, so that a second start of this folder does not build under it (start-build.ts).
const forgetThisStart = noteRunningStart(rootDir);
process.on('exit', forgetThisStart);

// Stopped (Ctrl-C) during the build: stopAll ends this process once the build has stopped.
await buildIfNeeded();
if (stopping) await new Promise(() => undefined);

// The start of a new version after an update: it must be the version asked for, and the supervisor writes
// `committed` (the schema may be upgraded from here on) and frees the port before the web app and worker start.
if (launcher?.target) {
  const version = readCurrentVersion(rootDir);
  if (version !== launcher.target) {
    console.error(`This folder holds Soldeck ${version ?? 'of an unknown version'}, not ${launcher.target} as the update expected.`);
    process.exit(1);
  }
  // Without the supervisor's answer, its progress page may still hold the port, and the update is not recorded as
  // committed: starting now could upgrade the schema of a database the supervisor would then roll back onto.
  if (!await launcher.commit(willMigrate)) {
    console.error('The supervisor that runs the update did not answer, so Soldeck does not start the new version. It puts the previous one back.');
    // Nothing was started, so nothing was upgraded: the supervisor may put the previous version back.
    await launcher.send({ type: 'not-started' });
    process.exit(1);
  }
  if (stopping) await new Promise(() => undefined);
}

const colors = { web: '36', worker: '35' } as const;
for (const command of startCommands(rootDir, port)) run(command, colors[command.name as keyof typeof colors]);

// Updates from the app: the web app writes the request, this process prepares it while the app runs (update-request.ts).
if (launcher) {
  watchUpdateRequests({
    rootDir, env, port, link: launcher, isStopping: () => stopping, stopForUpdate, interrupted: () => updateInterrupted,
    exit: code => process.exit(code), say: line => console.log(line),
  });
}

/**
 * Where to open Soldeck: a one-time link that also links the browser (packages/core/src/local-access-key.ts).
 * It works whether or not the browser was linked before. While no browser has been linked with this user's
 * key, the link is also opened in the default browser, so a first run needs no copying from the terminal.
 * Opening never fails the start: when it cannot be done, the link is still printed.
 */
const openLines = async (): Promise<string> => {
  let link: string;
  try {
    link = newAccessLink(port, env);
  } catch (error) {
    return `open ${url}
${error instanceof Error ? error.message : 'Soldeck could not make a link for your browser.'}`;
  }
  const wanted = shouldOpenBrowser({
    choice: openChoice, unavailable: browserOpeningUnavailable(env), linked: browserWasLinked(accessDirectory(env)),
  });
  const opened = wanted ? await openInBrowser(link, { env, folder: accessDirectory(env) }) : false;
  return readyLines({ link, url, opened });
};

/**
 * Once Soldeck is ready: one look for a newer release (update-check.ts), never waited for. It prints one line
 * when there is one, and nothing when the check is off (SOLDECK_UPDATE_CHECK=off) or does not work.
 */
function announceUpdate(): void {
  if (!updateCheckEnabled(env)) return;
  getUpdateStatus({ rootDir, env, refresh: 'if-due', install: 'skip' })
    .then(status => {
      if (!stopping) for (const line of updateNoticeLines(status)) console.log(line);
    })
    .catch(() => undefined);
}

// Tell the user when the app is actually up (the worker needs a few seconds to report in). One look at a
// time, and one announcement: a look at a server that is still starting can take longer than the pause
// between looks.
const started = Date.now();
let firstAnswer = 0;
let saidNotReady = false;
stopAnnouncing = repeatUntilDone(3_000, async () => {
  if (stopping) return true;
  const health = await fetchHealth(port, 2_000, env);
  if (stopping) return true;
  if (health) firstAnswer ||= Date.now();
  if (health?.status === 'ready') {
    launcher?.ready(readCurrentVersion(rootDir));
    console.log(`\nSoldeck is ready: ${await openLines()}\n`);
    announceUpdate();
    return true;
  }
  if (health && Date.now() - firstAnswer > 60_000 && !saidNotReady) {
    saidNotReady = true;
    console.log(`\nSoldeck is up but reports "${health.status}". Run pnpm doctor to see why. To look at it: ${await openLines()}\n`);
    // After an update the supervisor waits for ready: keep looking.
    if (!launcher?.target) return true;
  }
  // After an update the supervisor decides how long to wait (it never stops a version that may be upgrading the
  // database): keep looking until ready.
  return !launcher?.target && Date.now() - started > 240_000;
});
