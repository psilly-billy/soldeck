// After the run: stop Soldeck (so it does not report the database vanishing under it), drop the smoke
// test's database, and remove its access key and gcloud folders.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { dropSmokeDatabase } from './database';
import { browserSmokeSettings, serverPidFile, type BrowserSmokeSettings } from './settings';

function listening(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
}

async function stopServer(settings: BrowserSmokeSettings): Promise<void> {
  let written: { pid?: unknown; run?: unknown };
  try {
    written = JSON.parse(fs.readFileSync(serverPidFile(settings), 'utf8')) as typeof written;
  } catch {
    return;
  }
  // Only the Soldeck this run started: a file left by an earlier run names a process that may be another program now.
  const pid = written.pid;
  if (written.run !== process.env.SOLDECK_BROWSER_RUN || typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    try { process.kill(pid, 'SIGTERM'); } catch { return; }
  }
  for (let attempt = 0; attempt < 30 && await listening(settings.port); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

export default async function teardown(): Promise<void> {
  const settings = browserSmokeSettings();
  await stopServer(settings);
  await dropSmokeDatabase(settings);
  fs.rmSync(path.dirname(settings.accessDir), { recursive: true, force: true });
}
