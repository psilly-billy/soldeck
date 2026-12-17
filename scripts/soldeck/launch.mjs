// pnpm start — the supervisor. It runs start.ts (`node --import tsx scripts/soldeck/start.ts`, which builds, backs
// up and runs the web app and the worker) with an IPC channel, and ends with its exit code. When start.ts stops the
// app for an update from the app (exit code 75), it carries the update out and starts the new version, or puts the
// old one back (updater/supervisor.mjs). An update that did not finish (a crash, a closed terminal) is settled here
// first, before anything starts.
//
// Plain JavaScript with Node's own modules only, and no import that is not written out here: it keeps running while
// the update replaces node_modules and the files of this folder (tests/updater-purity.test.ts).
//
// Signals: start.ts handles Ctrl-C itself (stop-warning.ts). On macOS/Linux the terminal sends Ctrl-C to it too,
// and what reaches only this process (pnpm forwards it, `kill`) is passed on; start.ts counts one press arriving
// twice once. On Windows the console gives Ctrl-C to every process at once, so nothing is passed on (Windows has no
// gentle way to send it). If whatever started this process goes away, this process leaves; start.ts notices that
// its parent is gone and stops the web app and worker (as before).
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAINTENANCE_PAGE_HTML } from './updater/maintenance-page.mjs';
import { Supervisor } from './updater/supervisor.mjs';

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const isWindows = process.platform === 'win32';

process.stdout.on('error', () => undefined);
process.stderr.on('error', () => undefined);

const supervisor = new Supervisor({ rootDir, args: process.argv.slice(2), html: MAINTENANCE_PAGE_HTML });

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  try {
    process.on(signal, () => supervisor.onSignal(signal, !isWindows));
  } catch {
    // A signal this system does not have.
  }
}

const parentPid = process.ppid;
const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};
setInterval(() => {
  if (process.ppid !== parentPid || !alive(parentPid)) {
    supervisor.abandon();
    supervisor.forget();
    process.exit(1);
  }
}, 1_000).unref();

const { code, signal } = await supervisor.run();
if (signal) {
  // Ended by a signal: end the same way, so whatever started pnpm start sees it.
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.removeAllListeners(name);
  try {
    process.kill(process.pid, signal);
  } catch {
    // Not a signal this system can send itself.
  }
  setTimeout(() => process.exit(1), 1_000).unref();
} else {
  process.exit(code ?? 1);
}
