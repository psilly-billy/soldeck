// The few local-tool helpers that taking a backup needs (backup-run.ts), kept apart from checks.ts so the web
// app can take the backup before a schema upgrade (apps/web/src/migration-backup.ts) without bundling all of
// pnpm doctor. checks.ts re-exports them; import them from either.
import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import type { CheckResult } from './checks';
import { COMPOSE_SERVICE, parsePublishedPort, type ComposeContainerState } from './backup-commands';
import { localDatabasePort } from '../../packages/db/src/local-database-url';

type Env = Record<string, string | undefined>;

function firstLine(text: string): string {
  return text.split(/\r?\n/).map(l => l.trim()).find(Boolean)?.slice(0, 200) ?? '';
}

/** True when DATABASE_URL is unset or points at the local Compose port (so `docker compose` provides the database). */
export function usesComposeDatabase(env: Env): boolean {
  const raw = env.DATABASE_URL?.trim();
  if (!raw) return true;
  try {
    const url = new URL(raw);
    const local = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname);
    return local && Number(url.port || 5432) === localDatabasePort(env);
  } catch {
    return false;
  }
}

/** Finds an executable on PATH (honours PATHEXT on Windows). Absolute or relative paths are checked as given. */
export function findExecutable(name: string, env: Env = process.env): string | null {
  const windows = process.platform === 'win32';
  const exts = windows ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  const candidates = (base: string) => windows && !/\.\w+$/.test(base) ? exts.map(ext => base + ext.toLowerCase()) : [base];
  const isFile = (path: string) => { try { return statSync(path).isFile(); } catch { return false; } };
  if (isAbsolute(name) || name.includes('/') || name.includes('\\')) {
    return candidates(name).concat(name).find(isFile) ?? null;
  }
  for (const dir of (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)) {
    const found = candidates(join(dir, name)).find(isFile);
    if (found) return found;
  }
  return null;
}

export interface CommandResult { ok: boolean; stdout: string; stderr: string; timedOut: boolean }

/**
 * How long the local tooling (doctor, setup, backup) waits for any one Docker command. A busy or
 * starting Docker Desktop can take well over 15 s to answer even `docker info`; a command that does
 * not answer in this time is reported as "did not answer", never as "not running" or "not found".
 */
export const DOCKER_TIMEOUT_MS = 90_000;

/** Runs a Docker command with the shared wait (`DOCKER_TIMEOUT_MS`). */
export function runDocker(docker: string, args: string[], timeoutMs = DOCKER_TIMEOUT_MS): Promise<CommandResult> {
  return runCommand(docker, args, timeoutMs);
}

/** "90 seconds" */
export function dockerWaitText(timeoutMs = DOCKER_TIMEOUT_MS): string {
  return `${Math.round(timeoutMs / 1000)} seconds`;
}

/** Runs a resolved executable with a timeout. .cmd/.bat files (gcloud on Windows) go through the shell. */
export function runCommand(file: string, args: string[], timeoutMs = 20_000): Promise<CommandResult> {
  const viaShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(file);
  const command = viaShell ? `"${file}"` : file;
  return new Promise(resolve => {
    execFile(command, args, { timeout: timeoutMs, windowsHide: true, shell: viaShell, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          stdout: String(stdout ?? '').trim(),
          stderr: String(stderr ?? '').trim(),
          timedOut: !!error && (error as NodeJS.ErrnoException & { killed?: boolean }).killed === true,
        });
      });
  });
}

/**
 * This checkout's own database container: running or not, and the address it publishes. One
 * `docker compose ps` answers both "is Docker running" and "is the container running"; then
 * `docker compose port` says where it listens. Both are scoped to the Compose project in `composeDir`.
 */
export async function composeContainerState(docker: string, composeDir: string,
  run: (file: string, args: string[]) => Promise<CommandResult> = runDocker): Promise<ComposeContainerState> {
  const running = await run(docker, ['compose', '--project-directory', composeDir, 'ps', '--status', 'running', '-q', COMPOSE_SERVICE]);
  if (!running.ok) {
    return { state: 'docker_unavailable', reason: running.timedOut ? `no answer within ${dockerWaitText()}` : firstLine(running.stderr) || 'no details' };
  }
  if (!running.stdout) return { state: 'not_running' };
  const mapped = await run(docker, ['compose', '--project-directory', composeDir, 'port', COMPOSE_SERVICE, '5432']);
  if (!mapped.ok) return { state: 'running', host: '', port: null };
  return { state: 'running', ...parsePublishedPort(mapped.stdout) };
}

/**
 * `DATABASE_URL=` with nothing after it. The tooling would use the bundled database, while the web app
 * and the worker read the empty value as an address. Reported so both never disagree. Pure.
 */
export function checkDatabaseUrlSetting(env: Env): CheckResult | null {
  if (env.DATABASE_URL === undefined || env.DATABASE_URL.trim()) return null;
  return {
    title: 'DATABASE_URL', status: 'fail', need: 'now',
    detail: 'is set but empty',
    fix: ['Delete the whole DATABASE_URL line from .env (and from your shell) to use the bundled database, or give it a full postgres:// address'],
  };
}
