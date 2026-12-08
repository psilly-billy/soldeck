/**
 * The access key: what makes a request to Soldeck's local port a request from this user.
 *
 * Soldeck listens on 127.0.0.1 and has no password of its own, so without this any user or program
 * on the same computer that can reach the port would act as the signed-in Google account. The key
 * is a secret only this operating-system user can read. A browser holds it in a cookie, and every
 * request must carry it (see apps/web/src/local-access.ts and docs/adr/0008).
 *
 * - One key per operating-system user, in that user's private settings folder (`accessDirectory`),
 *   shared by every Soldeck this user runs on this computer. Never in the database, in `.env` or in
 *   the repository.
 * - A browser gets the cookie by opening a one-time link. A link carries a ticket; only the
 *   ticket's SHA-256 is stored, in `<folder>/links/`, with the time it stops working.
 *
 * Node only (it reads and writes files): import it by path. It is not part of the package index,
 * so nothing that runs in a browser can pull it in.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync, closeSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';

export const ACCESS_COOKIE_NAME = 'soldeck_access';
/** 400 days: the longest a browser keeps a cookie. */
export const ACCESS_COOKIE_MAX_AGE_SECONDS = 400 * 24 * 60 * 60;
/** How long a one-time link works. */
export const ACCESS_LINK_TTL_MS = 10 * 60 * 1000;
/** The one address that needs no cookie: it is where a browser gets it. */
export const ACCESS_LINK_PATH = '/api/access';
export const ACCESS_KEY_FILE = 'access-key';
const LINKS_FOLDER = 'links';

/** 32 random bytes as base64url: 43 characters. */
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** The key cannot be read or created. Every request is refused until this is fixed. */
export class AccessKeyError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AccessKeyError';
  }
}

type Env = Record<string, string | undefined>;

/**
 * The folder that holds the key: `SOLDECK_ACCESS_DIR` when set, else the user's own settings
 * folder (Windows `%LOCALAPPDATA%\Soldeck`, macOS `~/Library/Application Support/Soldeck`, others
 * `$XDG_CONFIG_HOME/soldeck` or `~/.config/soldeck`).
 */
export function accessDirectory(env: Env = process.env, platform: NodeJS.Platform = process.platform, home: string = homedir()): string {
  const configured = env.SOLDECK_ACCESS_DIR?.trim();
  if (configured) return configured;
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA?.trim() || win32.join(home, 'AppData', 'Local');
    return win32.join(local, 'Soldeck');
  }
  if (platform === 'darwin') return posix.join(home, 'Library', 'Application Support', 'Soldeck');
  const config = env.XDG_CONFIG_HOME?.trim() || posix.join(home, '.config');
  return posix.join(config, 'soldeck');
}

const join = (...parts: string[]) => (process.platform === 'win32' ? win32 : posix).join(...parts);
const isPosix = () => process.platform !== 'win32';

function newSecret(): string {
  return randomBytes(32).toString('base64url');
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

/** Blocks this thread for a few milliseconds (only while another process is writing the key). */
function pause(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Makes a folder only this user can use. Mode bits mean nothing on Windows, where the user
 * profile's own protection applies. Elsewhere a folder that other users can open or write to is
 * refused: someone who can write to `links/` could make a link of their own.
 */
function ensurePrivateFolder(folder: string): void {
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (!isPosix()) return;
    if ((statSync(folder).mode & 0o077) !== 0) chmodSync(folder, 0o700);
    if ((statSync(folder).mode & 0o077) !== 0) throw new Error('The folder is open to other users.');
  } catch (error) {
    throw new AccessKeyError(`Soldeck could not prepare its private settings folder (${folder}).`, { cause: error });
  }
}

/** Writes `content` to a new file only this user can read. Throws when the file exists. */
function writeNewPrivateFile(file: string, content: string): void {
  const handle = openSync(file, 'wx', 0o600);
  try {
    writeSync(handle, content);
  } finally {
    closeSync(handle);
  }
}

function readKeyFile(file: string): string | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf8').trim();
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
  return SECRET_PATTERN.test(text) ? text : '';
}

/** Puts a complete key file in place only when none exists. True when this call created it. */
function createKeyFile(folder: string, file: string): boolean {
  const temporary = join(folder, `.${ACCESS_KEY_FILE}.${process.pid}.${randomBytes(6).toString('hex')}`);
  writeNewPrivateFile(temporary, `${newSecret()}\n`);
  try {
    // A hard link is created only when the name is free, and the file already holds the whole key,
    // so another process never reads a half-written one.
    linkSync(temporary, file);
    return true;
  } catch (error) {
    if (errorCode(error) === 'EEXIST') return false;
    // A file system without hard links: create the file itself; readers wait for its content.
    try {
      writeNewPrivateFile(file, `${newSecret()}\n`);
      return true;
    } catch (fallback) {
      if (errorCode(fallback) === 'EEXIST') return false;
      throw fallback;
    }
  } finally {
    try { unlinkSync(temporary); } catch { /* already gone */ }
  }
}

let cached: { file: string; stamp: string; key: string } | null = null;
/**
 * The last failure, kept for a few seconds. Reading the key can wait up to a second for another
 * process to finish writing it; without this a key file that holds no key would make every request
 * wait that long, on the server's only thread.
 */
let failed: { file: string; stamp: string | null; until: number; error: AccessKeyError } | null = null;
/** How long a failure to read the key is remembered before the file is looked at again. */
export const ACCESS_KEY_FAILURE_MEMORY_MS = 5_000;

function stampOf(file: string): string | null {
  try {
    const stat = statSync(file);
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return null;
  }
}

/**
 * The key, created on first need by whichever process needs it first. Safe when two processes
 * start at once: the file is created only if it does not exist, and both then read the same one.
 * The value is remembered while the file is unchanged, so `pnpm access-link --reset` takes effect
 * in a running Soldeck on its next request.
 */
export function readOrCreateAccessKey(folder: string = accessDirectory()): string {
  const file = join(folder, ACCESS_KEY_FILE);
  const stamp = stampOf(file);
  if (cached && stamp && cached.file === file && cached.stamp === stamp) return cached.key;
  // A file that changed since the failure is read again at once (it may have been repaired).
  if (failed && failed.file === file && failed.stamp === stamp && Date.now() < failed.until) throw failed.error;
  failed = null;
  try {
    ensurePrivateFolder(folder);
    for (let attempt = 0; attempt < 100; attempt++) {
      const key = readKeyFile(file);
      if (key) {
        if (isPosix() && (statSync(file).mode & 0o077) !== 0) chmodSync(file, 0o600);
        const now = stampOf(file);
        cached = now ? { file, stamp: now, key } : null;
        return key;
      }
      // No file yet: create it. A file without a whole key: another process is writing it.
      if (key === null) createKeyFile(folder, file);
      else pause(10);
    }
    throw new Error('The key file does not hold a key.');
  } catch (error) {
    cached = null;
    const failure = error instanceof AccessKeyError ? error : new AccessKeyError(
      `Soldeck could not read or create its access key in ${folder}. Run pnpm access-link --reset in the Soldeck folder, or check that you can write to that folder.`,
      { cause: error },
    );
    failed = { file, stamp: stampOf(file), until: Date.now() + ACCESS_KEY_FAILURE_MEMORY_MS, error: failure };
    throw failure;
  }
}

/** Replaces the key and forgets every link not yet used. Every browser must be linked again. */
export function resetAccessKey(folder: string = accessDirectory()): void {
  try {
    ensurePrivateFolder(folder);
    const file = join(folder, ACCESS_KEY_FILE);
    const temporary = join(folder, `.${ACCESS_KEY_FILE}.${process.pid}.${randomBytes(6).toString('hex')}`);
    writeNewPrivateFile(temporary, `${newSecret()}\n`);
    try {
      renameSync(temporary, file);
    } catch (error) {
      try { unlinkSync(temporary); } catch { /* already gone */ }
      throw error;
    }
    cached = null;
    failed = null;
    for (const name of linkFiles(folder)) {
      try { unlinkSync(join(folder, LINKS_FOLDER, name)); } catch { /* already gone */ }
    }
  } catch (error) {
    if (error instanceof AccessKeyError) throw error;
    throw new AccessKeyError(`Soldeck could not replace its access key in ${folder}.`, { cause: error });
  }
}

/** Compares two secrets without the time taken saying where they differ, or how long either is. */
export function secretsEqual(a: string, b: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();
  return timingSafeEqual(digest(a), digest(b));
}

/** Every value sent under the access cookie's name in a `Cookie` header (a browser may send several). */
export function accessCookieValues(cookieHeader: string | null | undefined): string[] {
  if (!cookieHeader) return [];
  const values: string[] = [];
  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() !== ACCESS_COOKIE_NAME) continue;
    let value = part.slice(separator + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    values.push(value);
  }
  return values;
}

/** True when the `Cookie` header carries the key. */
export function cookieCarriesKey(cookieHeader: string | null | undefined, key: string): boolean {
  let found = false;
  // Every value is compared, so the time taken does not say which one matched.
  for (const value of accessCookieValues(cookieHeader)) if (secretsEqual(value, key)) found = true;
  return found;
}

/** The `Cookie` request header value a command-line client sends. */
export function accessCookieHeader(key: string): string {
  return `${ACCESS_COOKIE_NAME}=${key}`;
}

/**
 * The `Set-Cookie` value that links a browser. `HttpOnly`: page scripts cannot read it.
 * `SameSite=Strict`: the browser sends it only with requests that Soldeck's own pages make, never
 * with one another site started. No `Secure`: Soldeck is plain http on this computer.
 */
export function accessSetCookie(key: string): string {
  return `${ACCESS_COOKIE_NAME}=${key}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${ACCESS_COOKIE_MAX_AGE_SECONDS}`;
}

function ticketHash(ticket: string): string {
  return createHash('sha256').update(ticket, 'utf8').digest('hex');
}

function linkFiles(folder: string): string[] {
  try {
    return readdirSync(join(folder, LINKS_FOLDER)).filter(name => /^[0-9a-f]{64}$/.test(name));
  } catch {
    return [];
  }
}

function linkExpiry(file: string): number | null {
  try {
    const expiresAt = Number((JSON.parse(readFileSync(file, 'utf8')) as { expiresAt?: unknown }).expiresAt);
    return Number.isFinite(expiresAt) ? expiresAt : 0;
  } catch (error) {
    return errorCode(error) === 'ENOENT' ? null : 0;
  }
}

export interface AccessLinkTicket {
  /** Goes into the link, once. Never stored. */
  ticket: string;
  /** SHA-256 of the ticket: the name of its file. Safe to keep. */
  hash: string;
  expiresAt: number;
}

/** Makes a ticket for a one-time link. Also removes tickets that have run out. */
export function createAccessLinkTicket(folder: string = accessDirectory(), now: number = Date.now()): AccessLinkTicket {
  // The key exists before the first link does, and the folder is private.
  readOrCreateAccessKey(folder);
  const links = join(folder, LINKS_FOLDER);
  try {
    ensurePrivateFolder(links);
    for (const name of linkFiles(folder)) {
      const expiresAt = linkExpiry(join(links, name));
      if (expiresAt !== null && expiresAt <= now) {
        try { unlinkSync(join(links, name)); } catch { /* already gone */ }
      }
    }
    const ticket = newSecret();
    const hash = ticketHash(ticket);
    const expiresAt = now + ACCESS_LINK_TTL_MS;
    // Written under another name first: a ticket file is never seen half-written (another process
    // tidying up would take an unreadable one for a run-out one and delete it).
    const temporary = join(links, `.new.${process.pid}.${randomBytes(6).toString('hex')}`);
    writeNewPrivateFile(temporary, JSON.stringify({ expiresAt }));
    try {
      renameSync(temporary, join(links, hash));
    } catch (error) {
      try { unlinkSync(temporary); } catch { /* already gone */ }
      throw error;
    }
    return { ticket, hash, expiresAt };
  } catch (error) {
    if (error instanceof AccessKeyError) throw error;
    throw new AccessKeyError(`Soldeck could not make a link in ${folder}.`, { cause: error });
  }
}

/**
 * Uses a ticket. True exactly once per ticket, and only before it runs out: the file is deleted
 * first, and only the request whose delete succeeded goes on, so two requests at the same moment
 * cannot both use it.
 */
export function useAccessLinkTicket(ticket: string, folder: string = accessDirectory(), now: number = Date.now()): boolean {
  if (!SECRET_PATTERN.test(ticket)) return false;
  const file = join(folder, LINKS_FOLDER, ticketHash(ticket));
  const expiresAt = linkExpiry(file);
  if (expiresAt === null) return false;
  try {
    unlinkSync(file);
  } catch {
    return false;
  }
  return expiresAt > now;
}

/** True while the ticket with this hash is neither used nor run out. */
export function accessLinkOutstanding(hash: string, folder: string = accessDirectory(), now: number = Date.now()): boolean {
  if (!/^[0-9a-f]{64}$/.test(hash)) return false;
  const expiresAt = linkExpiry(join(folder, LINKS_FOLDER, hash));
  return expiresAt !== null && expiresAt > now;
}

/** The address a browser opens once. `origin` is how the browser reaches Soldeck, for example `http://127.0.0.1:3000`. */
export function accessLinkUrl(origin: string, ticket: string): string {
  return `${origin.replace(/\/+$/, '')}${ACCESS_LINK_PATH}?link=${ticket}`;
}

/* ---------------------------------------------------------------------------------------------
 * Proof: how a command-line tool learns that the program on a port holds this user's key
 * --------------------------------------------------------------------------------------------- */

/** The query parameter of `GET /api/access?proof=<challenge>`. */
export const ACCESS_PROOF_PARAM = 'proof';

/** A fresh challenge for one proof: 32 random bytes, in the form `isAccessProofChallenge` accepts. */
export function newAccessProofChallenge(): string {
  return newSecret();
}

export function isAccessProofChallenge(value: string): boolean {
  return SECRET_PATTERN.test(value);
}

/**
 * What a Soldeck that holds `key` and listens on `port` answers to `challenge`.
 *
 * `pnpm start` and `pnpm doctor` ask "is that my Soldeck on the web port?" before they send the
 * key there: any program may listen on a port, and whatever is sent the key can use Soldeck as
 * this user. The answer is an HMAC under the key, so it can be made only by a program that can
 * read the key, and it does not disclose the key. The port the server listens on is part of what
 * is signed: a program on the port that passes the question on to a real Soldeck elsewhere gets an
 * answer for that other port, which the tool does not accept. The first line keeps these values
 * apart from anything else the key is ever used for.
 */
export function accessProof(key: string, challenge: string, port: number): string {
  return createHmac('sha256', key).update(`soldeck-access-proof-v1\n${challenge}\n${port}`, 'utf8').digest('hex');
}

/** True when `answer` is the proof for this key, challenge and port. */
export function accessProofMatches(answer: unknown, key: string, challenge: string, port: number): boolean {
  return typeof answer === 'string' && /^[0-9a-f]{64}$/.test(answer) && secretsEqual(answer, accessProof(key, challenge, port));
}

/** Tests: forget the remembered key and the remembered failure. */
export function forgetCachedAccessKey(): void {
  cached = null;
  failed = null;
}
