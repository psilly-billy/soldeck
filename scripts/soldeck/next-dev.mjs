// Runs `next` from apps/web with the repo-root .env added underneath Next's own env files,
// so one .env serves both the web app and the worker.
// Precedence: real environment > apps/web/.env*.local / .env* (Next) > repo-root .env.
// Usage (from apps/web): node ../../scripts/soldeck/next-dev.mjs dev --hostname 127.0.0.1 [--port N]
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readAppEnvValues, readEnvFile, rootEnvOverlay } from './env.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const appDir = process.cwd();
const overlay = rootEnvOverlay(readEnvFile(join(rootDir, '.env')), readAppEnvValues(appDir), process.env);

// Every Node process Next.js starts loads front-check.mjs first, so each request passes Soldeck's two checks
// before Next.js sees it (the development server answers some addresses of its own before the proxy runs).
// The app refuses to serve when it was started without this (apps/web/src/local-access.ts).
const frontCheck = `--import ${pathToFileURL(join(rootDir, 'scripts', 'soldeck', 'front-check.mjs')).href}`;
const nodeOptions = [overlay.NODE_OPTIONS ?? process.env.NODE_OPTIONS, frontCheck].filter(Boolean).join(' ');

const nextBin = createRequire(join(appDir, 'package.json')).resolve('next/dist/bin/next');
const child = spawn(process.execPath, [nextBin, ...process.argv.slice(2)], {
  cwd: appDir,
  env: { ...process.env, ...overlay, NODE_OPTIONS: nodeOptions },
  stdio: 'inherit',
});

// Ctrl-C reaches Next directly (same console / process group). On macOS/Linux, also forward signals sent only to
// this wrapper (Next ignores the duplicate). On Windows a handled signal is always a console event, which Next got
// too, and child.kill() there would be TerminateProcess and orphan next-server: just wait for Next to exit, so the
// process tree stays intact for `taskkill /T`.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  process.on(signal, () => {
    if (process.platform === 'win32') return;
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  });
}
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
child.on('error', error => {
  console.error(`Could not start next: ${error.message}`);
  process.exit(1);
});
