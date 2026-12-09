// Prerequisite and health checks shared by `pnpm setup:local` and `pnpm doctor`.
// Every check here is read-only. Pure helpers (version parsing, formatting) are unit tested in tests/local-tooling.test.ts.
import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { Agent, request as httpRequest } from 'node:http';
import { createRequire } from 'node:module';
import { createConnection, createServer, type Socket } from 'node:net';
import { delimiter, isAbsolute, join, posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ACCESS_LINK_PATH, ACCESS_PROOF_PARAM, ACCESS_SIGNATURE_HEADER, accessConnectionName, accessDirectory, accessLinkUrl, accessProofMatches,
  createAccessLinkTicket, newAccessProofChallenge, readOrCreateAccessKey, signAccessRequest,
} from '../../packages/core/src/local-access-key';
import {
  resolveTofuBinary, TofuBinaryError, tofuStartFailureCode, tofuStartFailureMessage, type TofuBinary,
} from '../../packages/core/src/tofu-binary';
import { localDatabasePort, parsePort } from '../../packages/db/src/local-database-url';
import { DATABASE_SCHEMA_VERSION } from '../../packages/db/src/schema-version';

/** Same value as `DEFAULT_ORGANIZATION_ID` in packages/db (a local install has one organization). */
const DEFAULT_ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';

export const DEFAULT_WEB_PORT = 3000;
export const MIN_NODE = { major: 22, minor: 13, patch: 0 };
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

/** package.json engines: ">=22.13 <23". */
export function nodeVersionSupported(version: string): boolean {
  const v = parseVersion(version);
  return !!v && v.major === MIN_NODE.major && compareVersions(v, MIN_NODE) >= 0;
}

/** pnpm version from `npm_config_user_agent` ("pnpm/11.2.2 npm/? node/v22.23.2 win32 x64"). */
export function pnpmVersionFromUserAgent(userAgent: string | undefined): string | null {
  return userAgent?.match(/\bpnpm\/(\d+\.\d+\.\d+\S*)/)?.[1] ?? null;
}

export function webPort(env: Env): number {
  return parsePort(env.SOLDECK_WEB_PORT) ?? DEFAULT_WEB_PORT;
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
    detail: ok ? version : `${version} found; Soldeck needs 22.13 or later in the Node 22 line`,
    fix: ['Install Node.js 22 LTS (22.13+): https://nodejs.org/en/download (or `nvm install 22` / `fnm install 22`)'],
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
}

export async function inspectDocker(env: Env = process.env): Promise<DockerState> {
  const docker = findExecutable('docker', env);
  if (!docker) return { docker: null, running: false, composeVersion: null };
  const [info, compose] = await Promise.all([
    runCommand(docker, ['info', '--format', '{{.ServerVersion}}'], 20_000),
    runCommand(docker, ['compose', 'version', '--short'], 15_000),
  ]);
  const running = info.ok && !!info.stdout;
  const permissionDenied = !running && /permission denied/i.test(`${info.stderr}\n${info.stdout}`);
  return { docker, running, composeVersion: compose.ok ? compose.stdout : null, permissionDenied };
}

export function checkDocker(state: DockerState, needed: boolean): CheckResult[] {
  const need: CheckNeed = 'now';
  const off = !needed;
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
  if (!compose || compose.major < 2) {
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
}

/** Reads the sign-in the worker will use, and asks Google for one token to prove it still works. Read-only. */
export async function inspectGoogleSignIn(): Promise<GoogleSignInState> {
  const credentials = await import('../../apps/worker/src/gcp-user-credentials');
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

export async function checkDatabasePort(env: Env, docker: DockerState, composeDir: string): Promise<CheckResult> {
  const port = localDatabasePort(env);
  const title = `Database port ${port}`;
  if (!await portInUse(port)) return { title, status: 'pass', detail: 'free' };
  if (docker.docker && docker.running) {
    const mapped = await runCommand(docker.docker, ['compose', '--project-directory', composeDir, 'port', 'postgres', '5432'], 15_000);
    if (mapped.ok && parsePort(mapped.stdout.split(':').pop()) === port) {
      return { title, status: 'pass', detail: "in use by this checkout's PostgreSQL container" };
    }
  }
  return {
    title, status: 'fail', need: 'now', detail: 'already in use by another program or another Soldeck checkout',
    fix: [`Pick a free port: add SOLDECK_DB_PORT=${port + 1} to .env (Compose and Soldeck both read it), then run this command again`],
  };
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
export async function checkComposeProject(docker: DockerState, composeDir: string): Promise<CheckResult | null> {
  if (!docker.docker || !docker.running) return null;
  const ids = await runCommand(docker.docker, ['compose', '--project-directory', composeDir, 'ps', '-a', '-q'], 15_000);
  const id = ids.ok ? ids.stdout.split(/\r?\n/).map(l => l.trim()).find(Boolean) : undefined;
  if (!id) return null;
  const labels = await runCommand(docker.docker, ['inspect', '--format',
    '{{ index .Config.Labels "com.docker.compose.project" }}|{{ index .Config.Labels "com.docker.compose.project.working_dir" }}', id], 15_000);
  const [project, workingDir] = labels.ok ? labels.stdout.split('|') : [];
  if (!workingDir?.trim() || samePath(workingDir.trim(), composeDir)) return null;
  return {
    title: 'Compose project', status: 'fail', need: 'now',
    detail: `the Compose project "${project}" belongs to another checkout (${workingDir.trim()}); starting it here would replace that checkout's database container`,
    fix: ['Add COMPOSE_PROJECT_NAME=<a name of its own> to .env in this checkout (with its own SOLDECK_DB_PORT and SOLDECK_WEB_PORT), then run this command again'],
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
          `Otherwise add SOLDECK_WEB_PORT=${port === DEFAULT_WEB_PORT ? 3001 : port + 1} to .env (used by pnpm start), or run pnpm dev --port <free port>`,
        ],
      },
      running: null,
    };
  }
  return {
    result: {
      title, status: 'fail', need: 'now', detail: 'already in use by another program',
      fix: [`Add SOLDECK_WEB_PORT=${port === DEFAULT_WEB_PORT ? 3001 : port + 1} to .env (used by pnpm start), or run pnpm dev --port <free port>`],
    },
    running: null,
  };
}

/** Doctor: can we reach the database, and is its schema current? */
export async function checkDatabase(connectionString: string, rootDir: string): Promise<CheckResult> {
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
      return { title, status: 'warn', need: 'now', detail: `${where}, schema version ${version}; this checkout expects ${DATABASE_SCHEMA_VERSION}`, fix: ['Restart the worker or web app (pnpm start); they apply migrations at startup'] };
    }
    return { title, status: 'fail', need: 'now', detail: `${where}, schema version ${version} is newer than this checkout (${DATABASE_SCHEMA_VERSION})`, fix: ['git pull and pnpm install to update this checkout, or restore the backup you took before upgrading (docs/upgrading.md)'] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      title, status: 'fail', need: 'now', detail: `cannot connect to ${where} (${firstLine(message)})`,
      fix: usesComposeDatabase({ DATABASE_URL: connectionString })
        ? ['pnpm setup:local   (or: docker compose up -d --wait)']
        : ['Check DATABASE_URL in .env and that the database server is running'],
    };
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** What `pnpm doctor` reads about this install's id (round 14). */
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
      title: 'Install id', status: 'warn', need: 'now',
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
      title: 'Copied environments', status: 'warn', need: 'now',
      detail: `${state.conflicts.length} environment(s) came from a copy of another install's database (install ${others}): ${names}${more}. Soldeck will not change or delete their resources from here.`,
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
export async function checkProjectAccess(signIn: GoogleSignInState, projectId: string): Promise<CheckResult> {
  if (signIn.source === 'none' || signIn.error) return projectAccessResult(projectId, signIn, null);
  const [{ GcpAccountAccessAdapter }, { projectAccessSummary }] = await Promise.all([
    import('../../apps/worker/src/gcp-account-access'), import('../../apps/worker/src/gcp-verification'),
  ]);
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
