// Runs `next` from apps/web with the repo-root .env added underneath Next's own env files,
// so one .env serves both the web app and the worker.
// Precedence: real environment > apps/web/.env*.local / .env* (Next) > repo-root .env.
// SOLDECK_ROOT_ENV=off leaves the repo-root .env out (the browser smoke test's server: only its own settings).
//
// Usage (from apps/web):
//   node ../../scripts/soldeck/next-dev.mjs start [--port N]   the production server (`pnpm start`)
//   node ../../scripts/soldeck/next-dev.mjs dev [--port N]     the development server (`pnpm dev`)
//   node ../../scripts/soldeck/next-dev.mjs build              the production build `start` serves
//
// `start` and `dev` always listen on 127.0.0.1 (or another loopback address given with --hostname;
// any other address is refused here), load the check in front of the server (front-check.mjs), and
// tell the app the address they listen on (SOLDECK_LOCAL_BIND_ADDRESS, apps/web/src/local-access.ts).
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readAppEnvValues, readEnvFile, rootEnvOverlay } from './env.mjs';

/** Files `next start` and `next build` read from apps/web, highest priority first (`next dev`: NEXT_DEV_ENV_FILES in env.mjs). */
export const NEXT_PRODUCTION_ENV_FILES = ['.env.production.local', '.env.local', '.env.production', '.env'];
/** Development-only env files: a production server does not read them. */
export const DEVELOPMENT_ONLY_ENV_FILES = ['.env.development.local', '.env.development'];
export const SERVER_COMMANDS = new Set(['start', 'dev']);
export const COMMANDS = new Set([...SERVER_COMMANDS, 'build']);
const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * The values of the repo-root .env, or none when `SOLDECK_ROOT_ENV=off` (a test server that must not pick up a
 * developer's own settings, such as a GitHub App).
 */
export function rootEnvValues(rootDir, processEnv = process.env) {
  return processEnv.SOLDECK_ROOT_ENV === 'off' ? {} : readEnvFile(join(rootDir, '.env'));
}

/**
 * The arguments for `next <command>` with the address to listen on settled, first: `--hostname <address>`,
 * 127.0.0.1 when none is given. Every spelling Next.js reads as the address is recognised (`--hostname x`,
 * `--hostname=x`, `-H x`, `-Hx`, `-H=x`). `error` when that address is not loopback (Next.js would listen there
 * for every computer on the network), when it is given twice, or when `--` appears: after it Next.js reads
 * options as plain words, so the address put in front could no longer be the one that counts.
 */
export function serverArguments(args) {
  const out = [];
  const hostnames = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--') return { error: 'Soldeck does not accept "--" here.' };
    const long = /^--hostname(?:=(.*))?$/.exec(arg);
    const short = /^-H(?:=?(.+))?$/.exec(arg);
    const match = long ?? short;
    if (match) {
      if (match[1] !== undefined) {
        hostnames.push(match[1]);
      } else {
        hostnames.push(args[index + 1] ?? '');
        index++;
      }
    } else {
      out.push(arg);
    }
  }
  if (hostnames.length > 1) return { error: 'Give --hostname once.' };
  const hostname = (hostnames[0] ?? '127.0.0.1').trim();
  if (!LOOPBACK_NAMES.has(hostname.toLowerCase())) {
    return { error: `Soldeck listens on this computer only (127.0.0.1, ::1 or localhost), not on "${hostname}".` };
  }
  return { args: ['--hostname', hostname, ...out], hostname };
}

function main() {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const appDir = process.cwd();
  const [command, ...rest] = process.argv.slice(2);
  if (!COMMANDS.has(command)) {
    console.error('Usage: node next-dev.mjs <start | dev | build> [options]');
    process.exit(2);
  }
  const envFiles = command === 'dev' ? undefined : NEXT_PRODUCTION_ENV_FILES;
  const overlay = rootEnvOverlay(rootEnvValues(rootDir), readAppEnvValues(appDir, envFiles), process.env);
  const env = { ...process.env, ...overlay };
  // Next.js reports anonymous usage to Vercel unless told not to. Soldeck sends nothing about its user anywhere;
  // whoever wants Next.js to report can set NEXT_TELEMETRY_DISABLED=0.
  env.NEXT_TELEMETRY_DISABLED ??= '1';

  let nextArgs = rest;
  if (SERVER_COMMANDS.has(command)) {
    if (env.VITEST?.trim()) {
      console.error('Refusing to start Soldeck while VITEST is set in the environment. Unset VITEST and run again.');
      process.exit(2);
    }
    const settled = serverArguments(rest);
    if (settled.error) {
      console.error(settled.error);
      process.exit(2);
    }
    nextArgs = settled.args;
    // The address Next.js listens on, for the app's own check (whatever a setting said).
    env.SOLDECK_LOCAL_BIND_ADDRESS = settled.hostname;
    // Every Node process Next.js starts loads front-check.mjs first, so each request passes Soldeck's two checks
    // before Next.js sees it (the development server answers some addresses of its own before the proxy runs).
    // The app refuses to serve when it was started without this (apps/web/src/local-access.ts).
    const frontCheck = `--import ${pathToFileURL(join(rootDir, 'scripts', 'soldeck', 'front-check.mjs')).href}`;
    env.NODE_OPTIONS = [overlay.NODE_OPTIONS ?? process.env.NODE_OPTIONS, frontCheck].filter(Boolean).join(' ');
    if (command === 'start') {
      const ignored = DEVELOPMENT_ONLY_ENV_FILES.filter(file => Object.keys(readEnvFile(join(appDir, file))).length > 0);
      if (ignored.length) {
        console.warn(`Soldeck does not read apps/web/${ignored.join(' or apps/web/')} any more. Move those settings to the .env file `
          + 'in the Soldeck folder, then restart Soldeck.');
      }
    }
  }

  const nextBin = createRequire(join(appDir, 'package.json')).resolve('next/dist/bin/next');
  const child = spawn(process.execPath, [nextBin, command, ...nextArgs], { cwd: appDir, env, stdio: 'inherit' });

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
}

/** True when this file is the program Node.js was asked to run (not imported by a test). */
function isMain() {
  if (!process.argv[1]) return false;
  try {
    const same = (path) => (process.platform === 'win32' ? path.toLowerCase() : path);
    return same(realpathSync(resolve(process.argv[1]))) === same(realpathSync(fileURLToPath(import.meta.url)));
  } catch {
    return false;
  }
}

if (isMain()) main();
