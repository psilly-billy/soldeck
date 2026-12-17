// Installing the dependencies of the version the checkout moved to: `pnpm install --frozen-lockfile` (with
// `--offline` for a rollback, which needs only what the store has from before), without a shell, its output in
// .local/logs/update.log. And, on Windows, waiting until no program runs from this folder any more, because
// Windows does not let a running program's file be replaced or deleted (EBUSY).
import { execFile, spawn, spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, statSync, writeSync } from 'node:fs';
import { basename, delimiter, dirname, join, win32 } from 'node:path';
import { windowsSystem32Program, windowsSystemRoot } from '../../../packages/core/src/windows-system-root.mjs';
import { updateLogFile } from './state.mjs';

export const INSTALL_TIMEOUT_MS = 15 * 60 * 1000;

const isFile = path => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

const envValue = (env, name) => Object.entries(env).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];

/**
 * How to run pnpm without a shell: `{ command, args }` to put before pnpm's own arguments, or null.
 * - `pnpm start` sets npm_execpath to pnpm itself: a JavaScript file runs with this Node, a program directly.
 * - Else pnpm on PATH: a program directly; on Windows `pnpm.cmd` is a batch file, which Node does not start
 *   without a shell, so the JavaScript it would run (npm's or corepack's layout) is run with this Node instead.
 */
export function pnpmCommand(env = process.env, platform = process.platform, execPath = process.execPath) {
  const execpath = envValue(env, 'npm_execpath');
  if (execpath && /pnpm/i.test(basename(execpath)) && isFile(execpath)) {
    return /\.[cm]?js$/i.test(execpath) ? { command: execPath, args: [execpath] } : { command: execpath, args: [] };
  }
  const dirs = (envValue(env, 'PATH') ?? '').split(platform === 'win32' ? ';' : delimiter).filter(Boolean);
  for (const dir of dirs) {
    const pathOf = (...parts) => (platform === 'win32' ? win32.join(dir, ...parts) : join(dir, ...parts));
    if (platform !== 'win32') {
      if (isFile(pathOf('pnpm'))) return { command: pathOf('pnpm'), args: [] };
      continue;
    }
    if (isFile(pathOf('pnpm.exe'))) return { command: pathOf('pnpm.exe'), args: [] };
    if (isFile(pathOf('pnpm.cmd'))) {
      for (const script of [pathOf('node_modules', 'pnpm', 'bin', 'pnpm.cjs'), pathOf('node_modules', 'corepack', 'dist', 'pnpm.js')]) {
        if (isFile(script)) return { command: execPath, args: [script] };
      }
    }
  }
  return null;
}

/** Ends a process and what it started. */
export function killTree(pid, platform = process.platform) {
  if (!pid) return;
  if (platform === 'win32') {
    spawnSync(windowsSystem32Program('taskkill'), ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
}

/**
 * The environment for pnpm install: without NODE_ENV=production (and npm's `production` setting), with which pnpm
 * leaves out the devDependencies, among them tsx, which pnpm start runs with.
 */
export function installEnv(env) {
  const out = { ...env };
  for (const key of Object.keys(out)) {
    if (key.toLowerCase() === 'node_env' && String(out[key]).trim().toLowerCase() === 'production') delete out[key];
    else if (key.toLowerCase() === 'npm_config_production') delete out[key];
  }
  return out;
}

/**
 * Runs `pnpm install --frozen-lockfile` (and `--offline`) in `rootDir`, its output appended to the update log.
 * Its own process group: a Ctrl-C in the terminal does not stop it halfway (`signal` does, for the supervisor).
 * Answers `{ ok, code, detail }`; never throws.
 *
 * No `--prefer-offline`: with --frozen-lockfile pnpm takes every package the lockfile names from the store when it
 * is there, and asks the registry only for what is missing; it reads no package lists to resolve versions. So the
 * packages fetched while the app still ran (prefetch.mjs) are used as they are, and the flag would change nothing
 * but the command shown in the repair steps.
 */
export function runInstall({ rootDir, offline = false, pnpm = pnpmCommand(), env = process.env, timeoutMs = INSTALL_TIMEOUT_MS, signal, logDir = rootDir }) {
  const args = ['install', '--frozen-lockfile', ...(offline ? ['--offline'] : []), '--config.confirm-modules-purge=false'];
  return runPnpm({ cwd: rootDir, args, label: 'pnpm install', pnpm, env, timeoutMs, signal, logDir });
}

/**
 * Runs pnpm with `args` in `cwd`, without a shell, its output appended to the update log of `logDir`, in its own
 * process group (a Ctrl-C in the terminal does not reach it; `signal` stops it and what it started). `label` names
 * it in the log. Answers `{ ok, code, detail }`; never throws.
 */
export function runPnpm({ cwd, args, label, pnpm = pnpmCommand(), env = process.env, timeoutMs = INSTALL_TIMEOUT_MS, signal, logDir = cwd }) {
  if (!pnpm) {
    return Promise.resolve({ ok: false, code: null, detail: 'pnpm was not found (it is what pnpm start runs with)' });
  }
  if (signal?.aborted) return Promise.resolve({ ok: false, code: null, detail: 'it was stopped' });
  const logFile = updateLogFile(logDir);
  mkdirSync(dirname(logFile), { recursive: true, mode: 0o700 });
  const fd = openSync(logFile, 'a', 0o600);
  writeSync(fd, `${new Date().toISOString()} pnpm ${args.join(' ')}\n`);
  return new Promise(done => {
    let settled = false;
    let timer;
    // When this process ends first (a crash, a second Ctrl-C), pnpm is ended with it: left running, it would go on
    // changing files the next start removes or puts back.
    const onProcessExit = () => killTree(child?.pid);
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.removeListener('exit', onProcessExit);
      signal?.removeEventListener('abort', onAbort);
      try {
        writeSync(fd, `${new Date().toISOString()} ${label}: ${result.ok ? 'done' : `failed (${result.detail})`}\n`);
        closeSync(fd);
      } catch {
        // The log is a help, not a step.
      }
      done(result);
    };
    let child;
    const onAbort = () => {
      killTree(child?.pid);
      finish({ ok: false, code: null, detail: 'it was stopped' });
    };
    try {
      child = spawn(pnpm.command, [...pnpm.args, ...args], {
        cwd, env: installEnv(env), shell: false, windowsHide: true, detached: true, stdio: ['ignore', fd, fd],
      });
    } catch (error) {
      finish({ ok: false, code: null, detail: error.message });
      return;
    }
    timer = setTimeout(() => {
      killTree(child.pid);
      finish({ ok: false, code: null, detail: `it did not finish within ${Math.round(timeoutMs / 60_000)} minutes` });
    }, timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    process.once('exit', onProcessExit);
    child.on('error', error => finish({ ok: false, code: null, detail: error.message }));
    child.on('exit', code => finish(code === 0 ? { ok: true, code: 0 } : { ok: false, code, detail: `exit code ${code}; see .local/logs/update.log` }));
  });
}

/**
 * Windows: the programs running from a file inside `rootDir` (`{ pid, name }`), such as the esbuild service tsx
 * starts, which keeps its .exe in node_modules busy until it exits. Empty elsewhere, and when it cannot be told.
 * Asked without blocking: the progress page keeps answering while PowerShell looks (it takes a second or so).
 */
export async function programsRunningFrom(rootDir, platform = process.platform, env = process.env) {
  if (platform !== 'win32') return [];
  const powershell = win32.join(windowsSystemRoot(env), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = '$root = $env:UPDATER_FOLDER.TrimEnd("\\") + "\\"; '
    + 'Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) } '
    + '| ForEach-Object { "$($_.ProcessId)`t$($_.Name)" }';
  const stdout = await new Promise(resolve => {
    execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...env, UPDATER_FOLDER: win32.resolve(rootDir) }, encoding: 'utf8', windowsHide: true, timeout: 20_000,
    }, (error, out) => resolve(error || typeof out !== 'string' ? null : out));
  });
  if (stdout === null) return [];
  return stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
    const [pid, name] = line.split('\t');
    return { pid: Number(pid), name: name ?? '' };
  }).filter(entry => Number.isInteger(entry.pid) && entry.pid !== process.pid);
}

/**
 * Waits (up to `timeoutMs`) until no program runs from `rootDir`. Answers those still running then (empty: none).
 * Nothing is ended here: such a program may be another of the user's own.
 */
export async function waitUntilFolderFree(rootDir, { timeoutMs = 30_000, list = programsRunningFrom, pauseMs = 1_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const running = await list(rootDir);
    if (!running.length || Date.now() >= deadline) return running;
    await new Promise(resolve => setTimeout(resolve, pauseMs));
  }
}
