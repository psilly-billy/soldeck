// Prerequisite and health checks shared by `pnpm setup:local` and `pnpm doctor`.
// Every check here is read-only; the one exception is the bundled database's password at the end
// (`ensureBundledDatabasePassword`), which only setup uses. Pure helpers are unit tested in tests/local-tooling.test.ts.
import { execFile, spawn } from 'node:child_process';
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { Agent, request as httpRequest } from 'node:http';
import { createRequire } from 'node:module';
import { createConnection, createServer, type Socket } from 'node:net';
import { join, posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ACCESS_LINK_PATH, ACCESS_PROOF_PARAM, ACCESS_SIGNATURE_HEADER, accessConnectionName, accessDirectory, accessLinkUrl, accessProofMatches,
  createAccessLinkTicket, newAccessProofChallenge, readOrCreateAccessKey, signAccessRequest,
} from '../../packages/core/src/local-access-key';
import {
  resolveTofuBinary, TofuBinaryError, tofuStartFailureCode, tofuStartFailureMessage, type TofuBinary,
} from '../../packages/core/src/tofu-binary';
import { databaseUrlFromEnv, localDatabasePort, parsePort } from '../../packages/db/src/local-database-url';
import { parseEnvText } from './env.mjs';
import { COMPOSE_SERVICE, sharedContainerLabel, type ComposeContainerState } from './backup-commands';
import type { BackupPlan } from './backup-run';
import { DATABASE_SCHEMA_VERSION } from '../../packages/db/src/schema-version';
import { readBackupStatus } from './backup-files';
import { getUpdateStatus, updateCheckEnabled, UPDATE_CHECK_SETTING, type StatusInput } from './update-check';
import {
  checkDatabaseUrlSetting, composeContainerState, DOCKER_TIMEOUT_MS, dockerWaitText, findExecutable, runCommand, runDocker, usesComposeDatabase, type CommandResult,
} from './local-tools';

export {
  checkDatabaseUrlSetting, composeContainerState, DOCKER_TIMEOUT_MS, dockerWaitText, findExecutable, runCommand, runDocker, usesComposeDatabase, type CommandResult,
};
import type { BackupStatusReport } from './backup-policy';

/** pnpm doctor's fix for a database whose schema is older than this checkout's. */
export const OLDER_SCHEMA_FIX = 'Restart the worker or web app (pnpm start); they apply migrations at startup, and pnpm start backs the database up first (backups/)';

/** Same value as `DEFAULT_ORGANIZATION_ID` in packages/db (a local install has one organization). */
const DEFAULT_ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';

export const DEFAULT_WEB_PORT = 3000;
export const MIN_NODE = { major: 22, minor: 13, patch: 0 };
/** The Node.js lines Soldeck is tested on (CI), with the lowest release of each: package.json engines "^22.13.0 || ^24.0.0 || ^26.0.0". */
export const SUPPORTED_NODE_LINES = [MIN_NODE, { major: 24, minor: 0, patch: 0 }, { major: 26, minor: 0, patch: 0 }] as const;
export const PNPM_MAJOR = 11;

export type CheckStatus = 'pass' | 'warn' | 'fail' | 'skip';
/** When the user needs the thing being checked: to run Soldeck at all, to connect a GCP project, or to deploy. */
export type CheckNeed = 'now' | 'connect' | 'deploy';

export interface CheckResult {
  title: string;
  status: CheckStatus;
  detail: string;
  /** Exact commands or steps that fix a warn/fail. */
  fix?: string[];
  need?: CheckNeed;
}

type Env = Record<string, string | undefined>;

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

export interface Version { major: number; minor: number; patch: number }

/** First `x.y[.z]` version in the text (e.g. "v22.13.1", "OpenTofu v1.9.0", "Docker Compose version v2.30.3-desktop.1"). */
export function parseVersion(text: string | undefined): Version | null {
  const match = text?.match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3] ?? 0) };
}

export function compareVersions(a: Version, b: Version): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

export function formatVersion(v: Version): string {
  return `${v.major}.${v.minor}.${v.patch}`;
}

/** package.json engines: "^22.13.0 || ^24.0.0 || ^26.0.0". */
export function nodeVersionSupported(version: string): boolean {
  const v = parseVersion(version);
  return !!v && SUPPORTED_NODE_LINES.some(line => v.major === line.major && compareVersions(v, line) >= 0);
}

/** pnpm version from `npm_config_user_agent` ("pnpm/11.2.2 npm/? node/v22.23.2 win32 x64"). */
export function pnpmVersionFromUserAgent(userAgent: string | undefined): string | null {
  return userAgent?.match(/\bpnpm\/(\d+\.\d+\.\d+\S*)/)?.[1] ?? null;
}

export function webPort(env: Env): number {
  return parsePort(env.SOLDECK_WEB_PORT) ?? DEFAULT_WEB_PORT;
}

/** host:port/dbname of a connection string, without user or password. */
export function describeDatabaseUrl(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.hostname}:${url.port || 5432}${url.pathname || ''}`;
  } catch {
    return '(unparseable DATABASE_URL)';
  }
}

const NEED_TEXT: Record<CheckNeed, string> = {
  now: 'required to run Soldeck',
  connect: 'needed before you connect a GCP project',
  deploy: 'needed only to deploy',
};

const LABEL: Record<CheckStatus, string> = { pass: '[ ok ]', warn: '[warn]', fail: '[FAIL]', skip: '[skip]' };
const COLOR: Record<CheckStatus, string> = { pass: '\x1b[32m', warn: '\x1b[33m', fail: '\x1b[31m', skip: '\x1b[90m' };

export function formatResult(result: CheckResult, color = false): string {
  const label = color ? `${COLOR[result.status]}${LABEL[result.status]}\x1b[0m` : LABEL[result.status];
  const need = result.need && (result.status === 'warn' || result.status === 'fail') ? ` (${NEED_TEXT[result.need]})` : '';
  const lines = [`${label} ${result.title}: ${result.detail}${need}`];
  for (const [index, step] of (result.status === 'warn' || result.status === 'fail' ? result.fix ?? [] : []).entries()) {
    lines.push(`       ${index === 0 ? 'Fix:' : '    '} ${step}`);
  }
  return lines.join('\n');
}

export function summarize(results: CheckResult[]): { pass: number; warn: number; fail: number; skip: number } {
  const counts = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const result of results) counts[result.status] += 1;
  return counts;
}

export function formatSummary(results: CheckResult[]): string {
  const c = summarize(results);
  return `${c.pass} ok, ${c.warn} warning${c.warn === 1 ? '' : 's'}, ${c.fail} failed${c.skip ? `, ${c.skip} skipped` : ''}`;
}

// ---------------------------------------------------------------------------
// Process and network helpers
// ---------------------------------------------------------------------------

/** True when something already listens on 127.0.0.1:port. */
export async function portInUse(port: number): Promise<boolean> {
  const listenFails = await new Promise<boolean>(resolve => {
    const server = createServer();
    server.once('error', () => resolve(true));
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => server.close(() => resolve(false)));
  });
  if (listenFails) return true;
  return new Promise<boolean>(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const done = (value: boolean) => { socket.destroy(); resolve(value); };
    socket.setTimeout(1_000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

export interface HealthBody {
  status?: string;
  database?: { status?: string };
  schema?: { status?: string; expectedVersion?: number; actualVersion?: number | null };
  worker?: { status?: string };
  authentication?: { status?: string };
}

interface LocalAnswer {
  status: number;
  body: string;
  socket: Socket;
  /** The connection the answer arrived on, as text (`accessConnectionName`). Null when the system does not say. */
  connection: string | null;
}

class ConnectionChanged extends Error {}

/** The connection behind `socket`, seen from the end that made it: the far end is the server. */
function connectionNameOf(socket: Socket): string | null {
  return accessConnectionName({
    serverAddress: socket.remoteAddress, serverPort: socket.remotePort,
    clientAddress: socket.localAddress, clientPort: socket.localPort,
  });
}

/** A request that is signed: it leaves on `socket` or not at all, and `sign` makes the header for that connection. */
interface SignedOn {
  socket: Socket;
  sign: (connection: string) => string;
}

/**
 * One `GET` to 127.0.0.1:`port` through `agent`. Nothing is sent before the connection is known:
 * the request leaves with `end()`, which is called only once the connection is the one in
 * `signedOn` (when given). The access key is never a part of it: a request that must show it comes
 * from this user is signed for that one connection. The answer is read up to 1 MiB.
 */
function localGet(agent: Agent, port: number, path: string, timeoutMs: number, signedOn?: SignedOn): Promise<LocalAnswer> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', agent, headers: { Accept: 'application/json' } });
    const timer = setTimeout(() => request.destroy(new Error('No answer in time.')), timeoutMs);
    const fail = (error: Error) => {
      clearTimeout(timer);
      reject(error);
    };
    request.once('error', fail);
    request.once('response', response => {
      // Read now: once the answer has ended it no longer says which connection it came on, or where that led.
      const socket = response.socket;
      const connection = connectionNameOf(socket);
      const chunks: Buffer[] = [];
      let length = 0;
      response.on('data', (chunk: Buffer) => {
        length += chunk.length;
        if (length > 1024 * 1024) request.destroy(new Error('The answer is too long.'));
        else chunks.push(chunk);
      });
      response.once('error', fail);
      response.once('end', () => {
        clearTimeout(timer);
        resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), socket, connection });
      });
    });
    request.once('socket', socket => {
      if (signedOn) {
        // Only a connection that is open has two ends to name, and only this one is known to lead to Soldeck.
        const connection = socket === signedOn.socket ? connectionNameOf(socket) : null;
        if (!connection) {
          request.destroy(new ConnectionChanged('The connection changed.'));
          return;
        }
        request.setHeader(ACCESS_SIGNATURE_HEADER, signedOn.sign(connection));
      }
      request.end();
    });
  });
}

/**
 * A fresh one-time link that links a browser to the Soldeck on `port`. `next` is where the browser
 * goes afterwards (a path inside Soldeck). Throws `AccessKeyError` when the key folder cannot be used.
 */
export function newAccessLink(port: number, env: Env = process.env, next?: string): string {
  return accessLinkUrl(`http://127.0.0.1:${port}`, createAccessLinkTicket(accessDirectory(env)).ticket, next);
}

/**
 * GET /api/health on the local web port, as this user. null when what answers there is not this
 * user's Soldeck (or nothing answers).
 *
 * Health needs the access key, and any program may be listening on the port: one of another user,
 * waiting for exactly this request. So the key is never sent, to anything:
 *
 * 1. The program on the port first proves that it holds this user's key (`accessProof`: an answer
 *    only the key can make, that does not disclose the key). The proof names the connection it
 *    was given on, both ends. A program that passes the question on to a real Soldeck gets a proof
 *    for its own connection to that Soldeck, which is not this one, and is asked nothing more.
 * 2. The health request then goes out on that same connection, signed with the key
 *    (`signAccessRequest`) instead of carrying it. The signature is good for `GET /api/health` on
 *    that one connection for half a minute, and a real Soldeck accepts it on no other.
 *
 * `env` is the environment the web app runs with, so both look for the key in the same folder.
 */
export async function fetchHealth(port: number, timeoutMs = 3_000, env: Env = process.env): Promise<HealthBody | null> {
  let key: string;
  try {
    key = readOrCreateAccessKey(accessDirectory(env));
  } catch {
    return null;
  }
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const healthPath = '/api/health';
  try {
    // A second try only when the server closed the connection between the two requests.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const challenge = newAccessProofChallenge();
        const proof = await localGet(agent, port, `${ACCESS_LINK_PATH}?${ACCESS_PROOF_PARAM}=${challenge}`, timeoutMs);
        if (proof.status !== 200 || !proof.connection) return null;
        const answer = (JSON.parse(proof.body) as { proof?: unknown } | null)?.proof;
        if (!accessProofMatches(answer, key, challenge, proof.connection)) return null;
        const health = await localGet(agent, port, healthPath, timeoutMs, {
          socket: proof.socket,
          sign: connection => signAccessRequest(key, { method: 'GET', target: healthPath, connection }),
        });
        const body = JSON.parse(health.body) as HealthBody;
        return typeof body?.status === 'string' ? body : null;
      } catch (error) {
        if (!(error instanceof ConnectionChanged)) return null;
      }
    }
    return null;
  } finally {
    agent.destroy();
  }
}

/**
 * HTTP status of GET /api/health, or null when nothing answers HTTP on the port. Sent without the
 * access key: this asks an unknown program what it is.
 */
export async function probeHttp(port: number, timeoutMs = 3_000): Promise<number | null> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
    await response.body?.cancel();
    return response.status;
  } catch {
    return null;
  }
}

/** Setup and doctor: the access key exists and this user can read it. Creates it when it is missing. */
export function checkAccessKey(env: Env = process.env): CheckResult {
  const folder = accessDirectory(env);
  try {
    readOrCreateAccessKey(folder);
    return { title: 'Access key', status: 'pass', detail: `in ${folder} (only your user account can read it)` };
  } catch {
    return {
      title: 'Access key', status: 'fail', need: 'now',
      detail: `Soldeck cannot read or create its access key in ${folder}, so it refuses every request`,
      fix: ['Check that your user account can write to that folder', 'Or set SOLDECK_ACCESS_DIR in .env to a folder only you can read'],
    };
  }
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

export function checkNode(version = process.versions.node): CheckResult {
  const ok = nodeVersionSupported(version);
  return {
    title: 'Node.js', status: ok ? 'pass' : 'fail', need: 'now',
    detail: ok ? version : `${version} found; Soldeck needs Node.js 24 (recommended), Node.js 26, or 22.13 or later in the Node 22 line`,
    fix: ['Install Node.js 24: https://nodejs.org/en/download (or `nvm install 24` / `fnm install 24`)'],
  };
}

export async function checkPnpm(env: Env = process.env): Promise<CheckResult> {
  let version = pnpmVersionFromUserAgent(env.npm_config_user_agent);
  if (!version) {
    const pnpm = findExecutable('pnpm', env);
    version = pnpm ? (await runCommand(pnpm, ['--version'])).stdout || null : null;
  }
  const fix = ['corepack enable && corepack prepare pnpm@11 --activate', 'or: npm install --global pnpm@11'];
  if (!version) return { title: 'pnpm', status: 'fail', need: 'now', detail: 'not found', fix };
  const major = parseVersion(version)?.major;
  return major === PNPM_MAJOR
    ? { title: 'pnpm', status: 'pass', detail: version }
    : { title: 'pnpm', status: 'warn', need: 'now', detail: `${version} found; Soldeck is tested with pnpm ${PNPM_MAJOR}`, fix };
}

export interface DockerState {
  docker: string | null; running: boolean; composeVersion: string | null;
  /** Linux: the daemon runs but this user may not use its socket (not in the `docker` group). */
  permissionDenied?: boolean;
  /** `docker info` did not answer within `DOCKER_TIMEOUT_MS`: Docker is busy or starting, not known to be stopped. */
  timedOut?: boolean;
  /** `docker compose version` did not answer within `DOCKER_TIMEOUT_MS`. */
  composeTimedOut?: boolean;
  /** The wait that was used, for the messages. */
  timeoutMs?: number;
}

export async function inspectDocker(env: Env = process.env, timeoutMs = DOCKER_TIMEOUT_MS,
  run: (file: string, args: string[], timeoutMs: number) => Promise<CommandResult> = runCommand): Promise<DockerState> {
  const docker = findExecutable('docker', env);
  if (!docker) return { docker: null, running: false, composeVersion: null };
  const [info, compose] = await Promise.all([
    run(docker, ['info', '--format', '{{.ServerVersion}}'], timeoutMs),
    run(docker, ['compose', 'version', '--short'], timeoutMs),
  ]);
  return dockerStateFrom(docker, info, compose, timeoutMs);
}

/** What the answers of `docker info` and `docker compose version` say. Pure. */
export function dockerStateFrom(docker: string, info: CommandResult, compose: CommandResult, timeoutMs = DOCKER_TIMEOUT_MS): DockerState {
  const running = info.ok && !!info.stdout;
  const permissionDenied = !running && !info.timedOut && /permission denied/i.test(`${info.stderr}\n${info.stdout}`);
  return {
    docker, running, composeVersion: compose.ok ? compose.stdout : null, permissionDenied,
    timedOut: !running && info.timedOut, composeTimedOut: !compose.ok && compose.timedOut, timeoutMs,
  };
}

/**
 * Docker and Compose results. `databaseAnswers`: the database Soldeck uses already answers on its
 * port, so a Docker that is slow to answer is a warning (Soldeck can run), not a failure.
 */
export function checkDocker(state: DockerState, needed: boolean, databaseAnswers = false): CheckResult[] {
  const need: CheckNeed = 'now';
  const off = !needed;
  const wait = dockerWaitText(state.timeoutMs);
  const slow = (title: string, command: string): CheckResult => off
    ? { title, status: 'skip', detail: `\`${command}\` did not answer within ${wait} (not needed: DATABASE_URL points at your own database)` }
    : databaseAnswers
      ? {
          title, status: 'warn',
          detail: `\`${command}\` did not answer within ${wait}; Docker is busy or still starting. The database already answers on its port, so Soldeck can run`,
          fix: ['If this lasts, restart Docker Desktop (Linux: `sudo systemctl restart docker`), then run this command again'],
        }
      : {
          title, status: 'fail', need,
          detail: `\`${command}\` did not answer within ${wait}; Docker is busy or still starting (this does not mean it is stopped)`,
          fix: ['Wait until Docker Desktop says it is running, or restart it (Linux: `sudo systemctl restart docker`), then run this command again'],
        };
  if (!state.docker) {
    return [{
      title: 'Docker', status: off ? 'skip' : 'fail', need,
      detail: off ? 'not found (not needed: DATABASE_URL points at your own database)' : 'not found (it runs the local PostgreSQL database)',
      fix: [
        'Install Docker Desktop: https://docs.docker.com/get-docker/ (Linux: Docker Engine + the Compose plugin)',
        'or use a PostgreSQL you already have: set DATABASE_URL=postgres://user:password@host:port/db in .env',
      ],
    }];
  }
  const results: CheckResult[] = [state.running
    ? { title: 'Docker', status: 'pass', detail: 'running' }
    : state.timedOut ? slow('Docker', 'docker info')
    : state.permissionDenied ? {
        title: 'Docker', status: off ? 'skip' : 'fail', need,
        detail: 'the Docker daemon is running, but your user may not use it (permission denied on the Docker socket)',
        fix: ['sudo usermod -aG docker $USER, then log out and back in (or run `newgrp docker`), then run this command again'],
      }
    : {
        title: 'Docker', status: off ? 'skip' : 'fail', need,
        detail: 'installed but the Docker daemon is not running',
        fix: ['Start Docker Desktop (Linux: `sudo systemctl start docker`), then run this command again'],
      }];
  const compose = parseVersion(state.composeVersion ?? undefined);
  if (!state.composeVersion && state.composeTimedOut) {
    results.push(slow('Docker Compose', 'docker compose version'));
  } else if (!compose || compose.major < 2) {
    results.push({
      title: 'Docker Compose', status: off ? 'skip' : 'fail', need,
      detail: state.composeVersion ? `${state.composeVersion} found; Compose v2 is required` : 'the `docker compose` plugin was not found',
      fix: ['Install Compose v2: https://docs.docker.com/compose/install/'],
    });
  } else {
    results.push({ title: 'Docker Compose', status: 'pass', detail: state.composeVersion! });
  }
  return results;
}

export interface GcloudState { gcloud: string | null }

export async function inspectGcloud(env: Env = process.env): Promise<GcloudState> {
  return { gcloud: findExecutable('gcloud', env) };
}

/**
 * The Google Cloud CLI only matters for signing in: Soldeck's "Sign in with Google" button runs it.
 * Being installed but not signed in is fine (the user signs in from the Soldeck start page).
 */
export function checkGcloud(state: GcloudState): CheckResult {
  if (!state.gcloud) {
    return {
      title: 'gcloud CLI', status: 'warn', need: 'connect', detail: 'not found. Soldeck uses it when you sign in with Google',
      fix: ['Install the Google Cloud CLI: https://cloud.google.com/sdk/docs/install, then run this command again'],
    };
  }
  return { title: 'gcloud CLI', status: 'pass', detail: 'installed' };
}

/** Which Google sign-in Soldeck found (Application Default Credentials). Never holds a secret. */
export interface GoogleSignInState {
  source: 'environment_file' | 'gcloud_file' | 'metadata_server' | 'none';
  path: string | null;
  account: string | null;
  /** Set when a sign-in exists but Google would not give Soldeck a token for it. */
  error: string | null;
  /** Set when the code that reads the sign-in could not be loaded: `pnpm install` has not run since an update. */
  missingModule?: string;
}

/**
 * The name of the module an import could not find, or null for any other error. Such an error means this
 * folder was updated but `pnpm install` has not run since: a package of Soldeck is not linked yet, or a
 * dependency is not downloaded. Node.js says ERR_MODULE_NOT_FOUND (import) or MODULE_NOT_FOUND (require).
 */
export function missingModule(error: unknown): string | null {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  if (code !== 'ERR_MODULE_NOT_FOUND' && code !== 'MODULE_NOT_FOUND') return null;
  return /Cannot find (?:package|module) '([^']+)'/.exec(String(message))?.[1] ?? 'a module';
}

/** The check result for a part of Soldeck that is not installed (see missingModule). */
export function notInstalledResult(title: string, moduleName: string): CheckResult {
  return {
    title, status: 'fail', need: 'now',
    detail: `part of Soldeck is not installed in this folder (${moduleName} is missing): run pnpm install after every update`,
    fix: ['pnpm install'],
  };
}

/** Loads the Google Cloud code doctor uses. Tests replace it. */
export interface DoctorGoogleModules {
  credentials: () => Promise<typeof import('../../packages/gcp/src/gcp-user-credentials')>;
  accountAccess: () => Promise<typeof import('../../packages/gcp/src/gcp-account-access')>;
  verification: () => Promise<typeof import('../../packages/gcp/src/gcp-verification')>;
}

const doctorGoogleModules: DoctorGoogleModules = {
  credentials: () => import('../../packages/gcp/src/gcp-user-credentials'),
  accountAccess: () => import('../../packages/gcp/src/gcp-account-access'),
  verification: () => import('../../packages/gcp/src/gcp-verification'),
};

/** Reads the sign-in the worker will use, and asks Google for one token to prove it still works. Read-only. */
export async function inspectGoogleSignIn(modules: Pick<DoctorGoogleModules, 'credentials'> = doctorGoogleModules): Promise<GoogleSignInState> {
  let credentials: Awaited<ReturnType<DoctorGoogleModules['credentials']>>;
  try {
    credentials = await modules.credentials();
  } catch (error) {
    const missing = missingModule(error);
    if (missing === null) throw error;
    return { source: 'none', path: null, account: null, error: null, missingModule: missing };
  }
  const described = await credentials.describeCredentials();
  if (described.source === 'none') return { source: 'none', path: null, account: null, error: null };
  try {
    await credentials.getUserAccessToken();
  } catch (error) {
    return { source: described.source, path: described.path, account: null, error: error instanceof Error ? error.message : String(error) };
  }
  return { source: described.source, path: described.path, account: await credentials.getSignedInAccount().catch(() => null), error: null };
}

export function checkGoogleSignIn(state: GoogleSignInState): CheckResult {
  const title = 'Google account';
  if (state.missingModule) return notInstalledResult(title, state.missingModule);
  if (state.source === 'none') {
    return { title, status: 'pass', detail: 'not signed in yet. You will sign in with Google from the Soldeck start page' };
  }
  const where = state.source === 'environment_file' ? ` (GOOGLE_APPLICATION_CREDENTIALS: ${state.path})`
    : state.source === 'metadata_server' ? " (this Google Cloud machine's own identity)" : '';
  if (state.error) {
    return {
      title, status: 'warn', need: 'connect', detail: `${firstLine(state.error)}${where}`,
      fix: ['Open Soldeck and click "Sign in with Google"'],
    };
  }
  return { title, status: 'pass', detail: `signed in as ${state.account ?? 'an account Google did not name'}${where}` };
}

export interface TofuStartResult {
  ok: boolean;
  stdout: string;
  /** The system's error code when the program could not be started (ENOENT, EACCES, EINVAL...). */
  startError?: string;
}

/**
 * Starts the OpenTofu program the way the worker does: directly, never through a shell. Never
 * rejects: a program that cannot be started is an answer (`startError`), also when Node refuses
 * to start it at all and throws instead of reporting it later (it does that for some files, such
 * as a `.ps1` on Windows).
 */
export function startTofuDirectly(
  file: string, args: string[], timeoutMs = 20_000, run: typeof execFile = execFile,
): Promise<TofuStartResult> {
  return new Promise(resolve => {
    try {
      run(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
        const startError = error ? tofuStartFailureCode(error) : null;
        resolve({ ok: !error, stdout: String(stdout ?? '').trim(), ...(startError ? { startError } : {}) });
      });
    } catch (error) {
      resolve({ ok: false, stdout: '', startError: tofuStartFailureCode(error, true)! });
    }
  });
}

/**
 * Checks the OpenTofu program the worker will run. It asks the same function as the worker which
 * program that is (`resolveTofuBinary`) and starts it the same way, so it cannot pass for a
 * program the worker then fails to start.
 */
export async function checkTofu(
  env: Env = process.env,
  start: (file: string, args: string[]) => Promise<TofuStartResult> = startTofuDirectly,
): Promise<CheckResult> {
  const fix = [
    'Install OpenTofu: https://opentofu.org/docs/intro/install/ (Windows: `winget install OpenTofu.Tofu`; macOS: `brew install opentofu`; Linux: the .deb/.rpm repository or `snap install --classic opentofu`, see the guide)',
    'or set SOLDECK_TOFU_BIN in .env to the full path of the tofu program',
  ];
  const warn = (detail: string): CheckResult => ({ title: 'OpenTofu', status: 'warn', need: 'deploy', detail, fix });
  let binary: TofuBinary;
  try {
    binary = resolveTofuBinary(env);
  } catch (error) {
    if (error instanceof TofuBinaryError) return warn(error.message);
    throw error;
  }
  const result = await start(binary.file, ['version']);
  if (result.startError) {
    return warn(!binary.configured && result.startError === 'ENOENT' ? '`tofu` is not on PATH' : tofuStartFailureMessage(binary, result.startError));
  }
  const version = parseVersion(result.stdout);
  return result.ok && version
    ? { title: 'OpenTofu', status: 'pass', detail: `${formatVersion(version)}${binary.configured ? ` (SOLDECK_TOFU_BIN)` : ''}` }
    : warn(`${binary.file} did not report a version`);
}

/** A database check that also says when the database on the port belongs to another folder's Compose project. */
export type DatabasePortResult = CheckResult & {
  /** The database there is not this folder's container but this folder uses it: setup must not start Compose here. */
  notOurs?: { folder: string | null };
};

/** Whose PostgreSQL holds the port: answers of Docker and of a sign-in with this folder's settings. */
export interface DatabasePortFacts {
  port: number;
  inUse: boolean;
  /** `docker compose port` of this folder's project names exactly this port. */
  ours: boolean;
  /** Docker did not answer in time, so whose port it is could not be asked. */
  dockerTimedOut: boolean;
  /** The Compose container of another folder that publishes the port, when Docker says so. */
  owner: { project: string; folder: string } | null;
  /** Signing in with this folder's settings (DATABASE_URL or the bundled database's user and password). */
  signIn: LoginAnswer | null;
}

/** Steps to change the shared database's password from the folder that owns its container. */
export function rotateFromOwnerSteps(folder: string): string[] {
  return [
    `To change that database's password, run it from the folder that owns the container: cd "${folder}", then pnpm setup:local (stop every Soldeck that uses the database first)`,
    `Then copy the SOLDECK_DB_PASSWORD line from "${join(folder, '.env')}" into this folder's .env (if this folder has DATABASE_URL, put the new password into it instead)`,
  ];
}

/**
 * The database port check, from its facts. Pure. A port that holds a database this folder's settings
 * already sign in to is never answered with "pick another port": that would give this folder a new,
 * empty database and hide the data in the one it uses.
 */
export function databasePortResult(facts: DatabasePortFacts): DatabasePortResult {
  const { port } = facts;
  const title = `Database port ${port}`;
  if (!facts.inUse) return { title, status: 'pass', detail: 'free' };
  if (facts.ours) return { title, status: 'pass', detail: "in use by this checkout's PostgreSQL container" };
  const signsIn = facts.signIn === 'ok';
  if (facts.dockerTimedOut) {
    return {
      title, status: 'warn',
      detail: `in use; Docker did not answer within ${dockerWaitText()}, so it is not known whose database that is`
        + (signsIn ? ". This folder's settings sign in to it" : ''),
      fix: ['Run this command again once Docker answers (Docker Desktop shows it is running). Do not change SOLDECK_DB_PORT for this: the database you use is probably the one on this port'],
    };
  }
  if (facts.owner) {
    const where = `the PostgreSQL container of the Compose project "${facts.owner.project}" in ${facts.owner.folder}`;
    if (signsIn) {
      return {
        title, status: 'warn', notOurs: { folder: facts.owner.folder },
        detail: `in use by ${where}. This folder's settings sign in to it, so this folder uses that database; it is not started or changed from here`,
        fix: rotateFromOwnerSteps(facts.owner.folder),
      };
    }
    const why = facts.signIn === 'wrong_password' ? 'the password is not the one that database has'
      : facts.signIn && typeof facts.signIn === 'object' ? facts.signIn.error : 'not asked';
    return {
      title, status: 'fail', need: 'now', notOurs: { folder: facts.owner.folder },
      detail: `in use by ${where}, and this folder's settings do not sign in to it (${why})`,
      fix: [
        `If this folder should use that database: copy the SOLDECK_DB_PASSWORD line from "${join(facts.owner.folder, '.env')}" into this folder's .env (or put that password into DATABASE_URL), then run this command again`,
        `Only if this folder should have a separate, new and empty database: add SOLDECK_DB_PORT=${port + 1} and COMPOSE_PROJECT_NAME=<a name of its own> to .env, then run this command again`,
      ],
    };
  }
  if (signsIn) {
    return {
      title, status: 'warn', notOurs: { folder: null },
      detail: "in use by a PostgreSQL that is not this folder's container (another program, or a container Docker did not name). This folder's settings sign in to it, so this folder uses that database; it is not started or changed from here",
    };
  }
  return {
    title, status: 'fail', need: 'now', detail: 'already in use by another program or another Soldeck checkout',
    fix: [
      'If that is the database this folder should use, fix the password in .env (SOLDECK_DB_PASSWORD, or DATABASE_URL) so this folder signs in to it',
      `Otherwise, for a separate, new and empty database: add SOLDECK_DB_PORT=${port + 1} to .env (Compose and Soldeck both read it), then run this command again`,
    ],
  };
}

export async function checkDatabasePort(env: Env, docker: DockerState, composeDir: string,
  signIn: (connectionString: string) => Promise<LoginAnswer> = url => signInToDatabase(composeDir, url)): Promise<DatabasePortResult> {
  const port = localDatabasePort(env);
  if (!await portInUse(port)) return databasePortResult({ port, inUse: false, ours: false, dockerTimedOut: false, owner: null, signIn: null });
  let ours = false;
  let owner: DatabasePortFacts['owner'] = null;
  let dockerTimedOut = !!(docker.docker && (docker.timedOut || docker.composeTimedOut));
  if (docker.docker && docker.running) {
    const mapped = await runDocker(docker.docker, ['compose', '--project-directory', composeDir, 'port', COMPOSE_SERVICE, '5432']);
    dockerTimedOut ||= mapped.timedOut;
    ours = mapped.ok && parsePort(mapped.stdout.split(':').pop()) === port;
    if (!ours && !dockerTimedOut) owner = await composeOwnerOfPort(docker.docker, port, composeDir);
  }
  const answer = ours ? null : await signIn(databaseUrlFromEnv(env));
  return databasePortResult({ port, inUse: true, ours, dockerTimedOut, owner, signIn: answer });
}

/** The Compose project and folder of another folder's container that publishes `port`, or null. */
async function composeOwnerOfPort(docker: string, port: number, composeDir: string): Promise<{ project: string; folder: string } | null> {
  const ids = await runDocker(docker, ['ps', '-q', '--filter', `publish=${port}`]);
  const id = ids.ok ? ids.stdout.split(/\r?\n/).map(l => l.trim()).find(Boolean) : undefined;
  if (!id) return null;
  const labels = await runDocker(docker, ['inspect', '--format',
    '{{ index .Config.Labels "com.docker.compose.project" }}|{{ index .Config.Labels "com.docker.compose.project.working_dir" }}', id]);
  const [project, folder] = labels.ok ? labels.stdout.split('|').map(part => part.trim()) : [];
  if (!project || !folder || samePath(folder, composeDir)) return null;
  return { project, folder };
}

/** Same directory? Case-insensitive on Windows (Docker Desktop may report C:\WORK for C:\work). */
export function samePath(a: string, b: string, platform = process.platform): boolean {
  const norm = (p: string) => {
    if (platform === 'win32') return win32.resolve(p).replace(/\\+$/, '').toLowerCase();
    return posix.resolve(p).replace(/\/+$/, '');
  };
  return norm(a) === norm(b);
}

/**
 * Setup: the Compose project name (by default the folder name, e.g. `soldeck`) must not already belong to
 * another checkout. Otherwise `docker compose up` here would recreate that checkout's database container.
 */
export async function checkComposeProject(docker: DockerState, composeDir: string, env: Env = {},
  signIn: (connectionString: string) => Promise<LoginAnswer> = url => signInToDatabase(composeDir, url)): Promise<DatabasePortResult | null> {
  if (!docker.docker || !docker.running) return null;
  const ids = await runDocker(docker.docker, ['compose', '--project-directory', composeDir, 'ps', '-a', '-q']);
  const id = ids.ok ? ids.stdout.split(/\r?\n/).map(l => l.trim()).find(Boolean) : undefined;
  if (!id) return null;
  const labels = await runDocker(docker.docker, ['inspect', '--format',
    '{{ index .Config.Labels "com.docker.compose.project" }}|{{ index .Config.Labels "com.docker.compose.project.working_dir" }}', id]);
  const [project, workingDir] = labels.ok ? labels.stdout.split('|') : [];
  if (!workingDir?.trim() || samePath(workingDir.trim(), composeDir)) return null;
  return composeProjectResult(project.trim(), workingDir.trim(), await signIn(databaseUrlFromEnv(env)));
}

/** The Compose project name belongs to another folder. Pure. */
export function composeProjectResult(project: string, folder: string, signIn: LoginAnswer): DatabasePortResult {
  const title = 'Compose project';
  if (signIn === 'ok') {
    return {
      title, status: 'warn', notOurs: { folder },
      detail: `the Compose project "${project}" belongs to ${folder}, and this folder's settings sign in to its database, so this folder uses that database; it is not started or changed from here`,
      fix: rotateFromOwnerSteps(folder),
    };
  }
  return {
    title, status: 'fail', need: 'now', notOurs: { folder },
    detail: `the Compose project "${project}" belongs to ${folder}; starting it here would replace that folder's database container`,
    fix: [
      `If this folder should use that database: copy the SOLDECK_DB_PASSWORD line from "${join(folder, '.env')}" into this folder's .env, then run this command again`,
      'Only if this folder should have a separate, new and empty database: add COMPOSE_PROJECT_NAME=<a name of its own> to .env in this folder (with its own SOLDECK_DB_PORT and SOLDECK_WEB_PORT), then run this command again',
    ],
  };
}

export async function checkWebPort(env: Env): Promise<{ result: CheckResult; running: HealthBody | null }> {
  const port = webPort(env);
  const title = `Web port ${port}`;
  if (!await portInUse(port)) return { result: { title, status: 'pass', detail: 'free' }, running: null };
  const health = await fetchHealth(port, 3_000, env);
  if (health) return { result: { title, status: 'pass', detail: 'Soldeck is already running here' }, running: health };
  const httpStatus = await probeHttp(port, 3_000);
  if (httpStatus !== null) {
    return {
      result: {
        title, status: 'fail', need: 'now',
        detail: `in use; GET /api/health answered HTTP ${httpStatus} without Soldeck's health JSON`,
        fix: [
          'If this is Soldeck, look at its terminal for a build or runtime error',
          ...(httpStatus === 401 ? [
            'HTTP 401 can be a Soldeck that was started before an update: stop it and start it again',
            'HTTP 401 can also be a Soldeck that uses another access key: started by another user of this computer, or with another SOLDECK_ACCESS_DIR',
          ] : []),
          `Otherwise add SOLDECK_WEB_PORT=${port === DEFAULT_WEB_PORT ? 3001 : port + 1} to .env, or run pnpm start --port <free port>`,
        ],
      },
      running: null,
    };
  }
  return {
    result: {
      title, status: 'fail', need: 'now', detail: 'already in use by another program',
      fix: [`Add SOLDECK_WEB_PORT=${port === DEFAULT_WEB_PORT ? 3001 : port + 1} to .env, or run pnpm start --port <free port>`],
    },
    running: null,
  };
}

/** Doctor: can we reach the database, and is its schema current? */
export async function checkDatabase(connectionString: string, rootDir: string, composeDb = usesComposeDatabase({ DATABASE_URL: connectionString })): Promise<CheckResult> {
  const where = describeDatabaseUrl(connectionString);
  const title = 'Database';
  let pg: typeof import('pg');
  try {
    const required = createRequire(join(rootDir, 'packages/db/package.json'))('pg') as typeof import('pg') & { default?: typeof import('pg') };
    pg = required.default ?? required;
  } catch {
    return { title, status: 'fail', need: 'now', detail: 'the pg module is missing', fix: ['pnpm install'] };
  }
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 4_000, statement_timeout: 4_000 });
  try {
    await client.connect();
    const { rows } = await client.query<{ present: string | null }>("SELECT to_regclass('soldeck_migrations') AS present");
    if (!rows[0]?.present) {
      const tables = (await client.query<{ n: number }>('SELECT count(*)::int AS n FROM pg_catalog.pg_tables WHERE schemaname = current_schema()')).rows[0]?.n ?? 0;
      if (tables > 0) {
        return { title, status: 'fail', need: 'now', detail: `${where} has ${tables} table${tables === 1 ? '' : 's'} but was never set up by Soldeck; Soldeck will not add its tables to it`, fix: ['Point DATABASE_URL at an empty database, or remove DATABASE_URL to use the bundled one'] };
      }
      return { title, status: 'warn', need: 'now', detail: `${where} reachable; no Soldeck schema yet (web or worker creates it on first start)`, fix: ['pnpm start'] };
    }
    const version = (await client.query<{ v: number | null }>('SELECT max(version) AS v FROM soldeck_migrations')).rows[0]?.v ?? 0;
    if (version === DATABASE_SCHEMA_VERSION) return { title, status: 'pass', detail: `${where}, schema version ${version} (current)` };
    if (version < DATABASE_SCHEMA_VERSION) {
      return { title, status: 'warn', need: 'now', detail: `${where}, schema version ${version}; this checkout expects ${DATABASE_SCHEMA_VERSION}`, fix: [OLDER_SCHEMA_FIX] };
    }
    return { title, status: 'fail', need: 'now', detail: `${where}, schema version ${version} is newer than this checkout (${DATABASE_SCHEMA_VERSION})`, fix: ['Update this checkout to the newest release by hand (docs/upgrading.md, "Update by hand"), or restore the backup you took before upgrading'] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const wrongPassword = ['28P01', '28000'].includes(String((error as { code?: unknown }).code));
    return {
      title, status: 'fail', need: 'now', detail: `cannot connect to ${where} (${firstLine(message)})`,
      fix: composeDb && wrongPassword
        ? [`pnpm setup:local   (makes the bundled database's password match ${DB_PASSWORD_SETTING} in .env, or says why it cannot)`]
        : composeDb
          ? ['pnpm setup:local']
          : ['Check DATABASE_URL in .env and that the database server is running'],
    };
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Doctor: the newest backup of Soldeck's database, and what to warn about (backup-policy.ts). Pure. */
export function backupCheckResult(report: BackupStatusReport): CheckResult {
  const title = 'Backups';
  const notes = report.notes?.length ? `. ${report.notes.join(' ')}` : '';
  const detail = report.summary + (report.enabled ? '; automatic backups on (daily, and before each schema upgrade)' : '');
  if (report.status === 'ok') return { title, status: 'pass', detail: `${detail}${notes}` };
  // `pnpm backup` helps only when there is no recent backup; the other warnings (backups of an earlier
  // database, a file dated in the future, a folder others can read) say their own fix.
  const noRecentBackup = !report.newest || report.newest.ageMs > 2 * 24 * 60 * 60 * 1000;
  const fix = noRecentBackup ? ['pnpm backup takes one now', 'See docs/backup-and-restore.md'] : ['See docs/backup-and-restore.md'];
  return { title, status: 'warn', detail: `${detail}. ${report.warnings.join(' ')}${notes ? ` ${report.notes!.join(' ')}` : ''}`, fix };
}

/**
 * Doctor: how a backup would be taken right now (backup-run.ts `planBackup`, which checks without dumping),
 * so the route is shown before the first automatic backup, not only after it. `plan` is the plan, or the
 * reason no backup can be taken. Pure.
 */
export function backupRouteResult(plan: { route: BackupPlan['route']; program: string } | { refused: string; fix: string[] }): CheckResult {
  const title = 'Backup route';
  if ('refused' in plan) {
    return {
      title, status: 'warn',
      detail: `no backup can be taken now: ${plan.refused} Until this is fixed, pnpm backup and the daily backup fail, and a start that upgrades the schema stops before it changes anything`,
      fix: plan.fix.length ? plan.fix : ['See docs/backup-and-restore.md'],
    };
  }
  const { route } = plan;
  if (route.kind === 'container') return { title, status: 'pass', detail: "pg_dump in this checkout's database container" };
  if (route.kind === 'shared') {
    return { title, status: 'pass', detail: `${sharedContainerLabel(route.container)}, checked to be the server DATABASE_URL reaches. It works only while that container runs` };
  }
  return { title, status: 'pass', detail: `the pg_dump on this computer (${plan.program}), connecting to DATABASE_URL${route.why ? `, because ${route.why.replace(/\. Backing it up with the pg_dump on this computer.*$/s, '')}` : ''}` };
}

/** How long `pnpm doctor` waits for GitHub when it has no recent answer of the update check. */
export const DOCTOR_UPDATE_TIMEOUT_MS = 3_000;

/**
 * Doctor: is a newer release out (update-check.ts)? The kept answer when it is recent, else one look at
 * GitHub of at most 3 seconds. Never a failure: a newer release is a warning, a look that did not work is
 * skipped with its reason, and SOLDECK_UPDATE_CHECK=off asks nothing.
 */
export async function checkForUpdate(
  rootDir: string, env: Env, options: Pick<StatusInput, 'fetch' | 'now' | 'install' | 'url'> = {},
): Promise<CheckResult> {
  const title = 'Updates';
  if (!updateCheckEnabled(env)) return { title, status: 'skip', detail: `not checked (${UPDATE_CHECK_SETTING} is off)` };
  // The line names no reason why this copy cannot update from the app, so git is not asked (install: 'skip').
  const status = await getUpdateStatus({ rootDir, env, refresh: 'if-due', timeoutMs: DOCTOR_UPDATE_TIMEOUT_MS, install: 'skip', ...options });
  if (status.latest) {
    return {
      title, status: 'warn',
      detail: `Update available: ${status.latest.version} (this copy is ${status.current}) — see Settings → Updates or docs/upgrading.md`,
    };
  }
  if (status.error) return { title, status: 'skip', detail: status.error };
  return { title, status: 'pass', detail: `no newer release on the ${status.channel} channel (this copy is ${status.current})` };
}

/** Doctor: reads the backups folder (read-only). */
export function checkBackups(rootDir: string, env: Env, now: Date = new Date()): CheckResult {
  return backupCheckResult(readBackupStatus({ rootDir, env, now }));
}

/** What `pnpm doctor` reads about this install's id. */
export interface InstallState {
  installId: string;
  storedFingerprint: string | null;
  liveFingerprint: string | null;
  conflicts: { environmentName: string; projectId: string; otherInstallId: string }[];
}

/** Doctor: this install's id, and environments that came from a copy of another install's database. Pure. */
export function installCheckResults(state: InstallState): CheckResult[] {
  const results: CheckResult[] = [];
  const copyDetection = state.liveFingerprint === null
    ? 'copy detection off: this database does not expose its fingerprint'
    : 'copy detection on';
  if (state.storedFingerprint && state.liveFingerprint && state.storedFingerprint !== state.liveFingerprint) {
    results.push({
      title: 'Install id', status: 'warn',
      detail: `${state.installId}; this database was copied or restored since it was last started, so the next start takes a new install id`,
      fix: ['See docs/multiple-installs.md before starting it, if the original install is still running'],
    });
  } else {
    results.push({ title: 'Install id', status: 'pass', detail: `${state.installId} (${copyDetection})` });
  }
  if (state.conflicts.length) {
    const others = [...new Set(state.conflicts.map(c => c.otherInstallId.slice(0, 8)))].join(', ');
    const names = state.conflicts.slice(0, 5).map(c => `${c.environmentName} (${c.projectId})`).join(', ');
    const more = state.conflicts.length > 5 ? ` and ${state.conflicts.length - 5} more` : '';
    results.push({
      title: 'Copied environments', status: 'warn',
      detail: `${state.conflicts.length} environment(s) were made by another Soldeck install (install ${others}), from a copy of its database or rebuilt from its records: ${names}${more}. `
        + 'Every change to them asks you to confirm first, because the original install may still be running their resources',
      fix: ['If the original install is stopped for good: answer "Yes, this install replaces the original" in Soldeck (Settings → Install), or run pnpm doctor --take-over', 'See docs/multiple-installs.md'],
    });
  }
  return results;
}

/** Doctor: reads the install id and conflicts (read-only). Empty when the schema predates install ids. */
export async function checkInstall(connectionString: string, rootDir: string): Promise<CheckResult[]> {
  let pg: typeof import('pg');
  try {
    const required = createRequire(join(rootDir, 'packages/db/package.json'))('pg') as typeof import('pg') & { default?: typeof import('pg') };
    pg = required.default ?? required;
  } catch {
    return [];
  }
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 4_000, statement_timeout: 4_000 });
  try {
    await client.connect();
    const present = (await client.query<{ present: string | null }>("SELECT to_regclass('soldeck_install') AS present")).rows[0]?.present;
    if (!present) return [];
    const identity = (await client.query<{ installId: string; fingerprint: string | null }>(
      'SELECT install_id::text AS "installId", db_fingerprint AS fingerprint FROM soldeck_install WHERE singleton')).rows[0];
    if (!identity) return [];
    let liveFingerprint: string | null = null;
    try {
      liveFingerprint = (await client.query<{ f: string | null }>(`SELECT (SELECT system_identifier::text FROM pg_control_system()) || ':' ||
        (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS f`)).rows[0]?.f ?? null;
    } catch {
      liveFingerprint = null;
    }
    const { rows: conflicts } = await client.query<{ environmentName: string; projectId: string; otherInstallId: string }>(
      `SELECT e.name AS "environmentName", ct.project_id AS "projectId", c.other_install_id AS "otherInstallId"
       FROM environments e
       JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
       CROSS JOIN LATERAL soldeck_environment_install_conflict(e.organization_id, e.id) c
       ORDER BY ct.project_id, e.name`);
    return installCheckResults({ installId: identity.installId, storedFingerprint: identity.fingerprint, liveFingerprint, conflicts });
  } catch {
    return [];
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Doctor: health of the running web app and worker, as reported by GET /api/health. */
export function checkRunningApp(port: number, health: HealthBody | null): CheckResult[] {
  if (!health) {
    return [{ title: 'Web app', status: 'skip', detail: `not running on http://127.0.0.1:${port} (start it with pnpm start)` }];
  }
  const results: CheckResult[] = [{
    title: 'Web app', status: health.status === 'ready' ? 'pass' : 'warn', need: 'now',
    detail: `http://127.0.0.1:${port} is ${health.status}`
      + (health.authentication?.status && health.authentication.status !== 'configured' ? ', it is not set up to serve this computer only (see docs/signing-in.md)' : ''),
    fix: ['See the other checks; restart with pnpm start after fixing them'],
  }];
  const worker = health.worker?.status ?? 'unknown';
  results.push(worker === 'fresh'
    ? { title: 'Worker', status: 'pass', detail: 'running (fresh heartbeat)' }
    : {
        title: 'Worker', status: 'warn', need: 'now',
        detail: worker === 'missing' ? 'has never reported in' : `heartbeat is ${worker}`,
        fix: ['Start it with pnpm start (web + worker) or pnpm worker in a second terminal'],
      });
  return results;
}

/** What `checkProjectAccess` needs from the access check (the worker's GcpAccountAccessAdapter.checkProject). */
export interface ProjectAccessAnswer {
  level: 'full' | 'partial' | 'read_only' | 'none';
  granted: string[];
  error?: string;
}

/** The one-line access summary for doctor, from the same answer the connection check uses. Pure. */
export function projectAccessResult(projectId: string, signIn: GoogleSignInState, access: ProjectAccessAnswer | null, summary?: string): CheckResult {
  const title = `Access in ${projectId}`;
  if (signIn.source === 'none' || signIn.error || !access) {
    return { title, status: 'skip', detail: 'sign in with Google first (from the Soldeck start page)' };
  }
  if (access.error) {
    return { title, status: 'warn', need: 'connect', detail: firstLine(access.error), fix: ['Check the project ID, and that you are signed in with the right Google account'] };
  }
  if (!access.granted.includes('resourcemanager.projects.get')) {
    return {
      title, status: 'fail', need: 'connect',
      detail: `your Google account cannot see ${projectId} (it doesn't have resourcemanager.projects.get there)`,
      fix: ['Check the project ID, or sign in with a Google account that has access to it'],
    };
  }
  return { title, status: 'pass', detail: summary ?? access.level };
}

/** Doctor --project: what the signed-in Google account can do in the project. Read-only (testIamPermissions). */
export async function checkProjectAccess(signIn: GoogleSignInState, projectId: string,
  modules: Pick<DoctorGoogleModules, 'accountAccess' | 'verification'> = doctorGoogleModules): Promise<CheckResult> {
  if (signIn.missingModule) return notInstalledResult(`Access in ${projectId}`, signIn.missingModule);
  if (signIn.source === 'none' || signIn.error) return projectAccessResult(projectId, signIn, null);
  let loaded: [Awaited<ReturnType<DoctorGoogleModules['accountAccess']>>, Awaited<ReturnType<DoctorGoogleModules['verification']>>];
  try {
    loaded = await Promise.all([modules.accountAccess(), modules.verification()]);
  } catch (error) {
    const missing = missingModule(error);
    if (missing === null) throw error;
    return notInstalledResult(`Access in ${projectId}`, missing);
  }
  const [{ GcpAccountAccessAdapter }, { projectAccessSummary }] = loaded;
  const access = await new GcpAccountAccessAdapter().checkProject(projectId);
  return projectAccessResult(projectId, signIn, access, access.error ? undefined : projectAccessSummary(projectId, access));
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).map(l => l.trim()).find(Boolean)?.slice(0, 200) ?? '';
}

/** Repo root, given import.meta.url of a file in scripts/soldeck. */
export function rootDirFrom(metaUrl: string): string {
  return fileURLToPath(new URL('../..', metaUrl));
}

/**
 * `pnpm doctor --take-over [--yes]`: connects to this install's database and runs the take-over
 * flow (scripts/soldeck/take-over.ts) with the terminal as its input. Returns the exit code.
 */
export async function takeOverFromTerminal(connectionString: string, rootDir: string, yes: boolean): Promise<number> {
  let pg: typeof import('pg');
  try {
    const required = createRequire(join(rootDir, 'packages/db/package.json'))('pg') as typeof import('pg') & { default?: typeof import('pg') };
    pg = required.default ?? required;
  } catch {
    console.error('The pg module is missing. Run pnpm install first.');
    return 1;
  }
  const [{ runDoctorTakeOver }, { createInterface }, { userInfo }] = await Promise.all([
    import('./take-over'), import('node:readline/promises'), import('node:os'),
  ]);
  const pool = new pg.Pool({ connectionString, max: 2, connectionTimeoutMillis: 4_000 });
  const lines = createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY) });
  let user = 'unknown user';
  try { user = userInfo().username || user; } catch { /* no user name */ }
  try {
    const present = (await pool.query<{ present: string | null }>("SELECT to_regclass('soldeck_install') AS present")).rows[0]?.present;
    if (!present) {
      console.error('This database has no install id yet. Start Soldeck once (pnpm start) so it applies its migrations.');
      return 1;
    }
    return await runDoctorTakeOver(pool, {
      print: line => console.log(line),
      ask: async question => {
        try { return await lines.question(question); } catch { return null; }
      },
      interactive: Boolean(process.stdin.isTTY),
    }, { organizationId: DEFAULT_ORGANIZATION_ID, actorName: `pnpm doctor --take-over (${user})`, yes });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Could not take over: ${firstLine(message)}`);
    return 1;
  } finally {
    lines.close();
    await pool.end().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// The bundled database's password
// ---------------------------------------------------------------------------
// The one part of this file that changes something; only `pnpm setup:local` calls it.

/** The setting in .env that holds the bundled database's password (Compose and Soldeck read it). */
export const DB_PASSWORD_SETTING = 'SOLDECK_DB_PASSWORD';
/** The user and database of the bundled PostgreSQL (docker-compose.yml). */
export const BUNDLED_DB_USER = 'soldeck';
/** The password every install had before `SOLDECK_DB_PASSWORD`: the same on every computer. */
export const LEGACY_DB_PASSWORD = 'soldeck';

/** 32 random characters from A-Z, a-z, 0-9, - and _: nothing that needs quoting in .env, a URL or a shell. */
export function newDatabasePassword(): string {
  return randomBytes(24).toString('base64url');
}

/**
 * The SCRAM-SHA-256 verifier PostgreSQL stores for `password` (RFC 5802, RFC 7677). `ALTER ROLE ...
 * PASSWORD '<verifier>'` sets the password without the password itself reaching the server, so it
 * cannot end up in a server log. Only for passwords of printable ASCII (SASLprep leaves them as they are).
 */
export function scramSha256Verifier(password: string, salt: Buffer = randomBytes(16), iterations = 4096): string {
  if (!/^[\x21-\x7e]+$/.test(password)) throw new Error('The database password must be printable ASCII without spaces.');
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

/**
 * .env text with `NAME=value` set. An existing uncommented line for that name has its text replaced,
 * keeping its line ending; otherwise the line is added at the end (after `comment`, when given),
 * with the line ending the file already uses. Every other byte of the file stays as it is.
 */
export function setEnvLine(text: string, name: string, value: string, comment?: string): string {
  const existing = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=[^\\r\\n]*`, 'm');
  if (existing.test(text)) return text.replace(existing, () => `${name}=${value}`);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  // One blank line before the new line: none added when the file is empty or already ends with one.
  const separator = !text || /\r?\n\r?\n$/.test(text) ? '' : /\r?\n$/.test(text) ? eol : eol + eol;
  return `${text}${separator}${comment ? `# ${comment}${eol}` : ''}${name}=${value}${eol}`;
}

/** The password in a postgres:// URL, or null. */
export function urlPassword(raw: string | undefined): string | null {
  if (!raw?.trim()) return null;
  try {
    return decodeURIComponent(new URL(raw.trim()).password);
  } catch {
    return null;
  }
}

/** Doctor: whether the bundled database still has the password that is the same on every computer. Pure; never shows a password. */
export function checkDatabasePassword(env: Env): CheckResult | null {
  if (!usesComposeDatabase(env)) return null;
  const title = 'Database password';
  if (env.DATABASE_URL?.trim()) {
    return urlPassword(env.DATABASE_URL) === LEGACY_DB_PASSWORD
      ? {
          title, status: 'warn',
          detail: 'DATABASE_URL uses the password the bundled database had in older versions, which is the same on every computer',
          fix: ['Remove DATABASE_URL from .env, then run pnpm setup:local: it gives the bundled database a random password and keeps your data'],
        }
      : { title, status: 'pass', detail: 'from DATABASE_URL' };
  }
  if (!env[DB_PASSWORD_SETTING]) {
    return {
      title, status: 'warn',
      detail: 'the bundled database still has the password of older versions, which is the same on every computer',
      fix: ['pnpm setup:local   (replaces it with a random password kept in .env; your data stays)'],
    };
  }
  return { title, status: 'pass', detail: `a random password (${DB_PASSWORD_SETTING} in .env)` };
}

/** Doctor: this checkout's database container must be published on this computer's own address only. Pure. */
export function checkContainerAddress(state: ComposeContainerState | null): CheckResult | null {
  if (state?.state !== 'running' || !state.host) return null;
  if (['127.0.0.1', '::1', 'localhost'].includes(state.host)) return null;
  return {
    title: 'Database address', status: 'warn',
    detail: `this checkout's PostgreSQL container listens on ${state.host}:${state.port}, so other computers on your network may reach it`,
    fix: ['pnpm setup:local   (recreates it from docker-compose.yml, which publishes it on 127.0.0.1 only; your data stays)'],
  };
}

export type LoginAnswer = 'ok' | 'wrong_password' | { error: string };

/** Whether the Compose volume that holds the database's data exists yet. */
export type DataVolumeState = 'new' | 'existing' | 'unknown';

export interface PasswordSetupSteps {
  /** The .env file's text ('' when there is none) and how to write it back (whole or not at all). */
  readEnvFile(): string;
  writeEnvFile(text: string): void;
  /** Whether the database's data volume exists (asked before anything starts). */
  dataVolume(): Promise<DataVolumeState>;
  /** `docker compose up -d --wait`, with `password` given to Compose. True when it worked. */
  composeUp(password: string): Promise<boolean>;
  /** Signs in to the bundled database over TCP, as Soldeck does. */
  login(password: string): Promise<LoginAnswer>;
  /** Sets the password of the database user from inside the container (no password needed there). */
  setPassword(password: string): Promise<{ ok: true } | { ok: false; error: string }>;
  /** Builds Soldeck's connection string from settings (the app's own `databaseUrlFromEnv`). */
  connectionString(env: Env): string;
  print(line: string): void;
  /** Waits between sign-in attempts (tests pass a function that does not wait). */
  pause?(ms: number): Promise<void>;
}

export interface PasswordSetupResult {
  results: CheckResult[];
  /** The database is up (started here, or already running). */
  started: boolean;
  /** A step was left for a later run (setup is not complete, though Soldeck can run). */
  incomplete?: boolean;
}

/** Sign-in attempts when the answer is not about the password (a database still starting, a reset connection). */
const LOGIN_ATTEMPTS = 4;

/**
 * `pnpm setup:local`: starts the bundled database, and makes sure it has a random password that is
 * kept in .env (`SOLDECK_DB_PASSWORD`) and that Soldeck uses.
 *
 * The rule throughout: .env and the database end up with the same password. .env gets the new
 * password only when the database has it (or is created with it), and the database keeps its old
 * password until the new one is safely on its way into .env.
 *
 * - New install (no data volume yet): the password is written to .env first, so PostgreSQL creates
 *   its data with it.
 * - Install from before this setting (data volume exists): nothing is written until the database's
 *   password has been changed (from inside the container) and the change is proved by signing in.
 *   If any step fails before that, .env stays as it was and the database keeps the old password.
 * - Soldeck must not be running while the password changes: its open connections hold the old one.
 * - A password only in the shell's environment is written to .env too, so every reader agrees.
 * - A database that takes neither password is not changed: the message says what to do.
 */
export async function ensureBundledDatabasePassword(
  env: Env, steps: PasswordSetupSteps, options: { soldeckRunning?: boolean } = {},
): Promise<PasswordSetupResult> {
  const title = 'Database password';
  const fail = (detail: string, fix: string[] = FIX_PASSWORD, started = true): PasswordSetupResult =>
    ({ started, results: [{ title, status: 'fail', need: 'now', detail, fix }] });
  const pause = steps.pause ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  /** Signs in; repeats an answer that is not about the password a few times. */
  const login = async (password: string): Promise<LoginAnswer> => {
    let answer: LoginAnswer = { error: 'not asked' };
    for (let attempt = 1; attempt <= LOGIN_ATTEMPTS; attempt++) {
      answer = await steps.login(password);
      if (answer === 'ok' || answer === 'wrong_password') return answer;
      if (attempt < LOGIN_ATTEMPTS) await pause(2_000);
    }
    return answer;
  };

  const explicit = env.DATABASE_URL?.trim();
  if (explicit) {
    // DATABASE_URL names the bundled database itself: Compose gets that password for a new container.
    const password = urlPassword(explicit) ?? '';
    const started = await steps.composeUp(password);
    const check = checkDatabasePassword(env);
    return { started, results: started && check ? [check] : [] };
  }
  // Soldeck must read the setting, or a new password would lock it out of its own database.
  const probe = 'probe-Value_1';
  if (urlPassword(steps.connectionString({ ...env, [DB_PASSWORD_SETTING]: probe })) !== probe) {
    const started = await steps.composeUp(LEGACY_DB_PASSWORD);
    return {
      started,
      results: [{
        title, status: 'warn', detail: `this version of Soldeck does not read ${DB_PASSWORD_SETTING}, so the database keeps the password of older versions`,
      }],
    };
  }

  const original = steps.readEnvFile();
  const inFile = parseEnvText(original)[DB_PASSWORD_SETTING] ?? '';
  const inShell = env[DB_PASSWORD_SETTING] ?? '';
  if (inFile && inShell && inFile !== inShell) {
    return fail(`${DB_PASSWORD_SETTING} is set in your shell and in .env with different values, so Soldeck and Compose could use different passwords`,
      [`Remove ${DB_PASSWORD_SETTING} from your shell's environment (.env holds it), then run pnpm setup:local again`], false);
  }
  if (!inFile && options.soldeckRunning) {
    return {
      started: true, incomplete: true,
      results: [{
        title, status: 'warn',
        detail: 'not changed while Soldeck is running: its open connections hold the current password, and the database container would be restarted under it',
        fix: ['Stop Soldeck (Ctrl+C where pnpm start runs), then run pnpm setup:local again, then start Soldeck'],
      }],
    };
  }
  const password = inFile || inShell || newDatabasePassword();
  const chosenHere = !inFile && !inShell;
  const writeEnv = () => {
    if (!inFile) {
      steps.writeEnvFile(setEnvLine(original, DB_PASSWORD_SETTING, password,
        'Password of the bundled PostgreSQL, made by pnpm setup:local. Do not change it by hand (see docs/settings.md).'));
    }
  };
  const kept = chosenHere ? `a new random password, kept in .env (${DB_PASSWORD_SETTING})` : `the password in .env (${DB_PASSWORD_SETTING})`;

  const volume = inFile ? 'existing' : await steps.dataVolume();
  if (volume === 'new') {
    // PostgreSQL creates its data with the password Compose gives it: .env must have it from now on,
    // also when `compose up` fails part-way (the data may already be created with it).
    writeEnv();
    if (!await steps.composeUp(password)) return { started: false, results: [] };
    const answer = await login(password);
    if (answer === 'ok') return { started: true, results: [{ title, status: 'pass', detail: kept }] };
    return fail(`could not sign in to the new database with the password in .env (${answer === 'wrong_password' ? 'wrong password' : answer.error})`,
      ['docker compose logs postgres', 'Then run pnpm setup:local again']);
  }

  // The data exists (or nobody could say): .env is written only once the database has the password.
  if (!await steps.composeUp(password)) return { started: false, results: [] };
  const first = await login(password);
  if (first === 'ok') {
    writeEnv();
    return { started: true, results: [{ title, status: 'pass', detail: kept }] };
  }
  if (first !== 'wrong_password') {
    return fail(`could not sign in to the database to check its password (${first.error}); nothing was changed`,
      ['docker compose logs postgres', 'Then run pnpm setup:local again']);
  }
  const legacy = await login(LEGACY_DB_PASSWORD);
  if (legacy !== 'ok') {
    return fail(inFile
      ? `the database does not take the password in .env (${DB_PASSWORD_SETTING}), and not the password of older versions either; nothing was changed`
      : `the database takes neither the password of older versions nor ${inShell ? `the ${DB_PASSWORD_SETTING} from your shell` : 'a new one'}; nothing was changed`);
  }
  steps.print('The database still has the password of older versions. Giving it the random password (your data stays)...');
  const changed = await steps.setPassword(password);
  if (!changed.ok) {
    return fail(`could not change the database password (${changed.error}); nothing was changed, the database keeps the password of older versions`);
  }
  // From here the database has the new password (psql confirmed the change).
  const proved = await login(password);
  if (proved === 'wrong_password') {
    // The change did not take: put the old one back, and keep .env as it was only if that worked.
    const back = await steps.setPassword(LEGACY_DB_PASSWORD);
    if (back.ok) {
      return fail('the new database password was refused right after it was set, so the old one was put back; nothing was changed');
    }
    writeEnv();
    return fail(`the new database password was refused right after it was set, and putting the old one back failed (${back.error}). `
      + `${DB_PASSWORD_SETTING} in .env holds the password the database was given`);
  }
  writeEnv();
  if (proved !== 'ok') {
    return {
      started: true,
      results: [{
        title, status: 'warn',
        detail: `the database was given a new random password, kept in .env (${DB_PASSWORD_SETTING}), but signing in with it could not be tried (${proved.error})`,
        fix: ['pnpm doctor   (checks that Soldeck signs in to the database)'],
      }],
    };
  }
  return { started: true, results: [{ title, status: 'pass', detail: `replaced the password of older versions with a random one, kept in .env (${DB_PASSWORD_SETTING})` }] };
}

const FIX_PASSWORD = [
  `If you know the database's password, set ${DB_PASSWORD_SETTING}=<that password> in .env, then run pnpm setup:local again`,
  'See "Database password" in docs/troubleshooting.md',
];

/** Signs in with a connection string (the same way Soldeck does) and runs one query. */
export async function signInToDatabase(rootDir: string, connectionString: string): Promise<LoginAnswer> {
  let pg: typeof import('pg');
  try {
    const required = createRequire(join(rootDir, 'packages/db/package.json'))('pg') as typeof import('pg') & { default?: typeof import('pg') };
    pg = required.default ?? required;
  } catch {
    return { error: 'the pg module is missing; run pnpm install' };
  }
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 10_000 });
  try {
    await client.connect();
    await client.query('SELECT 1');
    return 'ok';
  } catch (error) {
    const code = (error as { code?: string }).code;
    // 28P01: wrong password; 28000: no pg_hba entry or role (the same answer for a stranger).
    if (code === '28P01' || code === '28000') return 'wrong_password';
    return { error: firstLine(error instanceof Error ? error.message : String(error)) || 'no details' };
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Signs in to the bundled database on 127.0.0.1 with `password`. */
export function loginToBundledDatabase(rootDir: string, port: number, password: string): Promise<LoginAnswer> {
  return signInToDatabase(rootDir,
    `postgres://${BUNDLED_DB_USER}:${encodeURIComponent(password)}@127.0.0.1:${port}/${BUNDLED_DB_USER}`);
}

/**
 * Whether this folder's Compose project already has the volume with the database's data. Asks
 * Compose for the volume's full name (it depends on the project name), then Docker for the volume.
 */
export async function composeDataVolume(docker: string, composeDir: string,
  run: (file: string, args: string[]) => Promise<CommandResult> = runDocker): Promise<DataVolumeState> {
  const config = await run(docker, ['compose', '--project-directory', composeDir, 'config', '--format', 'json']);
  if (!config.ok) return 'unknown';
  let name: string | undefined;
  try {
    name = (JSON.parse(config.stdout) as { volumes?: Record<string, { name?: string }> }).volumes?.['postgres-data']?.name;
  } catch {
    return 'unknown';
  }
  if (!name) return 'unknown';
  const volume = await run(docker, ['volume', 'inspect', '--format', '{{.Name}}', name]);
  if (volume.ok) return 'existing';
  return /no such volume/i.test(volume.stderr) ? 'new' : 'unknown';
}

/**
 * Sets the bundled database user's password from inside this checkout's container, where the local
 * socket needs no password. The statement goes in on stdin (never a command-line argument) and
 * carries only the SCRAM verifier, not the password.
 */
export function setBundledDatabasePassword(docker: string, composeDir: string, password: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const sql = `ALTER ROLE ${BUNDLED_DB_USER} WITH PASSWORD '${scramSha256Verifier(password)}';\n`;
  return new Promise(resolve => {
    const child = spawn(docker, ['compose', '--project-directory', composeDir, 'exec', '-T', COMPOSE_SERVICE,
      'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '--username', BUNDLED_DB_USER, '--dbname', BUNDLED_DB_USER], {
      stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true,
    });
    let errors = '';
    const timer = setTimeout(() => child.kill(), DOCKER_TIMEOUT_MS);
    child.stderr!.on('data', chunk => { errors += String(chunk); });
    child.on('error', error => { clearTimeout(timer); resolve({ ok: false, error: error.message }); });
    child.on('close', code => {
      clearTimeout(timer);
      resolve(code === 0 ? { ok: true } : { ok: false, error: firstLine(errors) || `psql exited with code ${code}` });
    });
    child.stdin!.end(sql);
  });
}
