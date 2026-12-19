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
 * - A command-line tool of this user never sends the key: it signs its request with it
 *   (`signAccessRequest`), after the server proved that it holds the same key (`accessProof`).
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

/**
 * The name the access cookie had before each port got its own (`accessCookieName`). A browser that
 * holds it is still let in by every Soldeck that holds the same key; nothing sets it any more.
 */
export const ACCESS_COOKIE_NAME = 'soldeck_access';
/** A name the access cookie may have: the old one, or the old one and a port. */
const ACCESS_COOKIE_NAME_PATTERN = /^soldeck_access(?:_[1-9][0-9]{0,4})?$/;

/**
 * The access cookie's name for the Soldeck a browser reaches on `port`. Browsers keep cookies per
 * host name and ignore the port, so with one name for every port two Soldecks on one computer that
 * hold different keys (a folder with its own `SOLDECK_ACCESS_DIR`) would overwrite each other's
 * cookie, and linking one would unlink the other. With a name per port each keeps its own. Every
 * Soldeck accepts the key under any of these names (`accessCookieValues`), so Soldecks that share
 * the key (the usual case: one key per user account) still need only one link between them.
 */
export function accessCookieName(port: string): string {
  if (!/^[1-9][0-9]{0,4}$/.test(port)) throw new Error(`Not a port: ${port}`);
  return `${ACCESS_COOKIE_NAME}_${port}`;
}
/** 400 days: the longest a browser keeps a cookie. */
export const ACCESS_COOKIE_MAX_AGE_SECONDS = 400 * 24 * 60 * 60;
/** How long a one-time link works. */
export const ACCESS_LINK_TTL_MS = 10 * 60 * 1000;
/** The one address that needs no cookie: it is where a browser gets it. */
export const ACCESS_LINK_PATH = '/api/access';
export const ACCESS_KEY_FILE = 'access-key';
/** The agent keys (agent-keys.ts), next to the access key. A reset of the access key deletes it. */
export const AGENT_KEYS_FILE = 'agents.json';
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
 * profile's own protection applies by default and `pnpm start` / `pnpm setup:local` tighten
 * Windows access lists for custom `SOLDECK_ACCESS_DIR` and `.local/` (`scripts/soldeck/folder-privacy.ts`,
 * checked by `pnpm doctor`). Elsewhere a folder that other users can open or write to is
 * refused: someone who can write to `links/` could make a link of their own.
 */
export function ensurePrivateFolder(folder: string): void {
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (!isPosix()) return;
    if ((statSync(folder).mode & 0o077) !== 0) chmodSync(folder, 0o700);
    if ((statSync(folder).mode & 0o077) !== 0) throw new Error('The folder is open to other users.');
  } catch (error) {
    throw new AccessKeyError(`Soldeck could not prepare its private settings folder (${folder}).`, { cause: error });
  }
}

/** Whether only this user can read and write `file` (always true on Windows, where mode bits mean nothing). */
export function isPrivateFile(file: string): boolean {
  return !isPosix() || (statSync(file).mode & 0o077) === 0;
}

/** Writes `content` to a new file only this user can read. Throws when the file exists. */
export function writeNewPrivateFile(file: string, content: string): void {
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

let cached: { file: string; stamp: string; key: string; readAt: number } | null = null;
/**
 * The last failure, kept for a few seconds. Reading the key can wait up to a second for another
 * process to finish writing it; without this a key file that holds no key would make every request
 * wait that long, on the server's only thread.
 */
let failed: { file: string; stamp: string | null; until: number; error: AccessKeyError } | null = null;
/** How long a failure to read the key is remembered before the file is looked at again. */
export const ACCESS_KEY_FAILURE_MEMORY_MS = 5_000;
/**
 * How long a remembered key is used before the file is read again, even when the file looks
 * unchanged. A file system that reports no file number and coarse times (FAT, some network shares)
 * can show the same stamp for a replaced file; there the old key is used for at most this long.
 */
export const ACCESS_KEY_RECHECK_MS = 2_000;

/** What tells one version of the file from the next: which file it is, its length, and when it was written and changed. */
function stampOf(file: string): string | null {
  try {
    const stat = statSync(file);
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch {
    return null;
  }
}

/**
 * The key, created on first need by whichever process needs it first. Safe when two processes
 * start at once: the file is created only if it does not exist, and both then read the same one.
 * The value is remembered while the file is unchanged, so `pnpm access-link --reset` takes effect
 * in a running Soldeck on its next request.
 *
 * A key is remembered only under the stamp the file had both before and after it was read. A file
 * replaced during the read is read again, so a key is never remembered under the stamp of the
 * file that replaced it.
 */
export function readOrCreateAccessKey(folder: string = accessDirectory()): string {
  const file = join(folder, ACCESS_KEY_FILE);
  const stamp = stampOf(file);
  if (cached && stamp && cached.file === file && cached.stamp === stamp && Date.now() - cached.readAt < ACCESS_KEY_RECHECK_MS) {
    return cached.key;
  }
  // A file that changed since the failure is read again at once (it may have been repaired).
  if (failed && failed.file === file && failed.stamp === stamp && Date.now() < failed.until) throw failed.error;
  failed = null;
  try {
    ensurePrivateFolder(folder);
    for (let attempt = 0; attempt < 100; attempt++) {
      const before = stampOf(file);
      const key = readKeyFile(file);
      if (key) {
        if (!isPrivateFile(file)) {
          chmodSync(file, 0o600);
          // The change of mode is a change of the file: read it again under its new stamp.
          continue;
        }
        // Replaced while it was read: what was read may be the old file. Read again.
        if (before === null || stampOf(file) !== before) continue;
        cached = { file, stamp: before, key, readAt: Date.now() };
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

/**
 * Replaces the key and forgets every link not yet used. Every browser must be linked again, and
 * every agent key is deleted first (whoever might hold the old key might hold those too).
 */
export function resetAccessKey(folder: string = accessDirectory()): void {
  try {
    ensurePrivateFolder(folder);
    try {
      unlinkSync(join(folder, AGENT_KEYS_FILE));
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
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

/**
 * Every value sent under one of the access cookie's names in a `Cookie` header: the name of any port
 * and the old name (a browser sends the cookies of every port of the host, and may send several).
 */
export function accessCookieValues(cookieHeader: string | null | undefined): string[] {
  if (!cookieHeader) return [];
  const values: string[] = [];
  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    if (!ACCESS_COOKIE_NAME_PATTERN.test(part.slice(0, separator).trim())) continue;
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
 * The `Set-Cookie` value that links a browser to the Soldeck it reaches on `port` (the port in the
 * address the browser opened). `HttpOnly`: page scripts cannot read it. `SameSite=Strict`: the
 * browser sends it only with requests that Soldeck's own pages make, never with one another site
 * started. No `Secure`: Soldeck is plain http on this computer.
 */
export function accessSetCookie(key: string, port: string): string {
  return `${accessCookieName(port)}=${key}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${ACCESS_COOKIE_MAX_AGE_SECONDS}`;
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
export function redeemAccessLinkTicket(ticket: string, folder: string = accessDirectory(), now: number = Date.now()): boolean {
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

/** The query parameter of a one-time link that says where the browser goes once it is linked. */
export const ACCESS_NEXT_PARAM = 'next';

/* ---------------------------------------------------------------------------------------------
 * The development server's own addresses
 *
 * Soldeck's pages are served by the Next.js development server, which answers addresses of its own
 * next to them: files for the pages (`/_next/static/…`), the hot-reload socket (`/_next/hmr`) and
 * helpers for its error overlay (`/__nextjs_…`). Some helpers act on a plain `GET`: one opens the
 * Node debugger, one starts an editor program. Soldeck's rule that a page view changes nothing
 * holds only when a page view cannot reach them, so they are told apart here, by the address
 * alone, and the check in front of the server (apps/web/src/front-check.ts) lets only the scripts
 * of Soldeck's own pages use them.
 * --------------------------------------------------------------------------------------------- */

/**
 * - `asset`: a file a page loads. Reading it changes nothing.
 * - `tool`: a helper that starts something on this computer. Refused unless `SOLDECK_DEV_TOOLS` asks.
 * - `internal`: every other address of the development server, the ones a later version adds
 *   included. Only for the scripts of Soldeck's own pages.
 */
export type DevServerAddressKind = 'asset' | 'tool' | 'internal';

/** `/_next…` and `/__next…`, anywhere in the path: Next.js itself tells its addresses by these. */
const DEV_SERVER_MARK = /\/_{1,2}next/;
/** The helpers that start something on this computer: the Node debugger and an editor program. */
const DEV_SERVER_TOOLS = ['attach-nodejs-inspector', 'launch-editor'];

function isDevServerAsset(pathname: string): boolean {
  return pathname.startsWith('/_next/static/') || pathname === '/_next/image';
}

/** The path of `target` as a URL parser reads it (dot segments followed), or null when it cannot be read. */
function parsedPath(path: string): string | null {
  try {
    return new URL(`http://soldeck.invalid${path.startsWith('/') ? '' : '/'}${path}`).pathname;
  } catch {
    return null;
  }
}

/**
 * Every way a parser might read the path of `target`: as written, as a URL parser reads it, and
 * with its %-codes read (again and again, a few times), all in lower case and with `\` as `/`.
 */
function pathSpellings(target: string): string[] {
  const spellings = new Set<string>();
  const add = (text: string | null) => {
    if (text !== null) spellings.add(text.toLowerCase().replace(/\\/g, '/'));
  };
  let current = target.split(/[?#]/, 1)[0] ?? '';
  for (let round = 0; round < 4; round += 1) {
    add(current);
    add(parsedPath(current));
    const decoded = current.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
    if (decoded === current) break;
    current = decoded;
  }
  return [...spellings];
}

/**
 * What kind of address of the development server `target` (a path, with or without a query) is, or
 * null when it is none: a page or an API address of Soldeck.
 *
 * It errs on the side of "internal". An address counts as the development server's own when any
 * reading of its path carries the mark, so no spelling slips past (a page of Soldeck whose address
 * held `/_next` would be taken for one too; there is none). It counts as a file for a page only
 * when every reading of it starts as one: Next.js matches its helpers from the start of the path,
 * so an address that starts as a file under every reading cannot be a helper.
 */
export function devServerAddressKind(target: string): DevServerAddressKind | null {
  const spellings = pathSpellings(target);
  if (!spellings.some(spelling => DEV_SERVER_MARK.test(spelling))) return null;
  const written = target.split(/[?#]/, 1)[0] ?? '';
  if (isDevServerAsset(written) && spellings.every(isDevServerAsset)) return 'asset';
  if (spellings.some(spelling => DEV_SERVER_TOOLS.some(tool => spelling.includes(tool)))) return 'tool';
  return 'internal';
}

/** The setting that lets the development server's debugger and editor helpers run: for work on Soldeck's own code. */
export const DEV_TOOLS_SETTING = 'SOLDECK_DEV_TOOLS';

export function devToolsWanted(env: Env = process.env): boolean {
  return ['1', 'true', 'yes', 'on'].includes((env[DEV_TOOLS_SETTING] ?? '').trim().toLowerCase());
}

/**
 * A place inside Soldeck to send a browser to, or `/` when `value` is anything else: another site
 * (`//host`, `https://host`), a path with a backslash or a control character, the address that
 * links a browser itself (which would loop), or an address of the development server's own.
 */
export function safeLocalPath(value: string | null | undefined): string {
  if (typeof value !== 'string' || value.length > 2_000) return '/';
  if (!value.startsWith('/') || value.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(value)) return '/';
  try {
    const base = 'http://soldeck.invalid';
    const url = new URL(value, base);
    if (url.origin !== base || url.pathname.startsWith('//')) return '/';
    if (url.pathname === ACCESS_LINK_PATH) return '/';
    if (devServerAddressKind(value) !== null || devServerAddressKind(url.pathname) !== null) return '/';
    return `${url.pathname}${url.search}`;
  } catch {
    return '/';
  }
}

/**
 * The address a browser opens once. `origin` is how the browser reaches Soldeck, for example
 * `http://127.0.0.1:3000`. `next` is where the browser goes afterwards (a path inside Soldeck);
 * left out, it is the start page.
 */
export function accessLinkUrl(origin: string, ticket: string, next?: string): string {
  const after = next === undefined ? '/' : safeLocalPath(next);
  return `${origin.replace(/\/+$/, '')}${ACCESS_LINK_PATH}?link=${ticket}${after === '/' ? '' : `&${ACCESS_NEXT_PARAM}=${encodeURIComponent(after)}`}`;
}

/**
 * The ticket in what a user pasted: a whole one-time link, or the ticket alone. Empty when there
 * is none.
 */
export function ticketFromPastedLink(pasted: string): string {
  const text = pasted.trim();
  if (SECRET_PATTERN.test(text)) return text;
  const match = /[?&]link=([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/.exec(text);
  return match ? match[1]! : '';
}

/* ---------------------------------------------------------------------------------------------
 * Has a browser been linked with this key?
 * --------------------------------------------------------------------------------------------- */

const LINKED_FILE = 'browser-linked';
let linkedNoted: { folder: string; mark: string } | null = null;

/** What the file holds: not the key, and different for every key, so a replaced key starts over. */
function linkedMark(key: string): string {
  return createHmac('sha256', key).update('soldeck-browser-linked-v1', 'utf8').digest('hex');
}

/**
 * Remembers, in the key folder, that a browser showed this key. `pnpm start` reads it to decide
 * whether to open a browser by itself: it does so only while no browser has been linked with the
 * key in use. Written once per key and process; never throws.
 */
export function noteBrowserLinked(key: string, folder: string = accessDirectory()): void {
  const mark = linkedMark(key);
  if (linkedNoted && linkedNoted.folder === folder && linkedNoted.mark === mark) return;
  try {
    const file = join(folder, LINKED_FILE);
    let current = '';
    try { current = readFileSync(file, 'utf8').trim(); } catch { /* not there yet */ }
    if (current !== mark) {
      const temporary = join(folder, `.${LINKED_FILE}.${process.pid}.${randomBytes(6).toString('hex')}`);
      writeNewPrivateFile(temporary, `${mark}\n`);
      try {
        renameSync(temporary, file);
      } catch (error) {
        try { unlinkSync(temporary); } catch { /* already gone */ }
        throw error;
      }
    }
    linkedNoted = { folder, mark };
  } catch {
    // Not being able to remember this only means `pnpm start` opens a browser once more.
  }
}

/** True when a browser has shown the key now in use to a Soldeck of this user. False when that cannot be read. */
export function browserWasLinked(folder: string = accessDirectory()): boolean {
  try {
    const mark = linkedMark(readOrCreateAccessKey(folder));
    return readFileSync(join(folder, LINKED_FILE), 'utf8').trim() === mark;
  } catch {
    return false;
  }
}

/* ---------------------------------------------------------------------------------------------
 * Proof: how a command-line tool and the server show each other that they hold this user's key,
 * without either of them sending it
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

/** The two ends of one TCP connection, as the operating system reports them to the program at either end. */
export interface ConnectionEnds {
  serverAddress: string | undefined;
  serverPort: number | undefined;
  clientAddress: string | undefined;
  clientPort: number | undefined;
}

const CONNECTION_NAME_PATTERN = /^[0-9a-f.:]{2,45}\/[0-9]{1,5}<[0-9a-f.:]{2,45}\/[0-9]{1,5}$/;

/**
 * One connection as text, the same at both ends: the address and port the server accepted it on,
 * and the address and port the caller made it from. Null when either end is not known.
 *
 * On one computer no two connections have the same four values at the same time. A program that
 * receives a request and passes it on has to do so over a connection of its own, which has other
 * values, so what is signed for one connection is worth nothing on another.
 */
export function accessConnectionName(ends: ConnectionEnds): string | null {
  const end = (address: string | undefined, port: number | undefined): string | null => {
    if (typeof address !== 'string' || !Number.isInteger(port) || port! < 1 || port! > 65_535) return null;
    // An IPv4 connection accepted by an IPv6 socket reports `::ffff:127.0.0.1`.
    const plain = address.toLowerCase().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '');
    return /^[0-9a-f.:]{2,45}$/.test(plain) ? `${plain}/${port}` : null;
  };
  const server = end(ends.serverAddress, ends.serverPort);
  const client = end(ends.clientAddress, ends.clientPort);
  return server && client ? `${server}<${client}` : null;
}

/**
 * What a Soldeck that holds `key` answers to `challenge` on the connection `connection`
 * (`accessConnectionName`).
 *
 * `pnpm start` and `pnpm doctor` ask "is that my Soldeck on the web port?". The answer is an HMAC
 * under the key, so only a program that can read the key can make it, and it does not disclose the
 * key. The connection is part of what is signed: a program on the port that passes the question on
 * to a real Soldeck (on another port, on another loopback address, or one that starts a moment
 * later) gets an answer for its own connection to that Soldeck, which the tool does not accept.
 * The first line keeps these values apart from anything else the key is ever used for.
 */
export function accessProof(key: string, challenge: string, connection: string): string {
  return createHmac('sha256', key).update(`soldeck-access-proof-v2\n${challenge}\n${connection}`, 'utf8').digest('hex');
}

/** True when `answer` is the proof for this key, challenge and connection. */
export function accessProofMatches(answer: unknown, key: string, challenge: string, connection: string): boolean {
  return typeof answer === 'string' && /^[0-9a-f]{64}$/.test(answer) && secretsEqual(answer, accessProof(key, challenge, connection));
}

/** The request header in which a command-line tool of this user signs a request instead of sending the key. */
export const ACCESS_SIGNATURE_HEADER = 'x-soldeck-signature';
/** How long a signature is good for. Both ends run on one computer, so on one clock. */
export const ACCESS_SIGNATURE_MAX_AGE_MS = 30_000;

export interface SignedAccessRequest {
  /** Only `GET`: a signature covers no request body. */
  method: string;
  /** The path and query as sent, for example `/api/health`. */
  target: string;
  /** The connection the request is sent on (`accessConnectionName`). */
  connection: string;
}

function requestSignature(key: string, request: SignedAccessRequest, time: number): string {
  return createHmac('sha256', key)
    .update(`soldeck-access-request-v1\n${request.method.toUpperCase()}\n${request.target}\n${time}\n${request.connection}`, 'utf8')
    .digest('hex');
}

/**
 * The value of `ACCESS_SIGNATURE_HEADER` for one request: proof that the sender holds the key,
 * good for this method and address, on this connection, for half a minute. It is what `pnpm start`
 * and `pnpm doctor` send instead of the key, so whatever listens on the port never receives the
 * key, and what it does receive is of no use anywhere else.
 */
export function signAccessRequest(key: string, request: SignedAccessRequest, now: number = Date.now()): string {
  return `v1 ${now} ${request.connection} ${requestSignature(key, request, now)}`;
}

/**
 * The connection a signed request names, when the signature is good for this key, method and
 * address and is not older than half a minute. Null otherwise. The caller that can see the
 * connection (the check in front of the server) compares the name with the connection the request
 * arrived on.
 */
export function signedAccessRequestConnection(
  header: string | null | undefined, key: string, request: { method: string; target: string }, now: number = Date.now(),
): string | null {
  if (!header || request.method.toUpperCase() !== 'GET') return null;
  const match = /^v1 ([0-9]{1,15}) (\S{1,120}) ([0-9a-f]{64})$/.exec(header);
  if (!match) return null;
  const time = Number(match[1]);
  const connection = match[2]!;
  if (!CONNECTION_NAME_PATTERN.test(connection)) return null;
  const good = secretsEqual(match[3]!, requestSignature(key, { ...request, connection }, time));
  if (!good || Math.abs(now - time) > ACCESS_SIGNATURE_MAX_AGE_MS) return null;
  return connection;
}

/** Tests: forget the remembered key and the remembered failure. */
export function forgetCachedAccessKey(): void {
  cached = null;
  failed = null;
  linkedNoted = null;
}
