// Preloaded (`node --import`) into the web app and worker that `pnpm start` runs.
// If `pnpm start` itself dies without stopping them (kill -9, out of memory, a crash), stop this process tree
// instead of running on with nobody watching. Normal stops (Ctrl-C, SIGTERM, one child exiting) are handled
// by start.ts; this is only the backstop.
import { spawnSync } from 'node:child_process';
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

const timer = setInterval(() => {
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
