// Started by Playwright (playwright.config.ts, `webServer`): a fresh database, then Soldeck in the fake
// cloud mode on the smoke test's own port: the web app and the worker, as `pnpm start` runs them. If
// either stops, both stop. The global teardown stops this process (it writes its process id for that)
// before it drops the database; Playwright stops it too, and each child also stops by itself when this
// process is gone (parent-guard.mjs).
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createSmokeDatabase } from './database';
import { browserSmokeSettings, ROOT_DIR, serverEnvironment, serverPidFile } from './settings';

const settings = browserSmokeSettings();
fs.rmSync(path.dirname(settings.accessDir), { recursive: true, force: true });
fs.mkdirSync(settings.gcloudDir, { recursive: true });
await createSmokeDatabase(settings);
fs.writeFileSync(serverPidFile(settings), JSON.stringify({ pid: process.pid, run: process.env.SOLDECK_BROWSER_RUN }));

const env = serverEnvironment(settings);
const guard = ['--import', pathToFileURL(path.join(ROOT_DIR, 'scripts', 'soldeck', 'parent-guard.mjs')).href];
const children: ChildProcess[] = [
  // apps/web: the development server or the production build, always on 127.0.0.1.
  spawn(process.execPath, [...guard, path.join(ROOT_DIR, 'scripts', 'soldeck', 'next-dev.mjs'), settings.server, '--port', String(settings.port)], {
    cwd: path.join(ROOT_DIR, 'apps', 'web'), env, stdio: 'inherit',
  }),
  // apps/worker, without the root .env: everything it needs is in `env`.
  spawn(process.execPath, [...guard, '--import', 'tsx', 'src/main.ts'], {
    cwd: path.join(ROOT_DIR, 'apps', 'worker'), env, stdio: 'inherit',
  }),
];
/** Stops a child with everything it started (on Windows, killing the next-dev.mjs wrapper alone would leave Next.js running). */
function stopTree(child: ChildProcess) {
  if (child.exitCode !== null || child.pid === undefined) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else child.kill('SIGTERM');
}
process.on('SIGTERM', () => {
  for (const child of children) stopTree(child);
  process.exit(0);
});
for (const child of children) {
  child.on('exit', (code, signal) => {
    for (const other of children) if (other !== child) stopTree(other);
    process.exit(code ?? (signal ? 1 : 0));
  });
}
