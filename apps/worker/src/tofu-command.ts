/**
 * The one place the worker runs OpenTofu, for every change and for "This is mine".
 *
 * - `executeTofu` is the only function that starts the program. It builds the environment itself
 *   (`tofuCommandEnvironment`), so a caller can add variables but cannot hand over its own.
 * - `initTofuSession` decides which identity each command uses (`tofuCommandIdentity`).
 * - `mapTofuCommandError` turns a failed command into the message that is stored and shown.
 * - `createPrivateWorkFolder`, `writePrivateFile` and `copyPrivateFile` create the working folder
 *   and its files for this user only.
 */
import { execFile, spawnSync, type ChildProcess } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { TeardownNetworkDelayError } from '@soldeck/core';
import {
  resolveTofuBinary, tofuStartFailureMessage, type TofuBinary,
} from '../../../packages/core/src/tofu-binary';
import { explainProviderRefusal } from './gcp-denied';
import { describeCredentials, getUserAccessToken } from './gcp-user-credentials';
import { OpenTofuCommandError } from './structural-transient-retry';

export { resolveTofuBinary };

/** A user token that stays valid for a whole OpenTofu command (they are minted per command). */
export const TOFU_TOKEN_MIN_VALIDITY_MS = 45 * 60_000;

export const TOFU_MAX_BUFFER_BYTES = 32 * 1024 * 1024;

/** The longest message a failed command produces (it is stored and shown). */
export const TOFU_ERROR_MESSAGE_LIMIT = 1_000;

export interface TofuCommandOptions {
  cwd: string;
  /**
   * Only the variables Soldeck sets on purpose for this command. `executeTofu` adds what the
   * program needs to run; nothing else of the worker's environment reaches OpenTofu.
   */
  env: Readonly<Record<string, string>>;
  signal?: AbortSignal;
  timeout?: number;
}

export type TofuExecutor = (args: readonly string[], options: TofuCommandOptions) => Promise<string>;
export type TofuRunCommand = (args: readonly string[], signal?: AbortSignal) => Promise<string>;

/**
 * The variables of the worker that OpenTofu and its provider may see: what a program needs to be
 * found and started, the temporary, home and profile folders, proxy and certificate settings, and
 * locale. Everything else stays behind: the database address, the GitHub secrets, `NODE_OPTIONS`,
 * and every Google, gcloud, Terraform and OpenTofu variable (`USER_PROJECT_OVERRIDE`,
 * `GOOGLE_*`, `CLOUDSDK_*`, `GCE_METADATA_HOST`, `TF_*`, `TOFU_*`).
 *
 * Not passed, on purpose:
 * - `GCE_METADATA_HOST`: OpenTofu never looks for credentials itself (see `tofuCommandIdentity`).
 * - `TF_CLI_CONFIG_FILE` and `TF_PLUGIN_CACHE_DIR`: a provider mirror or cache is set in the
 *   OpenTofu settings file in its standard place in the home folder, which OpenTofu still reads.
 */
const PASSED_VARIABLES: ReadonlySet<string> = new Set([
  // Finding and starting a program.
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
  'PROGRAMW6432', 'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432', 'ALLUSERSPROFILE', 'PUBLIC',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'COMPUTERNAME', 'USERNAME', 'USERDOMAIN', 'USER', 'LOGNAME',
  // Temporary, home and profile folders.
  'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
  // Proxy and certificates (both spellings exist where names are case sensitive).
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR',
  // Locale.
  'LANG', 'LANGUAGE', 'LC_ALL', 'TZ',
]);

function isPassedVariable(name: string, platform: NodeJS.Platform): boolean {
  // Windows does not tell `Path` from `PATH`; every other system does.
  const key = platform === 'win32' ? name.toUpperCase() : name;
  return PASSED_VARIABLES.has(key) || key.startsWith('LC_');
}

/**
 * The whole environment of one OpenTofu command, built from nothing: the passed variables of
 * `sourceEnv`, automation mode, and the variables Soldeck sets on purpose (`set`).
 */
export function tofuCommandEnvironment(
  set: Readonly<Record<string, string>> = {},
  sourceEnv: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(sourceEnv)) {
    if (value !== undefined && isPassedVariable(name, platform)) env[name] = value;
  }
  return { ...env, TF_IN_AUTOMATION: '1', ...set };
}

/** Mints a user access token with enough remaining lifetime for a full OpenTofu command. */
export function tofuUserAccessToken(): Promise<string> {
  return getUserAccessToken({ minValidityMs: TOFU_TOKEN_MIN_VALIDITY_MS });
}

/** The variables that name an identity to OpenTofu. Only `initTofuSession` sets them. */
const IDENTITY_VARIABLES = new Set([
  'GOOGLE_OAUTH_ACCESS_TOKEN', 'GOOGLE_BACKEND_CREDENTIALS', 'GOOGLE_CREDENTIALS', 'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_IMPERSONATE_SERVICE_ACCOUNT', 'GOOGLE_IMPERSONATE_SERVICE_ACCOUNT_DELEGATES', 'GOOGLE_BACKEND_IMPERSONATE_SERVICE_ACCOUNT',
  'GOOGLE_API_KEY', 'CLOUDSDK_AUTH_ACCESS_TOKEN', 'GCE_METADATA_HOST', 'USER_PROJECT_OVERRIDE', 'GOOGLE_BILLING_PROJECT',
]);

/**
 * Windows reads a variable under any spelling of its name, so the comparison ignores case. A caller
 * may pass input values (`TF_VAR_*`); every other `TF_*` setting belongs to Soldeck.
 */
function isCallerVariable(name: string): boolean {
  const upper = name.toUpperCase();
  return !IDENTITY_VARIABLES.has(upper) && (!upper.startsWith('TF_') || upper.startsWith('TF_VAR_'));
}

export interface TofuCommandIdentity {
  /** Added to the arguments of `init`. */
  initArgs: string[];
  /** Set on every command, `init` included. */
  env: Record<string, string>;
  /** True when `init` gets the access token too. */
  tokenAtInit: boolean;
}

/**
 * Which identity OpenTofu uses, so that the records bucket is always read and written as the
 * signed-in account and OpenTofu never looks for credentials on the machine by itself.
 *
 * Measured with OpenTofu 1.13.9 against a local server (tests/adoption-tofu-identity.test.ts runs
 * it again): the `gcs` backend takes its saved `access_token` setting first. Saved as an empty
 * value it ignores `GOOGLE_OAUTH_ACCESS_TOKEN` and falls back to `GOOGLE_BACKEND_CREDENTIALS`, and
 * with neither it searches the machine (the standard gcloud file, then a metadata server), which
 * can be another account. A token that comes from the environment is saved nowhere; a token given
 * as `-backend-config=access_token=<token>` is saved in the working folder and in every plan file.
 *
 * - Sign-in from a file (named by `GOOGLE_APPLICATION_CREDENTIALS`, or gcloud's own, also under
 *   `CLOUDSDK_CONFIG`): every command names that file in `GOOGLE_BACKEND_CREDENTIALS`, and `init`
 *   saves an empty `access_token`. The backend renews its own access from the file, so the records
 *   can still be written at the end of a long change. The provider acts with the access token,
 *   added after `init`.
 * - Sign-in without a file (a metadata server): every command, `init` included, gets the access
 *   token, and no `access_token` setting is saved. Backend and provider both use that token.
 *
 * The token is never an argument, so it is in no saved setting and in no plan file.
 */
export function tofuCommandIdentity(credentialsPath: string | null | undefined): TofuCommandIdentity {
  return credentialsPath
    ? { initArgs: ['-backend-config=access_token='], env: { GOOGLE_BACKEND_CREDENTIALS: credentialsPath }, tokenAtInit: false }
    : { initArgs: [], env: {}, tokenAtInit: true };
}

export interface TofuInitConfig {
  bucket: string;
  prefix: string;
  readonlyLockfile?: boolean;
}

/** The arguments of `tofu init`. */
export function tofuInitArgs(config: TofuInitConfig, identity: TofuCommandIdentity): string[] {
  return [
    'init',
    '-input=false',
    '-no-color',
    '-backend-config=bucket=' + config.bucket,
    '-backend-config=prefix=' + config.prefix,
    ...identity.initArgs,
    ...(config.readonlyLockfile ? ['-lockfile=readonly'] : []),
  ];
}

/** Short step label for error lead-ins (for example `plan`, `apply`, or `state rm`). */
export function tofuCommandStep(args: readonly string[]): string {
  if (args[0] === 'state' && args[1] && !args[1].startsWith('-')) return `${args[0]} ${args[1]}`;
  return args[0] ?? 'command';
}

function networkCleanupDelays(detail: string): { messages: string[]; retryAfterSeconds: number } {
  const messages: string[] = [];
  let retryAfterSeconds = 20 * 60;
  if (/\bfailed to delete connection;\s*producer services(?:\s*\([^)]*\))?\s+are still using this connection\b/i.test(detail)) {
    messages.push('Cloud SQL can retain private service resources for four days after a Database is deleted.');
    retryAfterSeconds = 60 * 60;
  }
  if (/\bsubnetwork(?: resource)?\s+['"][^'"]+['"]\s+is already being used by\s+['"][^'"]*\/addresses\/serverless-ipv4-cloudrun-[\w-]+['"]/i.test(detail)) {
    messages.push('Google advises waiting one to two hours for Cloud Run to release Direct VPC egress IP addresses after removing workloads from a subnet.');
    retryAfterSeconds = 20 * 60;
  }
  return { messages, retryAfterSeconds };
}

const REDACTED = '[redacted]';
const LOCAL_PATH = '[local path]';

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Removes what a message must never carry before it is stored, shown or logged: access tokens,
 * refresh tokens, identity tokens, private keys, signed-URL parameters, and absolute local paths
 * (the working folder, the temporary folder and the home folder include the name of the OS user).
 * `folders` are replaced whole first, because a folder name may contain spaces.
 */
export function redactSensitiveText(
  text: string,
  known: { token?: string; folders?: readonly string[]; /** For the worker's own log: tokens go, paths stay. */ keepPaths?: boolean } = {},
): string {
  let out = text;
  if (known.token) out = out.replaceAll(known.token, REDACTED);
  out = out
    .replace(/\bya29\.[\w.~+/=-]+/gi, REDACTED)
    .replace(/(?<![\w/.:-])1\/\/[\w-]{8,}/g, REDACTED)
    .replace(/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, REDACTED)
    .replace(/\bBearer\s+[\w.~+/=-]+/gi, `Bearer ${REDACTED}`)
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED)
    .replace(/(["']?\b(?:GOOGLE_OAUTH_ACCESS_TOKEN|access_token|refresh_token|id_token|client_secret|private_key|X-Goog-Signature|X-Goog-Credential|X-Goog-Security-Token)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&}]+)/gi, `$1${REDACTED}`)
    .replace(/([?&](?:Signature|GoogleAccessId)=)[^&\s"']+/g, `$1${REDACTED}`);
  if (known.keepPaths) return out;
  const folders = [...new Set([...(known.folders ?? []), tmpdir(), homedir()].filter(folder => folder.length > 3))]
    .sort((a, b) => b.length - a.length);
  for (const folder of folders) {
    for (const spelling of new Set([folder, folder.replaceAll('\\', '/'), folder.replaceAll('/', '\\'), folder.replaceAll('\\', '\\\\')])) {
      out = out.replace(new RegExp(`${escapeRegExp(spelling)}(?:[\\\\/][^\\s"'<>|:*?]*)?`, 'gi'), LOCAL_PATH);
    }
  }
  return out
    // C:\Users\Jane Doe\x (a folder name may contain spaces; the last part may not).
    .replace(/\b[A-Za-z]:\\+(?:[^\\/:*?"<>|\r\n]+\\+)*[^\\/:*?"<>|\s]*/g, LOCAL_PATH)
    // C:/Users/jane/x
    .replace(/\b[A-Za-z]:\/(?!\/)[^\s"'<>|*?]*/g, LOCAL_PATH)
    // \\server\share\x
    .replace(/\\\\[^\s\\/]+\\[^\s"'<>|*?]*/g, LOCAL_PATH)
    // /home/jane/x, ~/x and file:///x. A Google resource name (projects/x/...) and a URL do not start this way.
    .replace(/(^|[\s"'(=[,])(?:file:\/\/)?~?\/(?:[\w.@%+~-]+\/)+[\w.@%+~-]*/g, `$1${LOCAL_PATH}`);
}

export interface TofuFailureContext {
  /** The access token of the failed command, removed from its output wherever it appears. */
  token?: string;
  /** The working folder of the command. */
  cwd?: string;
  /** The program that was started (decides the sentence when it could not be started). */
  binary?: Pick<TofuBinary, 'configured'>;
  /** Set when Soldeck stopped the command itself. */
  stopped?: 'timeout' | 'abort' | null;
}

/** A system error code (ENOENT, EACCES, EINVAL...): the program was never started. An exit code is a number. */
const START_FAILURE_CODE = /^(E[A-Z0-9]+|UNKNOWN)$/;

type TofuProcessError = Error & { code?: string | number | null; stderr?: string; stdout?: string };

/**
 * Maps a failed OpenTofu command to the message that is stored and shown: Google's reason first
 * when the provider reported a refusal, then the step and OpenTofu's own text. The text carries no
 * token, no signed URL and no local path, and the message is never longer than
 * `TOFU_ERROR_MESSAGE_LIMIT`.
 */
export function mapTofuCommandError(args: readonly string[], error: TofuProcessError, context: TofuFailureContext = {}): Error {
  const step = tofuCommandStep(args);
  // The program never ran (ENOENT, EACCES, EINVAL...). That says nothing about Google.
  if (typeof error.code === 'string' && START_FAILURE_CODE.test(error.code)) {
    return new Error(tofuStartFailureMessage(context.binary ?? { configured: false }, error.code));
  }
  if (context.stopped === 'timeout') return new Error(`OpenTofu ${step} timed out.`);
  if (context.stopped === 'abort') return new Error(`OpenTofu ${step} was stopped before it finished.`);
  const clean = (output = '') => {
    let detail = stripVTControlCharacters(output);
    const errorStart = detail.search(/^(?:\u2502[ \t]*)?Error:/m);
    if (errorStart !== -1) detail = detail.slice(errorStart);
    return redactSensitiveText(detail, { token: context.token, folders: context.cwd ? [context.cwd] : [] })
      .replace(/^[\u2502\u2575\u2577][ \t]*/gmu, '')
      .replace(/\s+/g, ' ').trim();
  };
  const detail = clean(error.stderr) || clean(error.stdout);
  if (detail) {
    // Domain restricted sharing (iam.allowedPolicyMemberDomains) refuses the allUsers grant of a Public service.
    const publicAccessBlocked = /permitted customer|allowedPolicyMemberDomains/i.test(detail) && /allUsers|run\.invoker|cloudrunv2|cloud run/i.test(detail);
    // Google's own reason first, in plain language, when the provider reports a refusal.
    const refusal = publicAccessBlocked ? null : explainProviderRefusal(detail);
    const lead = publicAccessBlocked
      ? 'Google Cloud refused to make the service Public: an organization policy (domain restricted sharing) does not allow access for anyone on the internet. Choose Authenticated instead, or ask your organization administrator. '
      : refusal ? `${/^Google Cloud refused/.test(refusal) ? '' : 'Google Cloud refused this change: '}${refusal} ` : '';
    const failure = new OpenTofuCommandError(`${lead}OpenTofu ${step} failed: ${detail}`.slice(0, TOFU_ERROR_MESSAGE_LIMIT), detail);
    const delays = args[0] === 'destroy' ? networkCleanupDelays(detail) : { messages: [], retryAfterSeconds: 20 * 60 };
    if (delays.messages.length > 0) {
      return new TeardownNetworkDelayError([
        'Environment teardown is incomplete. Billable workloads may already have been deleted, but Google Cloud still reports networking resources in use.',
        ...delays.messages,
        'Verify that the workloads using the network have been removed. Retry teardown after Google Cloud releases the network resources.',
      ].join(' '), delays.retryAfterSeconds, { cause: failure });
    }
    return failure;
  }
  return new Error(`OpenTofu ${step} failed. Check what your Google account can do in this project, the APIs that are on, and the resource configuration.`);
}

/**
 * Stops a command and everything it started. On Windows, ending `tofu` alone leaves the provider
 * it started running, with the access token in its environment and the working folder locked.
 * Elsewhere `tofu` receives the usual signal and stops its provider itself.
 */
export function stopProcessTree(
  child: Pick<ChildProcess, 'pid' | 'kill'>,
  platform: NodeJS.Platform = process.platform,
  run: (file: string, args: string[]) => { status: number | null } =
    (file, args) => spawnSync(file, args, { stdio: 'ignore', windowsHide: true }),
): void {
  if (platform === 'win32' && child.pid !== undefined) {
    try {
      if (run('taskkill', ['/pid', String(child.pid), '/T', '/F']).status === 0) return;
    } catch {
      // Fall through to the plain stop.
    }
  }
  child.kill();
}

/**
 * Starts OpenTofu. This is the only place the worker does (tests/adoption-tofu-process.test.ts
 * checks the source for another), so every command gets the same environment, the same program
 * and the same error text.
 */
export function executeTofu(args: readonly string[], options: TofuCommandOptions): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(mapTofuCommandError(args, new Error('stopped'), { stopped: 'abort' }));
      return;
    }
    const binary = resolveTofuBinary();
    let stopped: TofuFailureContext['stopped'] = null;
    let timer: NodeJS.Timeout | undefined;
    const stop = (reason: 'timeout' | 'abort') => {
      if (stopped) return;
      stopped = reason;
      if (child) stopProcessTree(child);
    };
    const onAbort = () => stop('abort');
    let child: ChildProcess | undefined;
    try {
      child = execFile(binary.file, [...args], {
        cwd: options.cwd,
        env: tofuCommandEnvironment(options.env) as NodeJS.ProcessEnv,
        maxBuffer: TOFU_MAX_BUFFER_BYTES,
        windowsHide: true,
      }, (error, stdout, stderr) => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        if (!error) {
          resolve(String(stdout));
          return;
        }
        reject(mapTofuCommandError(args, Object.assign(error, { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }), {
          token: options.env.GOOGLE_OAUTH_ACCESS_TOKEN, cwd: options.cwd, binary, stopped,
        }));
      }) as ChildProcess | undefined;
    } catch (error) {
      // Node refused to start the program at all (it does that itself for some files and arguments).
      const code = (error as { code?: unknown }).code;
      reject(new Error(tofuStartFailureMessage(binary, typeof code === 'string' && START_FAILURE_CODE.test(code) ? code : 'UNKNOWN')));
      return;
    }
    if (options.timeout) timer = setTimeout(() => stop('timeout'), options.timeout);
    options.signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface TofuSessionOptions {
  cwd: string;
  bucket: string;
  prefix: string;
  readonlyLockfile?: boolean;
  extraEnv?: Readonly<Record<string, string>>;
  execute?: TofuExecutor;
  /** Called once per OpenTofu command that gets a token. Defaults to `tofuUserAccessToken`. */
  accessToken?: () => Promise<string>;
  /** Where the sign-in comes from. Defaults to `describeCredentials` with the real executor, and to "no file" with an injected one. */
  describeCredentials?: () => Promise<{ path: string | null } | null>;
  signal?: AbortSignal;
  timeout?: number;
}

/**
 * Runs `tofu init` and returns a command runner. Each command gets a fresh access token and the
 * identity `tofuCommandIdentity` decides.
 *
 * Quota project:
 * - The provider sends none. The modules set no `user_project_override` and no `billing_project`,
 *   and `tofuCommandEnvironment` passes none of `USER_PROJECT_OVERRIDE`, `GOOGLE_BILLING_PROJECT`
 *   and `GOOGLE_CLOUD_QUOTA_PROJECT` (tests/adoption-tofu-command.test.ts pins the names).
 * - The records bucket is different when the sign-in comes from a file that carries
 *   `quota_project_id` (gcloud writes it): the `gcs` backend then sends that project as
 *   `x-goog-user-project` with every request to the bucket, as every Google client does with that
 *   file. Measured with OpenTofu 1.13.9 (tests/adoption-tofu-identity.test.ts runs it again). With
 *   a sign-in that has no file, the backend uses the token and sends none.
 */
export async function initTofuSession(options: TofuSessionOptions): Promise<TofuRunCommand> {
  const runExec = options.execute ?? executeTofu;
  const credentials = options.describeCredentials
    ? await options.describeCredentials()
    : options.execute
      ? null
      : await describeCredentials();
  const identity = tofuCommandIdentity(credentials?.path);
  const mintToken = options.accessToken ?? tofuUserAccessToken;
  // The identity is decided here only: a caller's variable can neither replace it nor add one.
  const callerEnv = Object.fromEntries(Object.entries(options.extraEnv ?? {}).filter(([name]) => isCallerVariable(name)));
  const commandEnv = async (withToken: boolean) => ({
    ...callerEnv,
    ...identity.env,
    ...(withToken ? { GOOGLE_OAUTH_ACCESS_TOKEN: await mintToken() } : {}),
  });
  await runExec(tofuInitArgs(options, identity), {
    cwd: options.cwd,
    env: await commandEnv(identity.tokenAtInit),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
  });
  return async (args, commandSignal = options.signal) => runExec(args, {
    cwd: options.cwd,
    env: await commandEnv(true),
    ...(commandSignal ? { signal: commandSignal } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
  });
}

/** The file-system calls the private-folder helpers make (injectable so a test can read the modes asked for). */
export interface PrivateFileSystem {
  mkdir(path: string, options: { recursive: true; mode: number }): Promise<unknown>;
  mkdtemp(prefix: string): Promise<string>;
  chmod(path: string, mode: number): Promise<void>;
  writeFile(path: string, data: string | Uint8Array, options: { mode: number }): Promise<void>;
  copyFile(source: string, target: string): Promise<void>;
}

const nodeFileSystem: PrivateFileSystem = { mkdir, mkdtemp, chmod, writeFile, copyFile };

/** Only the OS user that runs Soldeck may enter a working folder or read a file in it. */
export const PRIVATE_FOLDER_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

/**
 * Creates a new working folder under `parent` for this user only. The folder holds the variables,
 * the saved plan and the provider's files of one command. (Windows keeps its own permissions: the
 * user's temporary folder is already private there.)
 */
export async function createPrivateWorkFolder(parent: string, prefix: string, fs: PrivateFileSystem = nodeFileSystem): Promise<string> {
  await fs.mkdir(parent, { recursive: true, mode: PRIVATE_FOLDER_MODE });
  const folder = await fs.mkdtemp(join(parent, prefix));
  await fs.chmod(folder, PRIVATE_FOLDER_MODE);
  return folder;
}

/** Writes a file of a working folder for this user only. */
export async function writePrivateFile(path: string, data: string | Uint8Array, fs: PrivateFileSystem = nodeFileSystem): Promise<void> {
  await fs.writeFile(path, data, { mode: PRIVATE_FILE_MODE });
  // An existing file keeps its old mode when it is written again.
  await fs.chmod(path, PRIVATE_FILE_MODE);
}

/** Copies a file into a working folder for this user only. */
export async function copyPrivateFile(source: string, target: string, fs: PrivateFileSystem = nodeFileSystem): Promise<void> {
  await fs.copyFile(source, target);
  await fs.chmod(target, PRIVATE_FILE_MODE);
}

/**
 * Removes a working folder. Never throws: a folder that cannot be removed yet (a provider still
 * shutting down on Windows) must not replace the result or the error of the command that used it.
 */
export async function removeWorkFolder(folder: string): Promise<void> {
  try {
    await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    console.warn('An OpenTofu working folder could not be removed. It is in the temporary folder and can be deleted by hand.');
  }
}
