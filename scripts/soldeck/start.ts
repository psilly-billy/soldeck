// pnpm start — runs the web app and the worker together with prefixed output.
// Ctrl-C stops both (a second Ctrl-C forces it). Web port: SOLDECK_WEB_PORT (default 3000) or `pnpm start --port N`.
// When Soldeck is ready it prints a one-time link, and opens it in your default browser while no browser has
// been linked yet (`--open` always, `--no-open` or SOLDECK_OPEN_BROWSER=0 never): see start-open.ts.
// `pnpm dev` and `pnpm worker` still work on their own in separate terminals.
//
// How stopping works, so that no process is left behind:
// - macOS/Linux: each child runs in its own process group. On Ctrl-C (or SIGTERM/SIGHUP, or when one child exits,
//   or when this process loses its parent) we send SIGINT to both groups, wait until both groups are empty,
//   and SIGKILL whatever is left after GRACE_MS. We exit only once nothing is left.
// - Windows: the children share this console, so Ctrl-C reaches them directly and they shut down by themselves.
//   We wait for them, then `taskkill /T /F` whatever is left. When a child exits on its own, the other one's
//   tree is killed with `taskkill /T /F` straight away.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { loadRootEnv } from './env.mjs';
import { describeDatabaseUrl, fetchHealth, newAccessLink, portInUse, rootDirFrom, usesComposeDatabase, webPort } from './checks';
import { startCommands } from './start-commands';
import { openChoiceFromArgs, readyLines, repeatUntilDone, shouldOpenBrowser } from './start-open';
import { accessDirectory, browserWasLinked } from '../../packages/core/src/local-access-key';
import { browserOpeningUnavailable, openInBrowser } from '../../packages/core/src/local-access-open';
import { databaseUrlFromEnv, localDatabasePort, parsePort } from '../../packages/db/src/local-database-url';

// A closed terminal or a pipe whose reader went away (`pnpm start | tee log`, then Ctrl-C) must not crash us
// before the children are stopped.
process.stdout.on('error', () => undefined);
process.stderr.on('error', () => undefined);

const rootDir = rootDirFrom(import.meta.url);
const env = loadRootEnv(rootDir);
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

// Fail fast with a fix instead of two screens of connection errors.
if (await portInUse(port)) {
  console.error((await fetchHealth(port, 3_000, env))
    ? `Soldeck is already running at ${url}.`
    : `Port ${port} is already in use. Set SOLDECK_WEB_PORT to a free port in .env, or run pnpm start --port <free port>.`);
  process.exit(1);
}
if (usesComposeDatabase(env) && !await portInUse(localDatabasePort(env))) {
  console.error(`PostgreSQL is not running on 127.0.0.1:${localDatabasePort(env)}. Run pnpm setup:local (or docker compose up -d --wait) first.`);
  process.exit(1);
}

const color = !!process.stdout.isTTY && !process.env.NO_COLOR;
const tag = (name: string, code: string) => color ? `\x1b[${code}m[${name}]\x1b[0m` : `[${name}]`;
const isWindows = process.platform === 'win32';
const GRACE_MS = 10_000;

// Colour only when we print to a terminal. (FORCE_COLOR=0 would turn colour ON in Next's logger, so leave it unset.)
const childEnv: NodeJS.ProcessEnv = { ...process.env };
if (color && childEnv.FORCE_COLOR === undefined) childEnv.FORCE_COLOR = '1';

interface Proc { name: string; prefix: string; child: ChildProcess; pid: number | undefined; exited: boolean }
const procs: Proc[] = [];

let stopping = false;
/** Stops the wait for the server to be ready. Set where that wait starts, at the end of this file. */
let stopAnnouncing: () => void = () => undefined;
let forced = false;
let exitCode = 0;

function run(name: string, colorCode: string, cwd: string, nodeArgs: string[]): Proc {
  // Children inherit the real environment only. Each reads the env files itself, so apps/web/.env.local
  // keeps precedence over the root .env for the web app.
  const child = spawn(process.execPath, nodeArgs, {
    cwd,
    env: childEnv,
    // Windows: an inherited stdin keeps the children on this console (with no inherited stdio, Node gives them
    // a hidden console of their own), so Ctrl-C reaches them. macOS/Linux: they get no terminal input at all.
    stdio: [isWindows ? 'inherit' : 'ignore', 'pipe', 'pipe'],
    detached: !isWindows, // own process group, so the whole tree can be signalled on macOS/Linux
    windowsHide: true,
  });
  const proc: Proc = { name, prefix: tag(name, colorCode), child, pid: child.pid, exited: false };
  for (const stream of [child.stdout!, child.stderr!]) {
    createInterface({ input: stream }).on('line', line => console.log(`${proc.prefix} ${line}`));
  }
  child.on('exit', (code, signal) => {
    proc.exited = true;
    if (!stopping) {
      console.log(`${proc.prefix} exited (${signal ?? `code ${code}`}); stopping the other process.`);
      exitCode = code || 1;
      stopAll('child-exit');
    }
  });
  child.on('error', error => {
    proc.exited = true;
    console.error(`${proc.prefix} could not start: ${error.message}`);
    if (!stopping) {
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
  spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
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
  // SIGKILL / TerminateProcess take effect at once; give the OS a moment to reap, then leave regardless.
  setTimeout(() => process.exit(exitCode), 2_000).unref();
}

type StopReason = 'signal' | 'child-exit' | 'parent-gone';

function stopAll(reason: StopReason) {
  if (stopping) {
    if (reason === 'signal') forceAll(); // second Ctrl-C
    return;
  }
  stopping = true;
  stopAnnouncing();
  console.log(`Stopping web and worker...${reason === 'signal' ? ' (Ctrl-C again to force)' : ''}`);
  if (isWindows) {
    // After a console Ctrl-C the children are already stopping by themselves. Otherwise they got no signal,
    // and Windows has no gentle way to stop a console process from outside: end the trees now.
    if (reason !== 'signal') for (const proc of procs) killTreeWindows(proc);
  } else {
    for (const proc of procs) signalGroup(proc, 'SIGINT');
  }
  setTimeout(forceAll, GRACE_MS).unref();
  const wait = setInterval(() => {
    if (procs.every(finished)) {
      clearInterval(wait);
      process.exit(exitCode);
    }
  }, 100);
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) {
  process.on(signal, () => stopAll('signal'));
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
const colors = { web: '36', worker: '35' } as const;
for (const command of startCommands(rootDir, port)) run(command.name, colors[command.name], command.cwd, command.args);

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

// Tell the user when the app is actually up (the worker needs a few seconds to report in). One look at a
// time, and one announcement: a look at a server that is still compiling can take longer than the pause
// between looks.
const started = Date.now();
let firstAnswer = 0;
stopAnnouncing = repeatUntilDone(3_000, async () => {
  if (stopping) return true;
  const health = await fetchHealth(port, 2_000, env);
  if (stopping) return true;
  if (health) firstAnswer ||= Date.now();
  if (health?.status === 'ready') {
    console.log(`\nSoldeck is ready: ${await openLines()}\n`);
    return true;
  }
  if (health && Date.now() - firstAnswer > 60_000) {
    console.log(`\nSoldeck is up but reports "${health.status}". Run pnpm doctor to see why. To look at it: ${await openLines()}\n`);
    return true;
  }
  return Date.now() - started > 240_000;
});
