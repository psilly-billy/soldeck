/**
 * Agent keys: what lets an AI agent on this computer (an MCP client such as Claude Code) read a
 * reduced view of ONE project through Soldeck's agent address (`/api/agent/mcp`). An agent key is
 * not the access key: it opens that one address and nothing else (apps/web/src/local-access.ts).
 *
 * - Kept in `agents.json` in the private settings folder, next to the access key
 *   (local-access-key.ts), never in the database: the check needs no database, and a restored
 *   database backup cannot bring a revoked key back. Resetting the access key deletes this file.
 * - Only the SHA-256 of a key is stored. The key itself is returned once, when it is made.
 * - The file is read on every check, so a revoked key stops at once.
 * - The folder is shared by every Soldeck this user runs on this computer (one access key per
 *   user), so each key names the install it belongs to by that install's web port, as the access
 *   cookie does (`soldeck_access_<port>`): an install lists, accepts and revokes only its own keys.
 *   A key from before this has no port. It belongs to the install whose database holds its project,
 *   which claims it (`claimAgentKeys`) the first time it reads its keys with the database at hand;
 *   until then the checks in front of the agent address let it through, and the agent address
 *   itself takes it only once claimed (apps/web/src/agent/door.ts).
 *
 * Node only (it reads and writes files): import it by path, like local-access-key.ts.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { isAgentToolId, type AgentToolId } from './agent-tools';
import { accessDirectory, AGENT_KEYS_FILE, ensurePrivateFolder, isPrivateFile, writeNewPrivateFile } from './local-access-key';

export interface AgentKeyRecord {
  /** Random and public: safe to store in the database and to show. */
  id: string;
  /** 1 to 40 characters, shown to the person. */
  name: string;
  /** The one cloud target (Soldeck's own id for a project) this key may see. */
  projectId: string;
  mayReadVariableValues: boolean;
  mayReadLogs: boolean;
  /** SHA-256 of the key, hex. */
  keyHash: string;
  createdAt: string;
  /**
   * The agent tool Soldeck registered this key in itself, if it did (agent-tool-setup.ts in the
   * web app). Revoking the key then removes that registration too. At most one key holds each tool:
   * a newer registration replaces the tool's `soldeck` entry, so the older key loses the field.
   * Older records do not have it.
   */
  setUpIn?: AgentToolId;
  /**
   * The web port of the Soldeck the key belongs to. Keys from before installs were told apart do
   * not have it until their install claims them (`claimAgentKeys`).
   */
  port?: number;
}

export type AgentKeySummary = Omit<AgentKeyRecord, 'keyHash' | 'port'>;

/** The web port of the Soldeck asking, or null when it does not know it yet: then no key is its own. */
export type AgentKeyPort = number | null;

const isPort = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 65_535;

export interface NewAgentKey {
  name: string;
  projectId: string;
  mayReadVariableValues?: boolean;
  mayReadLogs?: boolean;
}

/** Every agent key starts with this, so a leaked one is easy to recognise. */
export const AGENT_KEY_PREFIX = 'soldeck_agent_';
/** The whole form of a key: the prefix and 32 random bytes as base64url. */
export const AGENT_KEY_PATTERN = /^soldeck_agent_[A-Za-z0-9_-]{43}$/;
export const AGENT_KEY_NAME_MAX = 40;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HASH_PATTERN = /^[0-9a-f]{64}$/;

/** The agent keys cannot be read or written. */
export class AgentKeyError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AgentKeyError';
  }
}

const join = (...parts: string[]) => (process.platform === 'win32' ? win32 : posix).join(...parts);

function hashOf(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

function isRecord(value: unknown): value is AgentKeyRecord {
  const entry = value as Partial<AgentKeyRecord> | null;
  return typeof entry === 'object' && entry !== null
    && typeof entry.id === 'string' && UUID_PATTERN.test(entry.id)
    && typeof entry.name === 'string' && entry.name.length > 0 && entry.name.length <= AGENT_KEY_NAME_MAX
    && typeof entry.projectId === 'string' && UUID_PATTERN.test(entry.projectId)
    && typeof entry.mayReadVariableValues === 'boolean' && typeof entry.mayReadLogs === 'boolean'
    && typeof entry.keyHash === 'string' && HASH_PATTERN.test(entry.keyHash)
    && typeof entry.createdAt === 'string'
    && (entry.setUpIn === undefined || isAgentToolId(entry.setUpIn))
    && (entry.port === undefined || isPort(entry.port));
}

/** The keys of the install on `port`. */
const own = (port: AgentKeyPort) => (record: AgentKeyRecord) => port !== null && record.port === port;

/**
 * The stored keys. No file: none. Held to the access key's standard (local-access-key.ts): the
 * folder must be private, and (outside Windows) a file other users can read or write, or that is not
 * this user's to read, throws. So does a file that does not hold the expected shape: a check then
 * refuses every key and a write does not replace what it could not read.
 */
function readRecords(folder: string): AgentKeyRecord[] {
  const file = join(folder, AGENT_KEYS_FILE);
  let text: string;
  try {
    ensurePrivateFolder(folder);
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new AgentKeyError('Soldeck could not read its agent keys.', { cause: error });
  }
  if (!isPrivateFile(file)) {
    throw new AgentKeyError('The agent keys file is open to other users of this computer, so Soldeck does not use it.');
  }
  try {
    const parsed = JSON.parse(text) as { version?: unknown; keys?: unknown };
    if (parsed.version !== 1 || !Array.isArray(parsed.keys) || !parsed.keys.every(isRecord)) throw new Error('Unexpected shape.');
    return parsed.keys.map(entry => ({
      id: entry.id, name: entry.name, projectId: entry.projectId, mayReadVariableValues: entry.mayReadVariableValues,
      mayReadLogs: entry.mayReadLogs, keyHash: entry.keyHash, createdAt: entry.createdAt,
      ...(entry.setUpIn ? { setUpIn: entry.setUpIn } : {}),
      ...(entry.port !== undefined ? { port: entry.port } : {}),
    }));
  } catch (error) {
    throw new AgentKeyError('The agent keys file is damaged. Delete it or reset the access key.', { cause: error });
  }
}

/** Replaces the file in one step: readers see the old list or the new one, never half of one. */
function writeRecords(folder: string, records: AgentKeyRecord[]): void {
  ensurePrivateFolder(folder);
  const file = join(folder, AGENT_KEYS_FILE);
  const temporary = join(folder, `.${AGENT_KEYS_FILE}.${process.pid}.${randomBytes(6).toString('hex')}`);
  try {
    writeNewPrivateFile(temporary, `${JSON.stringify({ version: 1, keys: records }, null, 2)}\n`);
    renameSync(temporary, file);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* already gone */ }
    throw new AgentKeyError('Soldeck could not save its agent keys.', { cause: error });
  }
}

function summary(record: AgentKeyRecord): AgentKeySummary {
  const { keyHash: _hash, port: _port, ...rest } = record;
  return rest;
}

/**
 * Makes a key for the install on `port`. The key is in the answer once and is never stored; the
 * record holds its hash.
 */
export function createAgentKey(input: NewAgentKey, port: AgentKeyPort, folder: string = accessDirectory()): { record: AgentKeySummary; key: string } {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > AGENT_KEY_NAME_MAX || /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/.test(name)) {
    throw new AgentKeyError(`Give the agent a name of 1 to ${AGENT_KEY_NAME_MAX} plain characters.`);
  }
  if (typeof input.projectId !== 'string' || !UUID_PATTERN.test(input.projectId)) throw new AgentKeyError('Choose one project for the agent.');
  if (!isPort(port)) throw new AgentKeyError('Soldeck does not know its own address on this computer yet. Reload the page and try again.');
  const records = readRecords(folder);
  const key = `${AGENT_KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
  const record: AgentKeyRecord = {
    id: randomUUID(), name, projectId: input.projectId,
    mayReadVariableValues: input.mayReadVariableValues === true, mayReadLogs: input.mayReadLogs === true,
    keyHash: hashOf(key), createdAt: new Date().toISOString(), port,
  };
  writeRecords(folder, [...records, record]);
  return { record: summary(record), key };
}

/** The keys of the install on `port`, without their hashes. */
export function listAgentKeys(port: AgentKeyPort, folder: string = accessDirectory()): AgentKeySummary[] {
  return readRecords(folder).filter(own(port)).map(summary);
}

/**
 * The projects of the keys no install has claimed yet (keys from before installs were told apart).
 * Empty almost always: then there is nothing to claim and no reason to ask the database.
 */
export function unclaimedAgentKeyProjects(folder: string = accessDirectory()): string[] {
  return [...new Set(readRecords(folder).filter(record => record.port === undefined).map(record => record.projectId))];
}

/**
 * The install on `port` takes the unclaimed keys whose project is in `ownProjects` (the projects
 * its own database holds: project ids are random per database, so another install's keys are not
 * among them). Answers how many it took.
 */
export function claimAgentKeys(port: AgentKeyPort, ownProjects: ReadonlySet<string>, folder: string = accessDirectory()): number {
  if (!isPort(port)) return 0;
  const records = readRecords(folder);
  let claimed = 0;
  const next = records.map(record => {
    if (record.port !== undefined || !ownProjects.has(record.projectId)) return record;
    claimed += 1;
    return { ...record, port };
  });
  if (claimed) writeRecords(folder, next);
  return claimed;
}

/** Deletes one key of the install on `port`. True when it existed. It stops working with the next request. */
export function revokeAgentKey(id: string, port: AgentKeyPort, folder: string = accessDirectory()): boolean {
  const records = readRecords(folder);
  const kept = records.filter(record => !(record.id === id && own(port)(record)));
  if (kept.length === records.length) return false;
  writeRecords(folder, kept);
  return true;
}

/**
 * Notes that Soldeck registered this key (of the install on `port`) in `tool`. Any other key noted
 * for the same tool loses the note, another install's included, because the tool's one `soldeck`
 * entry now holds this key: revoking the older key must not remove the newer key's registration.
 * False when the key no longer exists.
 */
export function recordAgentKeySetUp(id: string, tool: AgentToolId, port: AgentKeyPort, folder: string = accessDirectory()): boolean {
  if (!isAgentToolId(tool)) throw new AgentKeyError('Unknown agent tool.');
  const records = readRecords(folder);
  if (!records.some(record => record.id === id && own(port)(record))) return false;
  writeRecords(folder, records.map(record => {
    if (record.id === id) return { ...record, setUpIn: tool };
    if (record.setUpIn !== tool) return record;
    const { setUpIn: _replaced, ...rest } = record;
    return rest;
  }));
  return true;
}

/** Deletes every agent key. `resetAccessKey` does the same as its first step. */
export function deleteAllAgentKeys(folder: string = accessDirectory()): void {
  try {
    unlinkSync(join(folder, AGENT_KEYS_FILE));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new AgentKeyError('Soldeck could not delete its agent keys.', { cause: error });
  }
}

/**
 * The record of the key a request presented to the install on `port`, or null: no such key,
 * another install's key, a key not in the agent key form, or keys that cannot be read (fail
 * closed). `unclaimed` also takes a key no install has claimed yet (the checks in front of the
 * agent address, which have no database to claim it with). Every stored hash is compared, in
 * constant time, so the time taken says nothing about which one matched or how much of it.
 */
export function findAgentKeyByPresentedKey(presented: string, port: AgentKeyPort,
  options: { unclaimed?: boolean } = {}, folder: string = accessDirectory()): AgentKeyRecord | null {
  if (typeof presented !== 'string' || !AGENT_KEY_PATTERN.test(presented)) return null;
  let records: AgentKeyRecord[];
  try {
    records = readRecords(folder);
  } catch {
    return null;
  }
  const wanted = Buffer.from(hashOf(presented), 'hex');
  let found: AgentKeyRecord | null = null;
  for (const record of records) {
    const eligible = own(port)(record) || (options.unclaimed === true && port !== null && record.port === undefined);
    if (timingSafeEqual(Buffer.from(record.keyHash, 'hex'), wanted) && eligible) found = record;
  }
  return found;
}
