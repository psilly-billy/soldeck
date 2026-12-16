/**
 * Which operating-system user runs the program at the other end of a loopback connection.
 *
 * The access key keeps out every user of this computer who cannot read the key file. But the key
 * travels as a cookie, and a browser sends that cookie to every web server on 127.0.0.1, whatever
 * its port (docs/adr/0008-access-key-for-the-local-port.md). A server another user runs on another
 * port could so receive the key and present it to Soldeck. This lookup closes that: the check in
 * front of the web server (front-check.ts) asks it once per connection, and refuses a connection
 * that is proven to come from a program of another user, key or no key.
 *
 * The verdict is one of four:
 * - `same_user`: the program at the other end runs as the user who runs Soldeck.
 * - `other_user`: it is proven to run as another user. The request is refused.
 * - `refused`: the connection closed or reset before Soldeck could identify the other end, or a
 *   resource limit (such as `EMFILE`) blocked the lookup. The request is refused rather than
 *   falling back to the access key alone.
 * - `unavailable`: this system does not say, or the lookup is unsupported here. Soldeck then
 *   relies on the access key alone, as it did before; an unsupported platform never locks the owner
 *   out.
 *
 * How each system is asked:
 * - Linux: `/proc/net/tcp` and `/proc/net/tcp6` list every TCP connection of this network namespace,
 *   to every user, each with the user id that made the socket. Read as files: no program is started.
 * - macOS: when Soldeck runs as root, `lsof`, started without a shell, lists the connection and
 *   the user id of the program that holds it. Without root, macOS shows a user only their own
 *   programs and can never prove another user, so Soldeck skips `lsof` and returns `unavailable`.
 * - Windows and every other system: not asked (`unavailable`). Windows has no file to read, and its
 *   own tools (`netstat -ano`, then `tasklist /v` for the owner of the process) take about a third of
 *   a second per connection and, without administrator rights, show another user's process as
 *   "N/A": they cannot prove another user, so they would only make Soldeck slower.
 *
 * Node only. Every parser here is pure and exported for the tests; `lookUpLoopbackPeer` takes the
 * system calls as an argument for the same reason.
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { isIPv4, isIPv6 } from 'node:net';
import { endianness } from 'node:os';

export type PeerVerdict =
  | { status: 'same_user' }
  | { status: 'other_user'; detail: string }
  | { status: 'refused'; reason: string; statusCode: 403 | 503 }
  | {
      status: 'unavailable';
      reason: string;
      /** `failed`: the lookup should have worked here and did not (worth one line in the terminal). `quiet`: nothing to report. */
      kind: 'failed' | 'quiet';
    };

/** The four ends of a connection as the server's socket names them. */
export interface PeerSocket {
  remoteAddress?: string;
  remotePort?: number;
  localAddress?: string;
  localPort?: number;
  destroyed?: boolean;
}

export type PeerLookup = (socket: PeerSocket) => PeerVerdict | Promise<PeerVerdict>;

export interface PeerSystem {
  platform: NodeJS.Platform;
  /** The user id this process runs as. Undefined where the system has none (Windows). */
  ownUid: number | undefined;
  /** How this computer writes a number in memory, which is how Linux writes addresses in `/proc/net`. */
  byteOrder: 'LE' | 'BE';
  readFile: (path: string) => Promise<string>;
  /** Runs `lsof` with these arguments and gives what it printed. Rejects when it could not run; resolves '' when it found nothing. */
  runLsof: (args: readonly string[]) => Promise<string>;
}

const LSOF_TIMEOUT_MS = 3_000;

function unavailable(reason: string, kind: 'failed' | 'quiet' = 'quiet'): PeerVerdict {
  return { status: 'unavailable', reason, kind };
}

function refused(reason: string, statusCode: 403 | 503 = 403): PeerVerdict {
  return { status: 'refused', reason, statusCode };
}

const CONNECTION_CLOSED_REASON = 'The connection closed before Soldeck could check who opened it.';
/** Only missing/forbidden /proc tables fall back to the key; resource errors (EMFILE, ENFILE) refuse instead. */
const EXPECTED_PROC_UNAVAILABLE = new Set(['ENOENT', 'EACCES', 'EPERM']);

function runLsofCommand(args: readonly string[]): Promise<string> {
  const run = (file: string) => new Promise<string>((resolve, reject) => {
    execFile(file, [...args], { timeout: LSOF_TIMEOUT_MS, windowsHide: true, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }, (error, stdout) => {
      // lsof says "nothing found" with exit code 1 and no output.
      if (error && !(error.code === 1 && !error.killed && !stdout)) reject(error);
      else resolve(stdout);
    });
  });
  return run('/usr/sbin/lsof').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return run('lsof');
    throw error;
  });
}

/** The real system. */
export function thisSystem(): PeerSystem {
  return {
    platform: process.platform,
    ownUid: typeof process.geteuid === 'function' ? process.geteuid() : undefined,
    byteOrder: endianness(),
    readFile: path => readFile(path, 'utf8'),
    runLsof: runLsofCommand,
  };
}

// ---------------------------------------------------------------------------------------------
// Addresses

/**
 * The address as bytes, written as hex: 8 digits for IPv4, 32 for IPv6. An IPv4 address written as
 * IPv6 (`::ffff:127.0.0.1`) is the IPv4 address, so both spellings of one connection compare equal.
 * Brackets and a zone (`%lo0`) are dropped. Null when the text is not an address.
 */
export function addressKey(text: string | undefined): string | null {
  if (typeof text !== 'string') return null;
  let plain = text.trim().toLowerCase();
  if (plain.startsWith('[') && plain.endsWith(']')) plain = plain.slice(1, -1);
  const zone = plain.indexOf('%');
  if (zone >= 0) plain = plain.slice(0, zone);
  if (isIPv4(plain)) return hex(plain.split('.').map(Number));
  if (!isIPv6(plain)) return null;
  const bytes = ipv6Bytes(plain);
  return bytes ? hex(collapseMapped(bytes)) : null;
}

function hex(bytes: readonly number[]): string {
  return bytes.map(byte => byte.toString(16).padStart(2, '0')).join('');
}

/** The 16 bytes of an IPv6 address node:net already accepted, including one that ends in an IPv4 address. */
function ipv6Bytes(text: string): number[] | null {
  let groups = text;
  const tail: number[] = [];
  const lastColon = groups.lastIndexOf(':');
  const last = groups.slice(lastColon + 1);
  if (isIPv4(last)) {
    tail.push(...last.split('.').map(Number));
    groups = `${groups.slice(0, lastColon + 1)}0:0`;
  }
  const [head, rest] = groups.includes('::') ? groups.split('::') : [groups, undefined];
  const split = (part: string) => (part ? part.split(':') : []);
  const front = split(head ?? '');
  const back = rest === undefined ? [] : split(rest);
  const missing = 8 - front.length - back.length;
  if (missing < 0 || (rest === undefined && missing !== 0)) return null;
  const words = [...front, ...Array<string>(missing).fill('0'), ...back].map(word => parseInt(word, 16));
  if (words.length !== 8 || words.some(word => !Number.isInteger(word) || word < 0 || word > 0xffff)) return null;
  const bytes = words.flatMap(word => [word >> 8, word & 0xff]);
  if (tail.length) bytes.splice(12, 4, ...tail);
  return bytes;
}

/** `::ffff:a.b.c.d` is the IPv4 address a.b.c.d. */
function collapseMapped(bytes: readonly number[]): number[] {
  const mapped = bytes.length === 16 && bytes.slice(0, 10).every(byte => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
  return mapped ? bytes.slice(12) : [...bytes];
}

interface Endpoint { address: string; port: number }

function endpointOf(address: string | undefined, port: number | undefined): Endpoint | null {
  const key = addressKey(address);
  if (key === null || typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) return null;
  return { address: key, port };
}

const sameEndpoint = (one: Endpoint, other: Endpoint) => one.address === other.address && one.port === other.port;

/** The client's end and the server's end of the connection, or null when the socket does not say. */
function endsOf(socket: PeerSocket): { client: Endpoint; server: Endpoint } | null {
  const client = endpointOf(socket.remoteAddress, socket.remotePort);
  const server = endpointOf(socket.localAddress, socket.localPort);
  return client && server ? { client, server } : null;
}

/** One verdict from the user ids of every listed socket that is the client's end. */
function verdictFromOwners(owners: ReadonlySet<number>, ownUid: number, where: string): PeerVerdict {
  if (owners.size === 0) return unavailable(`${where} does not list the other end of this connection.`);
  if (owners.size > 1) return unavailable(`${where} lists the other end of this connection under more than one user.`);
  const [uid] = [...owners];
  if (uid === ownUid) return { status: 'same_user' };
  // uid 0 (root) can read the access key file anyway, and WSL2's localhost forwarding connects from
  // a root helper inside Linux on behalf of the Windows owner's browser: fall back to the key so
  // WSL2 owners are never locked out.
  if (uid === 0) return unavailable(`${where} reports user id 0 for this connection (such as WSL2 localhost forwarding); relying on the access key.`);
  return { status: 'other_user', detail: `user id ${uid}` };
}

// ---------------------------------------------------------------------------------------------
// Linux: /proc/net/tcp and /proc/net/tcp6

export interface ProcSocket { local: Endpoint; remote: Endpoint; state: number; uid: number }

/**
 * TCP states whose entry is a full socket, which carries the user id that made it. A connection
 * that has closed (TIME_WAIT, CLOSE) is listed with user id 0 whoever made it, and LISTEN and
 * SYN_RECV are not the client's end of an open connection.
 */
const FULL_SOCKET_STATES = new Set([0x01, 0x02, 0x04, 0x05, 0x08, 0x09, 0x0b]);

/**
 * An address as Linux writes it in `/proc/net/tcp` (8 hex digits) and `/proc/net/tcp6` (32): each
 * group of four bytes is one number in this computer's own byte order. Null when it is not one.
 */
export function procAddressKey(text: string, byteOrder: 'LE' | 'BE'): string | null {
  if (!/^[0-9a-f]+$/i.test(text) || (text.length !== 8 && text.length !== 32)) return null;
  const bytes: number[] = [];
  for (let word = 0; word < text.length; word += 8) {
    const four = [0, 2, 4, 6].map(at => parseInt(text.slice(word + at, word + at + 2), 16));
    bytes.push(...(byteOrder === 'LE' ? four.reverse() : four));
  }
  return hex(collapseMapped(bytes));
}

function procEndpoint(text: string | undefined, byteOrder: 'LE' | 'BE'): Endpoint | null {
  const [address, port] = (text ?? '').split(':');
  if (!address || !port || !/^[0-9a-f]{4}$/i.test(port)) return null;
  const key = procAddressKey(address, byteOrder);
  return key === null ? null : { address: key, port: parseInt(port, 16) };
}

/** The entries of `/proc/net/tcp` or `/proc/net/tcp6`. Lines it cannot read (the heading among them) are left out. */
export function parseProcNetTcp(text: string, byteOrder: 'LE' | 'BE'): ProcSocket[] {
  const entries: ProcSocket[] = [];
  for (const line of text.split('\n')) {
    // sl local_address rem_address st tx_queue:rx_queue tr:tm->when retrnsmt uid timeout inode ...
    const fields = line.trim().split(/\s+/);
    if (fields.length < 8 || !/^\d+:$/.test(fields[0] ?? '')) continue;
    const local = procEndpoint(fields[1], byteOrder);
    const remote = procEndpoint(fields[2], byteOrder);
    const state = /^[0-9a-f]{2}$/i.test(fields[3] ?? '') ? parseInt(fields[3]!, 16) : NaN;
    const uid = /^\d+$/.test(fields[7] ?? '') ? Number(fields[7]) : NaN;
    if (local && remote && Number.isInteger(state) && Number.isSafeInteger(uid)) entries.push({ local, remote, state, uid });
  }
  return entries;
}

function peerFromProcEnds(
  tables: readonly string[],
  ends: { client: Endpoint; server: Endpoint },
  ownUid: number,
  byteOrder: 'LE' | 'BE',
): { verdict: PeerVerdict; recheck: boolean } {
  const owners = new Set<number>();
  let orphanedClient = false;
  let serverEstablished = false;
  for (const table of tables) {
    for (const entry of parseProcNetTcp(table, byteOrder)) {
      // The client's end: it starts where the server's socket says the client is, and leads to the server.
      if (FULL_SOCKET_STATES.has(entry.state) && sameEndpoint(entry.local, ends.client) && sameEndpoint(entry.remote, ends.server)) {
        // When a client closes its socket (FIN_WAIT1/FIN_WAIT2/etc.), Linux orphans the kernel
        // socket and reports uid 0 whoever owned it. Only trust uid 0 while ESTABLISHED (0x01).
        if (entry.uid === 0 && entry.state !== 0x01) {
          orphanedClient = true;
        } else {
          owners.add(entry.uid);
        }
      }
      // Soldeck's own server end: if the client immediately reset the connection (SO_LINGER 0), neither end
      // stays ESTABLISHED and we must refuse rather than fall back to key-only.
      if (entry.state === 0x01 && sameEndpoint(entry.local, ends.server) && sameEndpoint(entry.remote, ends.client)) {
        serverEstablished = true;
      }
    }
  }
  if (owners.size === 0) {
    if (orphanedClient) return { verdict: refused(CONNECTION_CLOSED_REASON, 403), recheck: false };
    return serverEstablished
      ? { verdict: unavailable('/proc/net/tcp does not list the other end of this connection.'), recheck: true }
      : { verdict: refused(CONNECTION_CLOSED_REASON, 403), recheck: false };
  }
  return { verdict: verdictFromOwners(owners, ownUid, '/proc/net/tcp'), recheck: false };
}

/** The verdict from the text of `/proc/net/tcp` and `/proc/net/tcp6`, for the connection `socket` is the server's end of. */
export function peerFromProcTables(tables: readonly string[], socket: PeerSocket, ownUid: number, byteOrder: 'LE' | 'BE'): PeerVerdict {
  if (socket.destroyed) return refused(CONNECTION_CLOSED_REASON, 403);
  const ends = endsOf(socket);
  if (!ends) return refused(CONNECTION_CLOSED_REASON, 403);
  return peerFromProcEnds(tables, ends, ownUid, byteOrder).verdict;
}

function errorCodeOf(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined;
}

async function readLinuxTables(
  ends: { client: Endpoint; server: Endpoint },
  system: PeerSystem,
  ownUid: number,
): Promise<{ verdict: PeerVerdict; recheck: boolean }> {
  // An IPv4 client may hold an IPv4 socket or an IPv6 one with a mapped address: both tables are read.
  const read = await Promise.allSettled(['/proc/net/tcp', '/proc/net/tcp6'].map(path => system.readFile(path)));
  const tables: string[] = [];
  let unexpectedCode: string | null = null;
  for (const one of read) {
    if (one.status === 'fulfilled') {
      tables.push(one.value);
    } else {
      const code = errorCodeOf(one.reason);
      if (!code || !EXPECTED_PROC_UNAVAILABLE.has(code)) {
        unexpectedCode ??= code ?? 'read error';
      }
    }
  }
  if (!tables.length) {
    return {
      verdict: unexpectedCode
        ? refused(`Soldeck could not check who opened this connection (${unexpectedCode}).`, 503)
        : unavailable('/proc/net/tcp cannot be read.', 'failed'),
      recheck: false,
    };
  }
  const result = peerFromProcEnds(tables, ends, ownUid, system.byteOrder);
  if (unexpectedCode && (result.verdict.status === 'unavailable' || result.verdict.status === 'refused')) {
    return {
      verdict: refused(`Soldeck could not check who opened this connection (${unexpectedCode}).`, 503),
      recheck: false,
    };
  }
  return result;
}

async function lookUpOnLinux(ends: { client: Endpoint; server: Endpoint }, system: PeerSystem, ownUid: number): Promise<PeerVerdict> {
  const first = await readLinuxTables(ends, system, ownUid);
  // `/proc/net/tcp` is not an atomic snapshot across rows: a reset between reading the server row
  // and the client row can leave the server ESTABLISHED while the client is already gone. Reading
  // once more catches that race without locking out WSL2 mirrored connections where the server row
  // stays ESTABLISHED across both reads.
  if (first.recheck) {
    const second = await readLinuxTables(ends, system, ownUid);
    return second.verdict;
  }
  return first.verdict;
}

// ---------------------------------------------------------------------------------------------
// macOS: lsof

export interface LsofEntry { pid: number; uid: number | null; name: string }

/**
 * What `lsof -F pun` printed: one line per field, `p` (process id) and `u` (user id) once per
 * program, then `f` (file) and `n` (name) for each of its files.
 */
export function parseLsofFields(text: string): LsofEntry[] {
  const entries: LsofEntry[] = [];
  let pid = NaN;
  let uid: number | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    const field = line[0];
    const value = line.slice(1);
    if (field === 'p') {
      pid = /^\d+$/.test(value) ? Number(value) : NaN;
      uid = null;
    } else if (field === 'u') {
      uid = /^\d+$/.test(value) ? Number(value) : null;
    } else if (field === 'n' && Number.isInteger(pid)) {
      entries.push({ pid, uid, name: value });
    }
  }
  return entries;
}

/** `127.0.0.1:54321` or `[::1]:54321`. */
function lsofEndpoint(text: string): Endpoint | null {
  const at = text.lastIndexOf(':');
  if (at <= 0) return null;
  const port = text.slice(at + 1);
  if (!/^\d{1,5}$/.test(port)) return null;
  return endpointOf(text.slice(0, at), Number(port));
}

/** The two ends lsof names a TCP connection by: `<local>-><remote>`, maybe followed by ` (ESTABLISHED)`. */
export function lsofConnection(name: string): { local: Endpoint; remote: Endpoint } | null {
  const [local, remote, extra] = name.replace(/\s+\([A-Z_]+\)$/, '').trim().split('->');
  if (!local || !remote || extra !== undefined) return null;
  const one = lsofEndpoint(local);
  const other = lsofEndpoint(remote);
  return one && other ? { local: one, remote: other } : null;
}

function peerFromLsofEnds(text: string, ends: { client: Endpoint; server: Endpoint }, ownUid: number): PeerVerdict {
  const owners = new Set<number>();
  for (const entry of parseLsofFields(text)) {
    const connection = lsofConnection(entry.name);
    if (!connection || !sameEndpoint(connection.local, ends.client) || !sameEndpoint(connection.remote, ends.server)) continue;
    // A program listed without a user id says nothing about who runs it.
    if (entry.uid === null) return unavailable('lsof does not say which user holds the other end of this connection.');
    owners.add(entry.uid);
  }
  return verdictFromOwners(owners, ownUid, 'lsof');
}

/** The verdict from what `lsof -F pun` printed, for the connection `socket` is the server's end of. */
export function peerFromLsof(text: string, socket: PeerSocket, ownUid: number): PeerVerdict {
  if (socket.destroyed) return refused(CONNECTION_CLOSED_REASON, 403);
  const ends = endsOf(socket);
  if (!ends) return refused(CONNECTION_CLOSED_REASON, 403);
  return peerFromLsofEnds(text, ends, ownUid);
}

async function lookUpWithLsof(ends: { client: Endpoint; server: Endpoint }, system: PeerSystem, ownUid: number): Promise<PeerVerdict> {
  let text: string;
  try {
    // By port only: the client may hold an IPv4 socket or an IPv6 one with a mapped address, and lsof
    // writes the two differently. The ends are compared in full afterwards.
    text = await system.runLsof(['-nP', '-w', `-iTCP:${ends.client.port}`, '-Fpun']);
  } catch (error) {
    return unavailable(`lsof could not be run (${error instanceof Error ? error.message.split('\n')[0] : 'unknown error'}).`, 'failed');
  }
  return peerFromLsofEnds(text, ends, ownUid);
}

// ---------------------------------------------------------------------------------------------

/**
 * Who runs the program at the other end of the connection `socket` is the server's end of. Never
 * rejects and never throws: a lookup that cannot run is `unavailable`, and a reset/closed socket
 * or resource-exhaustion error is `refused`.
 */
export function lookUpLoopbackPeer(socket: PeerSocket, system: PeerSystem = thisSystem()): PeerVerdict | Promise<PeerVerdict> {
  // Snapshot both ends synchronously before any await so a client reset cannot erase them mid-lookup.
  if (socket.destroyed) return refused(CONNECTION_CLOSED_REASON, 403);
  const ends = endsOf(socket);
  if (!ends) return refused(CONNECTION_CLOSED_REASON, 403);
  const ownUid = system.ownUid;
  if (system.platform === 'win32') return unavailable('Windows is not asked which user holds a connection.');
  if (ownUid === undefined) return unavailable('This system has no user ids.');
  if (system.platform === 'darwin') {
    // Without root, macOS lsof only lists this user's own processes and can never prove another user.
    if (ownUid !== 0) return unavailable('macOS only lists other users\' connections when Soldeck runs as root.');
    return lookUpWithLsof(ends, system, ownUid)
      .catch(error => unavailable(`The lookup failed (${error instanceof Error ? error.message : String(error)}).`, 'failed'));
  }
  if (system.platform === 'linux') {
    return lookUpOnLinux(ends, system, ownUid)
      .catch(error => refused(`Soldeck could not check who opened this connection (${error instanceof Error ? error.message : String(error)}).`, 503));
  }
  return unavailable(`${system.platform} is not asked which user holds a connection.`);
}

const KNOWN = new WeakMap<object, PeerVerdict | Promise<PeerVerdict>>();

function isPromise<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof (value as { then?: unknown } | null)?.then === 'function';
}

/**
 * The verdict for the connection `socket`, looked up at most once per connection: every later
 * request over the same connection (a browser keeps one open for many) gets the same verdict at
 * once, or waits for the same lookup. The ends of a TCP connection never change, so neither does
 * who holds them.
 */
export function peerOfConnection(socket: PeerSocket | null | undefined, lookUp: PeerLookup = lookUpLoopbackPeer): PeerVerdict | Promise<PeerVerdict> {
  if (!socket || typeof socket !== 'object') return unavailable('The request has no connection.');
  const known = KNOWN.get(socket);
  if (known) return known;
  if (socket.destroyed) return refused(CONNECTION_CLOSED_REASON, 403);
  let found: PeerVerdict | Promise<PeerVerdict>;
  try {
    found = lookUp(socket);
  } catch (error) {
    found = unavailable(`The lookup failed (${error instanceof Error ? error.message : String(error)}).`, 'failed');
  }
  if (isPromise(found)) {
    const settled = found.then(
      verdict => verdict,
      (error: unknown) => unavailable(`The lookup failed (${error instanceof Error ? error.message : String(error)}).`, 'failed'),
    ).then(verdict => {
      KNOWN.set(socket, verdict);
      return verdict;
    });
    KNOWN.set(socket, settled);
    return settled;
  }
  KNOWN.set(socket, found);
  return found;
}
