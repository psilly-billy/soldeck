// Preloaded (`node --import`) into the web app and worker that `pnpm start` runs.
// If `pnpm start` itself dies without stopping them (kill -9, out of memory, a crash), stop this process tree
// instead of running on with nobody watching. Normal stops (Ctrl-C, SIGTERM, one child exiting) are handled
// by start.ts; this is only the backstop.
//
// It is also how start.ts asks its children, on Windows, to stop for an update from the app (Windows has no gentle
// signal to send a console process): it writes `.local/update/stop-<its pid>` (updater/state.mjs stopRequestFile),
// and this guard then hands the process the SIGINT handlers a console Ctrl-C would run, once.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
// Plain JavaScript with no dependencies, so this guard needs nothing installed or compiled.
import { windowsSystem32Program } from '../../packages/core/src/windows-system-root.mjs';

const parent = process.ppid;
const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

const stopRequest = fileURLToPath(new URL(`../../.local/update/stop-${parent}`, import.meta.url));
let stopAsked = false;

const timer = setInterval(() => {
  if (!stopAsked && existsSync(stopRequest)) {
    stopAsked = true;
    process.emit('SIGINT', 'SIGINT');
  }
  if (process.ppid === parent && alive(parent)) return;
  clearInterval(timer);
  if (process.platform === 'win32') {
    spawnSync(windowsSystem32Program('taskkill'), ['/pid', String(process.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  // start.ts runs each child as the leader of its own process group: stop the whole group gently, then for sure.
  try { process.kill(-process.pid, 'SIGINT'); } catch { process.kill(process.pid, 'SIGINT'); }
  setTimeout(() => {
    try { process.kill(-process.pid, 'SIGKILL'); } catch { process.kill(process.pid, 'SIGKILL'); }
  }, 10_000).unref();
}, 1_000);
timer.unref();
