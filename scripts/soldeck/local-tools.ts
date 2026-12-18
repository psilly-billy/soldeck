// The few local-tool helpers that taking a backup needs (backup-run.ts), kept apart from checks.ts so the web
// app can take the backup before a schema upgrade (apps/web/src/migration-backup.ts) without bundling all of
// pnpm doctor. checks.ts re-exports them; import them from either. Starting the database container is here too,
// shared by `pnpm setup:local` and `pnpm start`.
import { execFile, spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import type { CheckResult } from './checks';
import {
  COMPOSE_SERVICE, ownServerIdentityCommand, parsePublishedPort, parseServerIdentity, publishingContainerFrom, serverIdentityCommand, type ComposeContainerState, type DatabaseTarget,
  type PublishingContainerState, type ServerIdentityAnswer,
} from './backup-commands';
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

/**
 * Runs a resolved executable with a timeout. .cmd/.bat files (gcloud on Windows) go through the shell.
 * `extraEnv` is added to this process's environment for the child only (a password for `docker exec -e`).
 */
export function runCommand(file: string, args: string[], timeoutMs = 20_000, extraEnv?: Record<string, string>): Promise<CommandResult> {
  const viaShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(file);
  const command = viaShell ? `"${file}"` : file;
  return new Promise(resolve => {
    execFile(command, args, {
      timeout: timeoutMs, windowsHide: true, shell: viaShell, maxBuffer: 4 * 1024 * 1024,
      ...(extraEnv && Object.keys(extraEnv).length ? { env: { ...process.env, ...extraEnv } } : {}),
    },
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
 * `docker compose up -d --wait` in `composeDir`: starts this folder's database container (creating it from its
 * volume when needed) and waits until its health check passes. `pnpm setup:local` shows Compose's output;
 * `quiet` keeps it for the caller (`pnpm start` shows it only when starting failed).
 */
export function composeUpDatabase(docker: string, composeDir: string, options: { extraEnv?: Record<string, string>; quiet?: boolean } = {}): { ok: boolean; output: string } {
  const result = spawnSync(docker, ['compose', 'up', '-d', '--wait'], {
    cwd: composeDir, stdio: options.quiet ? 'pipe' : 'inherit', windowsHide: true, encoding: 'utf8',
    env: { ...process.env, ...options.extraEnv },
  });
  return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() || (result.error?.message ?? '') };
}

/** What `pnpm start` asks before it starts this folder's database container, which does not answer on its port. */
export interface StoppedDatabaseSteps {
  /** Why Docker cannot start it (not installed, not running, not answering), or null when Docker runs. */
  dockerProblem: () => Promise<CheckResult | null>;
  /** The folder whose container this folder's Compose project name belongs to, when it is another folder's. */
  otherFolder: () => Promise<string | null>;
  /** This folder's database container or its data volume exists: `pnpm setup:local` was run here. */
  ownDatabaseExists: () => Promise<boolean>;
  composeUp: () => { ok: boolean; output: string };
}

/**
 * `pnpm start` with this folder's own Compose database stopped (after a restart of the computer, or
 * `docker stop`): starts that container and nothing else (no password, no other setup step). It never
 * starts another folder's container, and never creates a database that did not exist. `lines` says why
 * it did not start, and what to do.
 */
export async function startStoppedDatabase(address: string, steps: StoppedDatabaseSteps,
  print: (line: string) => void): Promise<{ ok: true } | { ok: false; lines: string[] }> {
  const problem = await steps.dockerProblem();
  if (problem) {
    const fix = (problem.fix ?? []).map(step => step.replace(/run this command again$/, 'run pnpm start again'));
    return { ok: false, lines: [`PostgreSQL is not running on ${address}, and Soldeck cannot start it without Docker. ${problem.title}: ${problem.detail}.`, ...fix] };
  }
  const other = await steps.otherFolder();
  if (other) {
    return { ok: false, lines: [`PostgreSQL is not running on ${address}. This folder uses the database container of ${other}, so it is not started from here. Run pnpm start in that folder first, then here again.`] };
  }
  if (!await steps.ownDatabaseExists()) {
    return { ok: false, lines: [`PostgreSQL is not running on ${address}, and this folder has no database container yet. Run pnpm setup:local first. (If this folder uses the database of another Soldeck folder, run pnpm start in that folder first.)`] };
  }
  print(`PostgreSQL was not running on ${address}: starting this folder's database container (docker compose up -d --wait).`);
  const up = steps.composeUp();
  if (up.ok) return { ok: true };
  const tail = up.output.split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(-5);
  return { ok: false, lines: ['The database container did not start:', ...tail, 'See docker compose logs postgres, then run pnpm start again.'] };
}

/**
 * The running container that serves DATABASE_URL's address when it is not this checkout's own: for example the
 * database container of another Soldeck folder that this folder shares (docs/multiple-installs.md). Asks Docker
 * for every running container that publishes the port (`docker ps --filter publish=<port>`), then reads their
 * port bindings, image and Compose labels (`docker inspect`); publishingContainerFrom decides. Read-only.
 */
export async function findPublishingContainer(docker: string, target: Pick<DatabaseTarget, 'host' | 'port'>,
  run: (file: string, args: string[]) => Promise<CommandResult> = runDocker): Promise<PublishingContainerState> {
  const unavailable = (result: CommandResult): PublishingContainerState => ({
    state: 'docker_unavailable', reason: result.timedOut ? `no answer within ${dockerWaitText()}` : firstLine(result.stderr) || 'no details',
  });
  const listed = await run(docker, ['ps', '-q', '--no-trunc', '--filter', `publish=${target.port}`]);
  if (!listed.ok) return unavailable(listed);
  const ids = listed.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!ids.length) return { state: 'none' };
  const inspected = await run(docker, ['inspect', ...ids]);
  if (!inspected.ok) return unavailable(inspected);
  let parsed: unknown;
  try {
    parsed = JSON.parse(inspected.stdout);
  } catch {
    return { state: 'docker_unavailable', reason: 'docker inspect did not answer with JSON' };
  }
  return publishingContainerFrom(parsed, target);
}

/**
 * The identity of the PostgreSQL server inside a container (SERVER_IDENTITY_SQL, read with `docker exec ... psql`),
 * connected to the database and user from DATABASE_URL, to compare with the one read through DATABASE_URL
 * (backup-commands.ts `sameServer`). Read-only. The password goes only into the environment of `docker`; error
 * text is the first line psql or Docker printed, with the password removed should it ever appear.
 */
export async function readServerIdentityInContainer(docker: string, containerId: string, target: Pick<DatabaseTarget, 'user' | 'password' | 'database'>,
  run: (file: string, args: string[], env: Record<string, string>) => Promise<CommandResult> = (file, args, env) => runCommand(file, args, DOCKER_TIMEOUT_MS, env)): Promise<ServerIdentityAnswer> {
  return runIdentityCommand(docker, serverIdentityCommand(containerId, target), target, run);
}

/** The same read in this checkout's own Compose container (`docker compose exec -T postgres psql`). Read-only. */
export async function readServerIdentityInOwnContainer(docker: string, composeDir: string, target: Pick<DatabaseTarget, 'user' | 'password' | 'database'>,
  run: (file: string, args: string[], env: Record<string, string>) => Promise<CommandResult> = (file, args, env) => runCommand(file, args, DOCKER_TIMEOUT_MS, env)): Promise<ServerIdentityAnswer> {
  return runIdentityCommand(docker, ownServerIdentityCommand(composeDir, target), target, run);
}

async function runIdentityCommand(docker: string, command: { args: string[]; env: Record<string, string> } | null, target: Pick<DatabaseTarget, 'password'>,
  run: (file: string, args: string[], env: Record<string, string>) => Promise<CommandResult>): Promise<ServerIdentityAnswer> {
  if (!command) return { ok: false, reason: 'the database name in DATABASE_URL cannot be passed to psql as a plain name' };
  const result = await run(docker, command.args, command.env);
  const clean = (text: string) => (target.password ? text.replaceAll(target.password, '***') : text);
  if (!result.ok) {
    return { ok: false, reason: result.timedOut ? `no answer within ${dockerWaitText()}` : clean(firstLine(result.stderr) || firstLine(result.stdout)) || 'no details' };
  }
  const identity = parseServerIdentity(result.stdout);
  return identity ? { ok: true, identity } : { ok: false, reason: 'psql in the container did not answer with the server identity' };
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
