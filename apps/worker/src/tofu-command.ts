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
import { execFile, type ChildProcess } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { TeardownNetworkDelayError } from '@soldeck/core';
import {
  resolveTofuBinary, tofuStartFailureCode, tofuStartFailureMessage, type TofuBinary,
} from '../../../packages/core/src/tofu-binary';
import { explainProviderRefusal } from '@soldeck/gcp/gcp-denied';
import { PROCESS_STOP_GRACE_MS, stopProcessTree, type StopProgramRunner } from '@soldeck/gcp/process-tree';
import { describeCredentials, getUserAccessToken } from '@soldeck/gcp/gcp-user-credentials';
import { OpenTofuCommandError } from './structural-transient-retry';
import {
  acquireStateLock, releaseStateLock, stateLockKey, StateLockHeldError, stateRecordsKey, takesStateLock, TofuLockArgumentError, withoutTofuLock,
  type TofuStateLockStore,
} from '@soldeck/gcp/tofu-state-lock';
import { noteLockHolder, removeLockHolder } from '@soldeck/gcp/tofu-lock-holder';
import { defaultProviderCacheDir, repairProviderCache, withProviderCache } from './tofu-provider-cache';

export { resolveTofuBinary };

/** A user token that stays valid for a whole OpenTofu command (they are minted per command). */
export const TOFU_TOKEN_MIN_VALIDITY_MS = 45 * 60_000;

export const TOFU_MAX_BUFFER_BYTES = 32 * 1024 * 1024;

/** The longest message a failed command produces (it is stored and shown). */
export const TOFU_ERROR_MESSAGE_LIMIT = 1_000;

/**
 * The time limit of a command whose caller sets none (the main runner): 90 minutes.
 *
 * Why this value: the provider acts with one access token per command, and Google issues those for
 * one hour at most (Soldeck asks for one with at least 45 minutes left). A command that is still
 * running when its token has expired can no longer reach Google, so a command that can still
 * succeed has always finished well within 90 minutes, also a slow `apply` that creates a Cloud SQL
 * instance or a private service connection. The limit only ends a command that hangs (a provider
 * that never returns, a lock that is never released), so that the job ends with a sentence instead
 * of staying "running" for ever.
 */
export const TOFU_COMMAND_TIMEOUT_MS = 90 * 60_000;

export interface TofuCommandOptions {
  cwd: string;
  /**
   * Only the variables Soldeck sets on purpose for this command. `executeTofu` adds what the
   * program needs to run; nothing else of the worker's environment reaches OpenTofu.
   */
  env: Readonly<Record<string, string>>;
  signal?: AbortSignal;
  /** Milliseconds. Default `TOFU_COMMAND_TIMEOUT_MS`: every command has a limit. */
  timeout?: number;
  /**
   * Called synchronously once the program was started, with its process number: the lock Soldeck
   * holds for the command records it on this computer (`tofu-lock-holder.ts`).
   */
  onSpawn?: (pid: number) => void;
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
 * - `TF_CLI_CONFIG_FILE`: a provider mirror is set in the OpenTofu settings file in its standard
 *   place in the home folder, which OpenTofu still reads.
 * - The worker's own `TF_PLUGIN_CACHE_DIR`: `init` gets Soldeck's provider cache instead
 *   (`tofu-provider-cache.ts`), whose use Soldeck serializes and repairs.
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
  // Locale: the variables POSIX and glibc define, by name. Another `LC_*` variable is not a locale.
  'LANG', 'LANGUAGE', 'TZ', 'LC_ALL', 'LC_CTYPE', 'LC_NUMERIC', 'LC_TIME', 'LC_COLLATE', 'LC_MONETARY', 'LC_MESSAGES',
  'LC_PAPER', 'LC_NAME', 'LC_ADDRESS', 'LC_TELEPHONE', 'LC_MEASUREMENT', 'LC_IDENTIFICATION',
]);

function isPassedVariable(name: string, platform: NodeJS.Platform): boolean {
  // Windows does not tell `Path` from `PATH`; every other system does.
  return PASSED_VARIABLES.has(platform === 'win32' ? name.toUpperCase() : name);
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

/** `tofuUserAccessToken` that gives up when `signal` is aborted. */
function tofuUserAccessTokenFor(signal?: AbortSignal): Promise<string> {
  return signal ? getUserAccessToken({ minValidityMs: TOFU_TOKEN_MIN_VALIDITY_MS, signal }) : tofuUserAccessToken();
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
    : { initArgs: [], env: { GOOGLE_BACKEND_CREDENTIALS: NO_SIGN_IN_FILE }, tokenAtInit: true };
}

/**
 * The backend's credentials when the sign-in has no file. The backend takes the access token first,
 * so this is never read while the token is used. A plan saved while the sign-in came from a file
 * carries an empty `access_token` setting, and applying it makes the backend skip the token; it
 * then reads this, cannot use it, and stops (`SIGN_IN_CHANGED_SINCE_PLAN`) instead of searching
 * the machine for credentials that may belong to another account.
 */
export const NO_SIGN_IN_FILE = '{"type":"soldeck_sign_in_without_file"}';

/** What a command says when the backend reached `NO_SIGN_IN_FILE`. */
export const SIGN_IN_CHANGED_SINCE_PLAN =
  'This plan was made while Soldeck signed in to Google Cloud with a sign-in file, and Soldeck now signs in without one. '
  + 'OpenTofu would otherwise have looked for another account on this computer, so nothing was read or changed. Make a new plan (preview the change again), then apply that.';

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

/** What a command step was doing, in the words the UI uses ("making the change", not "apply"). */
export function plainTofuStep(step: string): string {
  if (step === 'plan') return 'preparing the change preview';
  if (step === 'apply') return 'making the change';
  if (step === 'init') return 'getting ready for the change';
  if (step === 'destroy') return 'removing resources';
  if (step === 'import') return 'taking over the resource';
  if (step === 'show') return 'reading its records';
  if (step.startsWith('state')) return 'updating its records';
  return 'the change';
}

/** Short step label for error lead-ins (for example `plan`, `apply`, or `state rm`). */
export function tofuCommandStep(args: readonly string[]): string {
  if (args[0] === 'state' && args[1] && !args[1].startsWith('-')) return `${args[0]} ${args[1]}`;
  return args[0] ?? 'command';
}

function networkCleanupDelays(detail: string): { messages: string[]; retryAfterSeconds: number; serverlessAddress: boolean } {
  const messages: string[] = [];
  let retryAfterSeconds = 20 * 60;
  const privateServices = /\bfailed to delete connection;\s*producer services(?:\s*\([^)]*\))?\s+are still using this connection\b/i.test(detail);
  if (privateServices) {
    messages.push('Cloud SQL can retain private service resources for four days after a Database is deleted.');
    retryAfterSeconds = 60 * 60;
  }
  // Google's words, from a live teardown (tests/teardown-network-delay.test.ts): "The subnetwork resource
  // '…/subnetworks/…' is already being used by '…/addresses/serverless-ipv4-cloudrun-…', resourceInUseByAnotherResource".
  const subnet = /\bsubnetwork(?: resource)?\s+['"][^'"]+['"]\s+is already being used by\s+['"][^'"]*\/addresses\/serverless-ipv4-cloudrun-[\w-]+['"]/i.test(detail);
  if (subnet) {
    messages.push('Google advises waiting one to two hours for Cloud Run to release Direct VPC egress IP addresses after removing workloads from a subnet.');
    retryAfterSeconds = 20 * 60;
  }
  return { messages, retryAfterSeconds, serverlessAddress: subnet && !privateServices };
}

/**
 * A failed teardown step that only waits for Google Cloud to release network pieces (a Cloud Run
 * Direct VPC egress address still in the subnet, a private service connection Cloud SQL still uses),
 * said as such; null for any other failure. A teardown runs `tofu destroy`, or `tofu apply` of its
 * saved destroy plan (opentofu-destroy-runner.ts), so both use it.
 */
export function teardownNetworkDelay(failure: unknown): TeardownNetworkDelayError | null {
  if (!(failure instanceof OpenTofuCommandError)) return null;
  const delays = networkCleanupDelays(failure.detail);
  if (!delays.messages.length) return null;
  return new TeardownNetworkDelayError([
    'Environment teardown is incomplete. Billable workloads may already have been deleted, but Google Cloud still reports networking resources in use.',
    ...delays.messages,
    'Verify that the workloads using the network have been removed. Retry teardown after Google Cloud releases the network resources.',
  ].join(' '), delays.retryAfterSeconds, { cause: failure, serverlessAddress: delays.serverlessAddress });
}

const REDACTED = '[redacted]';
const LOCAL_PATH = '[local path]';
const EMAIL = '[email address]';
const CUT = '[cut]';
const LOCAL_USER = '[local user]';
const MARKERS = [REDACTED, LOCAL_PATH, EMAIL, CUT, LOCAL_USER];

/**
 * The longest text that is redacted, in characters (1 MiB). Every rule takes time in proportion to
 * the text (about 0.15 seconds per million characters here), but the output of a command may be up
 * to `TOFU_MAX_BUFFER_BYTES`, and the regular-expression engine stops with "Maximum call stack size
 * exceeded" on one unbroken run of several million letters. A longer text is cut (`cutForRedaction`)
 * and ends with `[cut]`. What is cut is never shown: a stored message keeps its first
 * `TOFU_ERROR_MESSAGE_LIMIT` characters.
 */
export const REDACTION_INPUT_LIMIT = 1024 * 1024;

/** How far back from the cut a line break or a space is looked for. */
const CUT_BACKTRACK = 64 * 1024;

/**
 * Cuts `text` to `REDACTION_INPUT_LIMIT` before it is redacted. The cut is moved back to the last line
 * break (or else the last space) of the last 64 KiB, so a token, key or address that the cut would
 * split is dropped whole instead of being kept in part, where its pattern would no longer recognise
 * it. (A private key is removed up to the end of the text when its end line is missing.)
 */
function cutForRedaction(text: string): string {
  if (text.length <= REDACTION_INPUT_LIMIT) return text;
  const floor = REDACTION_INPUT_LIMIT - CUT_BACKTRACK;
  let end = text.lastIndexOf('\n', REDACTION_INPUT_LIMIT);
  if (end < floor) {
    end = -1;
    for (let at = REDACTION_INPUT_LIMIT; at > floor; at--) {
      if (/\s/.test(text[at]!)) {
        end = at;
        break;
      }
    }
  }
  if (end < floor) {
    // One unbroken run: nothing in it is shown, so the whole last stretch goes.
    end = floor;
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  }
  return `${text.slice(0, end)} ${CUT}`;
}

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The names whose value is a secret, written `name=value`, `name: value` or `"name":"value"` (also
 * inside escaped JSON). The value may be quoted or bare.
 */
const SECRET_SETTING = new RegExp(
  String.raw`((?:\\?["'])?\b(?:GOOGLE_OAUTH_ACCESS_TOKEN|access_token|refresh_token|id_token|client_secret|X-Goog-Signature|X-Goog-Credential|X-Goog-Security-Token)(?:\\?["'])?\s*[:=]\s*)`
  + String.raw`(?:\\"[^"\\]*\\"|"[^"]*"|'[^']*'|[^\s,;&}]+)`,
  'gi');

/**
 * `password` and `private_key` are also ordinary words of a message ("password: must be at least 8
 * characters", "private_key: field is required"). Their value is removed when it is written as a
 * value: quoted, or after `=`. A bare word after a colon stays.
 */
const SECRET_WORD_SETTING = new RegExp(
  String.raw`((?:\\?["'])?\b(?:password|private_key)(?:\\?["'])?\s*(?:[:=]\s*(?=\\?["'])|=\s*))`
  + String.raw`(?:\\"[^"\\]*\\"|"[^"]*"|'[^']*'|[^\s,;&}]+)`,
  'gi');

/** A JSON Web Token: three parts of at least 8 characters each, joined by dots, the first starting `eyJ`. */
const JWT_PART_MIN = 8;

/**
 * Replaces every JSON Web Token in `run`, a stretch of letters, digits, `_`, `-` and `.`. Done
 * part by part instead of with one pattern: a pattern such as `eyJ[\w-]{8,}\.` is tried again from
 * every `eyJ` of a long run without a dot, which takes time that grows with the square of the text.
 * Here every part is looked at once.
 */
function redactTokensInRun(run: string): string {
  const parts = run.split('.');
  const out: string[] = [];
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!;
    // The token starts at the first `eyJ` that no letter or digit comes right before.
    let start = -1;
    for (let at = part.indexOf('eyJ'); at !== -1; at = part.indexOf('eyJ', at + 1)) {
      if (part.length - at - 3 < JWT_PART_MIN) break;
      if (at === 0 || !/[A-Za-z0-9]/.test(part[at - 1]!)) {
        start = at;
        break;
      }
    }
    if (start !== -1 && index + 2 < parts.length
        && parts[index + 1]!.length >= JWT_PART_MIN && parts[index + 2]!.length >= JWT_PART_MIN) {
      out.push(part.slice(0, start) + REDACTED);
      index += 2;
      continue;
    }
    out.push(part);
  }
  return out.join('.');
}

/** A person's address: the part before `@` (or `%40`, URL-encoded) and a domain, in any script. */
const EMAIL_ADDRESS = /(?<![\p{L}\p{N}_.%+-])[\p{L}\p{N}_.%+-]+(?:@|%40)[\p{L}\p{N}.-]+/giu;

/** The domain ends in a name of at least two letters (`example.com`, not `localhost` or `7.21.0`). */
const NAMED_DOMAIN = /\.\p{L}{2,}$/u;

/**
 * Judges one match of `EMAIL_ADDRESS`: the address of a person becomes `[email address]`.
 *
 * These stay: a service account (`...gserviceaccount.com`), which names a part of the project; a
 * Google group after `group:`, which names no person; the `git@host` of a Git address, whose user
 * `git` is the same for everybody; a name without a dotted domain (`google@7.21.0`, `jane@localhost`).
 * A URL-encoded address (`user%3Ajane%40example.com`) loses the address and keeps what comes before
 * the last `%3A` (`:`).
 */
function redactEmail(address: string, offset: number, text: string): string {
  const at = address.includes('@') ? address.indexOf('@') : address.toLowerCase().indexOf('%40');
  const separator = address[at] === '@' ? 1 : 3;
  let domain = address.slice(at + separator);
  // A sentence may end right after the address: its dots and dashes are not part of the domain.
  let end = domain.length;
  while (end > 0 && (domain[end - 1] === '.' || domain[end - 1] === '-')) end--;
  const rest = domain.slice(end);
  domain = domain.slice(0, end);
  let local = address.slice(0, at);
  if (!NAMED_DOMAIN.test(domain) || /(^|\.)gserviceaccount\.com$/i.test(domain)) return address;
  if (/group:$/i.test(text.slice(Math.max(0, offset - 6), offset))) return address;
  if (local === 'git') return address;
  // `user%3Ajane%40example.com`: the part up to the encoded colon is not the address.
  const encodedColon = local.toLowerCase().lastIndexOf('%3a');
  const lead = encodedColon === -1 ? '' : local.slice(0, encodedColon + 3);
  local = local.slice(lead.length);
  return local ? lead + EMAIL + rest : address;
}


/**
 * Removes what a message must never carry before it is stored, shown or logged: access tokens,
 * refresh tokens, identity tokens, private keys, signed-URL parameters, passwords in an address
 * (a proxy), and, unless `keepPaths` is set, the email addresses of people and absolute local paths
 * (the working folder, the temporary folder and the home folder include the name of the OS user).
 * `folders` are replaced whole first, because a folder name may contain spaces.
 *
 * A service account's address (`...gserviceaccount.com`) stays: it names a part of the project
 * that Google's message is about, not a person.
 */
export function redactSensitiveText(
  text: string,
  known: {
    token?: string; folders?: readonly string[];
    /** For the worker's own log, on the user's own machine: secrets go, paths and email addresses stay. */
    keepPaths?: boolean;
  } = {},
): string {
  // Every rule below takes time in proportion to the text, also on text written to make a pattern
  // slow (tests/tofu-command-hardening.test.ts measures each one on such text), and the text is
  // first cut to `REDACTION_INPUT_LIMIT`.
  let out = text;
  if (known.token) out = out.replaceAll(known.token, REDACTED);
  out = cutForRedaction(out)
    .replace(/(?<![A-Za-z0-9])ya29\.[\w.~+/=-]+/gi, REDACTED)
    .replace(/(?<![A-Za-z0-9/.-])1\/\/[\w-]{8,}/g, REDACTED)
    .replace(/[\w.-]{29,}/g, redactTokensInRun)
    .replace(/\bBearer\s+[\w.~+/=-]+/gi, `Bearer ${REDACTED}`)
    // The words around PRIVATE KEY are bounded (`RSA`, `ENCRYPTED`, `PGP ... BLOCK`): an unbounded
    // run would be tried again at every position of a long line of capitals.
    .replace(/-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z0-9 ]{0,40}-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z0-9 ]{0,40}-----|$)/g, REDACTED)
    .replace(SECRET_SETTING, `$1${REDACTED}`)
    .replace(SECRET_WORD_SETTING, `$1${REDACTED}`)
    .replace(/([?&](?:Signature|GoogleAccessId)=)[^&\s"']+/gi, `$1${REDACTED}`)
    // http://user:password@proxy:3128 (the proxy settings reach OpenTofu) and https://<token>@host:
    // the part before `@` goes, except the user `git` of a Git address, which is the same for everybody.
    // (A scheme is short; an unbounded one would be tried from every letter of a long word.)
    .replace(/\b([a-z][\w+.-]{0,30}:\/\/)(?!git@)[^\s/@"'<>]+@/gi, `$1${REDACTED}@`);
  if (known.keepPaths) return out;
  // A person's address (see `redactEmail` for what stays). One flat match, judged in code: a nested
  // pattern for the domain overflows on long hostile text.
  out = out.replace(EMAIL_ADDRESS, redactEmail)
    // OpenTofu's lock details name the computer's user as `Who: jane@LAPTOP-1`.
    .replace(/(\bWho:[ \t]*)\S+/g, `$1${LOCAL_USER}`);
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
    // C:/Program Files/x, the same with the other slash.
    .replace(/\b[A-Za-z]:\/(?!\/)(?:[^\\/:*?"<>|\r\n]+\/)*[^\\/:*?"<>|\s]*/g, LOCAL_PATH)
    // \\server\share\x
    .replace(/\\\\[^\s\\/]+\\[^\s"'<>|*?]*/g, LOCAL_PATH)
    // /home/jane/x, /Users/Jane Doe/x, ~/x, open:/x and file:///x. A Google resource name
    // (projects/x/...) and a URL (https://, gs://) do not start this way. Neither does the path of
    // a Google API request that Google quotes (`uri: "/v2/projects/..."`, `/sql/v1beta4/...`,
    // `/compute/v1/...`): its first part is a version, `projects`, or the name of the API.
    .replace(/(^|[\s"'(=[,:])(?:file:\/\/)?(?:~\/|\/(?!(?:v\d+(?:alpha\d*|beta\d*|p\d+beta\d*)?|projects|organizations|folders|sql|compute|storage|upload|apis|batch)\/))(?:[\w.@%+~-]+(?: [\w.@%+~-]+)*\/)+[\w.@%+~-]*/g, `$1${LOCAL_PATH}`);
}

/**
 * Cuts a message to `limit` characters without breaking what it ends with: a marker such as
 * `[redacted]` is kept whole or left out, and a character outside the Basic Multilingual Plane
 * (two UTF-16 code units) is never split, so the result is always well-formed text.
 */
export function limitMessage(text: string, limit = TOFU_ERROR_MESSAGE_LIMIT): string {
  if (text.length <= limit) return text;
  let end = limit;
  for (const marker of MARKERS) {
    const start = text.lastIndexOf('[', end - 1);
    if (start !== -1 && start + marker.length > end && text.startsWith(marker, start)) end = Math.min(end, start);
  }
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end);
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
  /** The time limit the command had (named in the sentence of a timeout). */
  timeoutMs?: number;
}

type TofuProcessError = Error & { code?: string | number | null; stderr?: string; stdout?: string };

/**
 * A command that did not give a result for a reason Soldeck knows: the program could not be
 * started, it ran too long, it was cancelled, the sign-in changed since its plan, or it failed
 * without a word. The message is written for the user. (A command whose output says why it failed
 * is an `OpenTofuCommandError`.)
 */
export class TofuCommandFailure extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TofuCommandFailure';
  }
}

function duration(ms: number) {
  if (ms >= 60_000 && ms % 60_000 === 0) return ms === 60_000 ? 'one minute' : `${ms / 60_000} minutes`;
  const seconds = Math.max(1, Math.round(ms / 1_000));
  return seconds === 1 ? 'one second' : `${seconds} seconds`;
}

/**
 * Maps a failed OpenTofu command to the message that is stored and shown: Google's reason first
 * when the provider reported a refusal, then the step and OpenTofu's own text. The text carries no
 * token, no signed URL, no person's email address and no local path, and the message is never
 * longer than `TOFU_ERROR_MESSAGE_LIMIT`.
 */
export function mapTofuCommandError(args: readonly string[], error: TofuProcessError, context: TofuFailureContext = {}): Error {
  const step = tofuCommandStep(args);
  // The program never ran (ENOENT, EACCES, EINVAL...). That says nothing about Google.
  const startFailure = tofuStartFailureCode(error);
  if (startFailure) return new TofuCommandFailure(tofuStartFailureMessage(context.binary ?? { configured: false }, startFailure));
  if (context.stopped === 'timeout') {
    return new TofuCommandFailure(`Soldeck stopped ${plainTofuStep(step)} after ${duration(context.timeoutMs ?? TOFU_COMMAND_TIMEOUT_MS)}: `
      + 'it took too long. The programs it started were stopped too. Check the resource in the Google Cloud console, then try again.');
  }
  if (context.stopped === 'abort') return new TofuCommandFailure(`OpenTofu ${step} was stopped before it finished.`);
  const output = `${error.stderr ?? ''}\n${error.stdout ?? ''}`;
  if (output.includes('soldeck_sign_in_without_file')) return new TofuCommandFailure(SIGN_IN_CHANGED_SINCE_PLAN);
  const clean = (text = '') => {
    let detail = stripVTControlCharacters(text);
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
    const failure = new OpenTofuCommandError(limitMessage(`${lead}OpenTofu ${step} failed: ${detail}`), detail);
    return (args[0] === 'destroy' && teardownNetworkDelay(failure)) || failure;
  }
  return new TofuCommandFailure(`OpenTofu ${step} failed. Check what your Google account can do in this project, the APIs that are on, and the resource configuration.`);
}

/** How long `tofu` gets to stop by itself (POSIX) before it is killed. */
export const TOFU_STOP_GRACE_MS = PROCESS_STOP_GRACE_MS;
export { stopProcessTree, type StopProgramRunner };

/**
 * Starts OpenTofu. This is the only place the worker does (tests/adoption-tofu-process.test.ts
 * checks the source for another), so every command gets the same environment, the same program,
 * the same time limit and the same error text.
 */
export function executeTofu(args: readonly string[], options: TofuCommandOptions): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(mapTofuCommandError(args, new Error('stopped'), { stopped: 'abort' }));
      return;
    }
    const binary = resolveTofuBinary();
    const timeoutMs = options.timeout ?? TOFU_COMMAND_TIMEOUT_MS;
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
        const settle = () => {
          // A refused kill (`kill EPERM`) is not a program that could not be started.
          const failure = (error as { syscall?: unknown }).syscall === 'kill' ? new Error(error.message) : error;
          reject(mapTofuCommandError(args, Object.assign(failure, { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }), {
            token: options.env.GOOGLE_OAUTH_ACCESS_TOKEN, cwd: options.cwd, binary, stopped, timeoutMs,
          }));
        };
        // Node also calls back on the child's 'error' event: a kill the system refused, or the output
        // limit. The program may still run then, and may still write the records: the command (and
        // the lock Soldeck holds for it) ends only when the process itself has exited.
        if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
          child.once('exit', settle);
          return;
        }
        settle();
      }) as ChildProcess | undefined;
    } catch (error) {
      // Node refused to start the program at all (it does that itself for some files and arguments).
      reject(new TofuCommandFailure(tofuStartFailureMessage(binary, tofuStartFailureCode(error, true)!)));
      return;
    }
    if (child?.pid !== undefined) options.onSpawn?.(child.pid);
    timer = setTimeout(() => stop('timeout'), timeoutMs);
    options.signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface TofuSessionOptions {
  cwd: string;
  bucket: string;
  prefix: string;
  /**
   * `-lockfile=readonly`: `init` installs only providers whose hashes the lock file in `cwd`
   * names, and never changes that file. The runner and "This is mine" always set it.
   */
  readonlyLockfile?: boolean;
  extraEnv?: Readonly<Record<string, string>>;
  /**
   * The provider cache `init` uses (`TF_PLUGIN_CACHE_DIR`), or `null` for none. Default: Soldeck's
   * own cache folder (`defaultProviderCacheDir`) with the real executor, none with an injected one.
   */
  providerCacheDir?: string | null;
  execute?: TofuExecutor;
  /** Called once per OpenTofu command that gets a token, with the signal of that command. Defaults to `tofuUserAccessToken`. */
  accessToken?: (signal?: AbortSignal) => Promise<string>;
  /** Where the sign-in comes from. Defaults to `describeCredentials` with the real executor, and to "no file" with an injected one. */
  describeCredentials?: (signal?: AbortSignal) => Promise<{ path: string | null } | null>;
  signal?: AbortSignal;
  /** Milliseconds per command. Default `TOFU_COMMAND_TIMEOUT_MS`. */
  timeout?: number;
  /**
   * Where Soldeck takes OpenTofu's state lock for each command that needs it (`tofu-state-lock.ts`):
   * the records bucket `bucket`, as the caller reads and writes it. Without it (or `null`)
   * OpenTofu takes its own lock, which a hard stop can leave behind.
   */
  stateLock?: TofuStateLockStore | null;
  /** This install: written into the lock, so a later worker of this install can prove a stopped worker's lock free. */
  installId?: string;
}

/**
 * Runs `tofu init` and returns a command runner. Each command gets a fresh access token and the
 * identity `tofuCommandIdentity` decides.
 *
 * Every command that takes OpenTofu's state lock runs under a lock Soldeck takes itself, and that
 * Soldeck removes once the command has ended, also after a stop (see `tofu-state-lock.ts`).
 *
 * A cancelled run asks Google for nothing more: the signal is checked before the sign-in is read
 * and before each token is minted, and both are given the signal.
 *
 * Quota project:
 * - The provider sends none. The modules set no `user_project_override` and no `billing_project`,
 *   and `tofuCommandEnvironment` passes none of `USER_PROJECT_OVERRIDE`, `GOOGLE_BILLING_PROJECT`
 *   and `GOOGLE_CLOUD_QUOTA_PROJECT` (tests/adoption-tofu-command.test.ts pins the names).
 * - The records bucket is different when the sign-in comes from a file that carries
 *   `quota_project_id` (gcloud writes it): the `gcs` backend then sends that project as
 *   `x-goog-user-project` with every request to the bucket, as every Google client does with that
 *   file. Measured with OpenTofu 1.13.9 (tests/adoption-tofu-identity.test.ts runs it again). With
 *   a sign-in that has no file, the backend uses the token and sends none. When Google refuses that
 *   project, `explainProviderRefusal` says so and names the setting.
 */
export async function initTofuSession(options: TofuSessionOptions): Promise<TofuRunCommand> {
  const runExec = options.execute ?? executeTofu;
  const stoppedBefore = (signal: AbortSignal | undefined, args: readonly string[]) => {
    if (signal?.aborted) throw mapTofuCommandError(args, new Error('stopped'), { stopped: 'abort' });
  };
  stoppedBefore(options.signal, ['init']);
  const credentials = options.describeCredentials
    ? await options.describeCredentials(options.signal)
    : options.execute
      ? null
      : await describeCredentials(options.signal);
  const identity = tofuCommandIdentity(credentials?.path);
  const mintToken = options.accessToken ?? tofuUserAccessTokenFor;
  // The identity is decided here only: a caller's variable can neither replace it nor add one.
  const callerEnv = Object.fromEntries(Object.entries(options.extraEnv ?? {}).filter(([name]) => isCallerVariable(name)));
  const commandEnv = async (withToken: boolean, args: readonly string[], signal: AbortSignal | undefined, own: Record<string, string>) => {
    stoppedBefore(signal, args);
    return {
      ...callerEnv,
      ...own,
      ...identity.env,
      ...(withToken ? { GOOGLE_OAUTH_ACCESS_TOKEN: await mintToken(signal) } : {}),
    };
  };
  const lockStore = options.stateLock ?? null;
  /** Runs one command; one that takes OpenTofu's state lock runs under Soldeck's lock instead. */
  const runCommand = async (args: readonly string[], withToken: boolean, signal: AbortSignal | undefined, own: Record<string, string> = {}) => {
    const env = await commandEnv(withToken, args, signal, own);
    const run = (commandArgs: readonly string[], onSpawn?: (pid: number) => void) => runExec(commandArgs, {
      cwd: options.cwd,
      env,
      ...(signal ? { signal } : {}),
      ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
      ...(onSpawn ? { onSpawn } : {}),
    });
    if (!lockStore) return run(args);
    let locking: boolean;
    try {
      locking = takesStateLock(args);
    } catch (error) {
      if (error instanceof TofuLockArgumentError) throw new TofuCommandFailure(error.message, { cause: error });
      throw error;
    }
    if (!locking) return run(args);
    // Without a records object OpenTofu first writes empty records under its own lock, whatever
    // `-lock` says (see `tofu-state-lock.ts`), and would stop on Soldeck's lock: it keeps its own then.
    const records = await lockStore.exists(stateRecordsKey(options.prefix));
    if (records.kind === 'ok' && !records.value) return run(args);
    const key = stateLockKey(options.prefix);
    let held;
    try {
      held = await acquireStateLock(lockStore, { bucket: options.bucket, key, args, signal,
        ...(options.installId ? { installId: options.installId } : {}) });
    } catch (error) {
      stoppedBefore(signal, args);
      if (error instanceof StateLockHeldError) throw new TofuCommandFailure(error.message, { cause: error });
      const detail = error instanceof Error && error.message ? ` ${redactSensitiveText(error.message, { token: env.GOOGLE_OAUTH_ACCESS_TOKEN })}` : '';
      throw new TofuCommandFailure(`Soldeck could not take OpenTofu's lock on the records (gs://${options.bucket}/${key}), so OpenTofu ${tofuCommandStep(args)} did not start.${detail}`,
        { cause: error });
    }
    // Recorded on this computer before and right after OpenTofu starts: a worker stopped hard leaves
    // the number of the OpenTofu process, which a later worker checks before it removes the lock.
    const holder = { key: held.key, generation: held.generation, workerPid: process.pid };
    // A record that says "OpenTofu not started yet" must never stay while OpenTofu runs: when this
    // write fails, the earlier record is removed (the lock is then never removed by itself), and when
    // that fails too, OpenTofu does not start.
    if (!noteLockHolder({ ...holder, stage: 'starting', tofuPids: [] }) && !removeLockHolder(held.key)) {
      await releaseStateLock(lockStore, options.bucket, held);
      throw new TofuCommandFailure(`Soldeck could not write its note of OpenTofu's lock on this computer (in the .local folder of Soldeck), `
        + `so OpenTofu ${tofuCommandStep(args)} did not start. Check that the disk is not full and that no other program holds files in that folder, then try again.`);
    }
    try {
      return await run(withoutTofuLock(args), pid => noteLockHolder({ ...holder, stage: 'running', tofuPids: [pid] }));
    } finally {
      // The promise of the command settles only once the OpenTofu process has ended, however it
      // ended (`executeTofu`), so nothing of this command can write the records any more.
      await releaseStateLock(lockStore, options.bucket, held);
    }
  };
  // `init` is not among the commands that run under Soldeck's lock (see `takesStateLock`).
  const initArgs = tofuInitArgs(options, identity);
  const cacheDir = options.providerCacheDir !== undefined ? options.providerCacheDir : options.execute ? null : defaultProviderCacheDir();
  if (!cacheDir) {
    await runCommand(initArgs, identity.tokenAtInit, options.signal);
  } else {
    // One `init` at a time uses the cache. A cached provider that no longer matches the lock file
    // (a download cut off, a file changed) makes `init` fail: it is removed and `init` runs once more.
    const init = () => runCommand(initArgs, identity.tokenAtInit, options.signal, { TF_PLUGIN_CACHE_DIR: cacheDir });
    await withProviderCache(cacheDir, async () => {
      try {
        await init();
      } catch (error) {
        if (options.signal?.aborted) throw error;
        const lockText = await readFile(join(options.cwd, '.terraform.lock.hcl'), 'utf8').catch(() => null);
        if (!lockText || !(await repairProviderCache(cacheDir, lockText)).length) throw error;
        await init();
      }
    }, { signal: options.signal }).catch(error => {
      if (error instanceof Error && error.name === 'AbortError' && options.signal?.aborted) {
        throw mapTofuCommandError(['init'], new Error('stopped'), { stopped: 'abort' });
      }
      throw error;
    });
  }
  return (args, commandSignal = options.signal) => runCommand(args, true, commandSignal);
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
  if (fs === nodeFileSystem) sweepOnce(parent, prefix);
  return folder;
}

/**
 * A working folder older than this is left over: the worker stopped without cleaning up (a crash,
 * a power cut, a forced stop), or a file in it stayed locked longer than `removeWorkFolder` waits.
 * No run uses a folder this long: every command ends within `TOFU_COMMAND_TIMEOUT_MS`, and a run has
 * a handful of commands. Another Soldeck worker on the same computer may share the temporary
 * folder; a day is far beyond any run of its too.
 */
export const LEFTOVER_WORK_FOLDER_AGE_MS = 24 * 60 * 60_000;

const swept = new Set<string>();

/** Starts `removeLeftoverWorkFolders` once per folder and prefix in this process, without waiting for it. */
function sweepOnce(parent: string, prefix: string) {
  const key = `${parent}|${prefix}`;
  if (swept.has(key)) return;
  swept.add(key);
  void removeLeftoverWorkFolders(parent, prefix);
}

/**
 * Removes the working folders under `parent` named `prefix...` that were last changed more than
 * `olderThanMs` ago. They hold the variables and saved plans of a past run. Never throws; returns the
 * names it removed.
 */
export async function removeLeftoverWorkFolders(
  parent: string, prefix: string, olderThanMs = LEFTOVER_WORK_FOLDER_AGE_MS, now = Date.now(),
): Promise<string[]> {
  const removed: string[] = [];
  try {
    for (const entry of await readdir(parent, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
      const folder = join(parent, entry.name);
      try {
        if (now - (await stat(folder)).mtimeMs <= olderThanMs) continue;
        await rm(folder, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 });
        removed.push(entry.name);
      } catch {
        // Still locked, or gone meanwhile: the next start tries again.
      }
    }
  } catch {
    // The parent cannot be read: nothing to sweep.
  }
  if (removed.length) console.warn(`Removed ${removed.length} OpenTofu working folder(s) left over from an earlier run.`);
  return removed;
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

/** Removes one file of a working folder; a file that is not there is not an error. */
export async function removePrivateFile(path: string): Promise<void> {
  await rm(path, { force: true });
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
