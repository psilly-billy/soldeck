/**
 * OpenTofu's state lock, taken by Soldeck itself.
 *
 * The lock is the object `<prefix>/default.tflock` in the records bucket, created only if it does
 * not exist yet. Whoever holds it may write the records of that prefix; every OpenTofu program, and
 * Soldeck, waits or stops while it exists.
 *
 * Why Soldeck takes it instead of OpenTofu: a command that is stopped hard (taskkill on Windows,
 * SIGKILL elsewhere, the 90-minute limit, a cancel) cannot remove its lock, and the lock OpenTofu
 * writes carries nothing Soldeck can tie to its command (measured with OpenTofu 1.13.9: a random ID,
 * `"Info": ""`, the computer's user, the version and the time; OpenTofu prints none of them while it
 * holds the lock). Soldeck could then never tell its own leftover lock from the lock of a program
 * that is still working, and the Environment stayed locked until somebody removed the object by hand.
 *
 * So for every command that takes the lock (`takesStateLock`), Soldeck:
 * 1. creates the lock object itself, in OpenTofu's format, with the condition that it does not exist
 *    (`ifGenerationMatch=0`), retrying for the `-lock-timeout` the command was given. The object's
 *    generation, which Cloud Storage assigns and never reuses for that name, is now known to be
 *    Soldeck's own;
 * 2. runs OpenTofu with `-lock=false`, so OpenTofu does not take a second lock;
 * 3. once the OpenTofu process has ended, however it ended, removes the object with the condition
 *    that its generation is still that one (`ifGenerationMatch=<generation>`).
 *
 * Why this is safe:
 * - Only the OpenTofu process writes the records; the provider it started does not. Once that process
 *   has ended (the process's own `exit`; `executeTofu` does not settle on a refused kill, which Node
 *   also reports through the command's callback), nothing of Soldeck's command can write them any
 *   more, also when a provider it started is still shutting down.
 * - The removal names the generation Soldeck created. If anybody replaced the object meanwhile (after
 *   `tofu force-unlock`, say), Cloud Storage refuses the removal and that other lock stays.
 * - A lock Soldeck did not create in this command is never removed: neither one written by OpenTofu
 *   run by hand, nor one of another Soldeck worker, nor one Soldeck left after the worker itself was
 *   stopped. For those the user gets `describeStateLock`: who holds it, since when, and how to
 *   release it by hand.
 * - If the removal fails (no network), the generation is remembered in this worker, and removed
 *   the next time a command of this worker finds exactly that generation in its way (taking the
 *   lock, or the check before a plan or apply, `assertBackendUnlocked`). If the answer to the
 *   creation is lost, the lock is read back and recognised by its random `ID`; when that cannot be
 *   done, the ID is remembered the same way. Nothing ran under such a lock.
 *
 * Another OpenTofu program sees an ordinary lock: it waits or stops, and `tofu force-unlock <ID>`
 * releases it, because the gcs backend uses the object's generation as the lock ID.
 */
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { ArtifactObject, StructuralArtifactStore } from './structural-artifact-store';

/** The calls the lock needs from the records bucket. */
export type TofuStateLockStore = Pick<StructuralArtifactStore, 'get' | 'put' | 'exists' | 'location'> & Required<Pick<StructuralArtifactStore, 'remove'>>;

/**
 * The commands of `tofu` that take the state lock (the others only read).
 *
 * Not `init`: OpenTofu 1.13.9 takes the lock while `init` writes the first, empty records of a new
 * prefix, and does so also with `-lock=false` (measured: it then stops on Soldeck's lock). So `init`
 * keeps OpenTofu's own lock, held for the moment that write takes. A hard stop in exactly that
 * moment can leave it; it is then described like any lock Soldeck did not take.
 *
 * The same holds for every command while the records object does not exist: OpenTofu then writes
 * empty records first, under its own lock, whatever `-lock` says (measured). `initTofuSession`
 * therefore takes Soldeck's lock only when the records object exists.
 */
const LOCKING_COMMANDS = new Set(['plan', 'apply', 'destroy', 'import', 'refresh', 'taint', 'untaint']);
const LOCKING_STATE_COMMANDS = new Set(['rm', 'mv', 'push', 'replace-provider']);

/** An argument form Soldeck does not read the way OpenTofu would. The command is not run. */
export class TofuLockArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TofuLockArgumentError';
  }
}

/** `-lock`, `--lock`, `-lock=<bool>`: Go's flag syntax, which OpenTofu uses. */
const LOCK_FLAG = /^--?lock(?:=(.*))?$/s;
/** `-lock-timeout=<duration>`, `--lock-timeout=<duration>`, or the duration as the next argument. */
const LOCK_TIMEOUT_FLAG = /^--?lock-timeout(?:=(.*))?$/s;

/** Go's `strconv.ParseBool`. */
function goBool(value: string): boolean {
  if (['1', 't', 'T', 'TRUE', 'true', 'True'].includes(value)) return true;
  if (['0', 'f', 'F', 'FALSE', 'false', 'False'].includes(value)) return false;
  throw new TofuLockArgumentError(`OpenTofu would not read "-lock=${value.slice(0, 40)}": use -lock=true or -lock=false.`);
}

const DURATION_UNITS: Record<string, number> = { ns: 1e-6, us: 1e-3, 'µs': 1e-3, 'μs': 1e-3, ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };

/** Go's `time.ParseDuration` (`60s`, `1m30s`, `1.5s`, `300ms`, `0`), in milliseconds. Negative waits nothing. */
function goDurationMs(value: string): number {
  const refuse = () => new TofuLockArgumentError(`OpenTofu would not read "-lock-timeout=${value.slice(0, 40)}": give a duration such as 60s or 1m30s.`);
  const text = value.replace(/^[+-]/, '');
  if (text === '0') return 0;
  if (!/^(?:(?:\d+(?:\.\d*)?|\.\d+)(?:ns|us|µs|μs|ms|s|m|h))+$/u.test(text)) throw refuse();
  let total = 0;
  for (const [, number, unit] of text.matchAll(/(\d+(?:\.\d*)?|\.\d+)(ns|us|µs|μs|ms|s|m|h)/gu)) total += Number(number) * DURATION_UNITS[unit!]!;
  return value.startsWith('-') ? 0 : total;
}

/** How many words name the command (`plan`, `state rm`). Options before the command are not supported. */
function commandWords(args: readonly string[]): number {
  if (args[0]?.startsWith('-')) {
    throw new TofuLockArgumentError(`Soldeck runs OpenTofu with the command first, not after options such as "${args[0].slice(0, 40)}".`);
  }
  return args[0] === 'state' ? 2 : 1;
}

/** The lock options of a command as OpenTofu reads them: the last one given counts. */
function lockOptions(args: readonly string[]) {
  let lock = true;
  let timeoutMs = 0;
  for (let i = commandWords(args); i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') break;
    const flag = LOCK_FLAG.exec(arg);
    if (flag) {
      lock = flag[1] === undefined ? true : goBool(flag[1]);
      continue;
    }
    const timeout = LOCK_TIMEOUT_FLAG.exec(arg);
    if (timeout) {
      const value = timeout[1] ?? args[++i];
      if (value === undefined) throw new TofuLockArgumentError('OpenTofu would not read "-lock-timeout" without a duration.');
      timeoutMs = goDurationMs(value);
    }
  }
  return { lock, timeoutMs };
}

/** Whether `args` is a command that takes the state lock, and has not turned it off itself. Throws `TofuLockArgumentError`. */
export function takesStateLock(args: readonly string[]): boolean {
  const words = commandWords(args);
  const locking = words === 2 ? LOCKING_STATE_COMMANDS.has(args[1] ?? '') : LOCKING_COMMANDS.has(args[0] ?? '');
  return locking && lockOptions(args).lock;
}

/** The arguments with OpenTofu's own locking turned off (Soldeck holds the lock instead): every spelling of the lock options goes. */
export function withoutTofuLock(args: readonly string[]): string[] {
  const words = commandWords(args);
  const rest: string[] = [];
  for (let i = words; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') {
      rest.push(...args.slice(i));
      break;
    }
    if (LOCK_FLAG.test(arg)) continue;
    const timeout = LOCK_TIMEOUT_FLAG.exec(arg);
    if (timeout) {
      if (timeout[1] === undefined) i++;
      continue;
    }
    rest.push(arg);
  }
  return [...args.slice(0, words), '-lock=false', ...rest];
}

/** The `-lock-timeout` of a command in milliseconds (OpenTofu's default is no waiting). Throws `TofuLockArgumentError`. */
export function lockTimeoutMs(args: readonly string[]): number {
  return lockOptions(args).timeoutMs;
}

/**
 * The object name of a record of the workspace `default`, as OpenTofu's gcs backend forms it: the
 * prefix without leading slashes, a slash added unless it ends with one, then the name. Not
 * `path.join`, which would also fold `a//b` and `./`, which OpenTofu keeps.
 */
function defaultWorkspaceObject(prefix: string, name: string): string {
  const trimmed = prefix.replace(/^\/+/, '');
  return (trimmed && !trimmed.endsWith('/') ? `${trimmed}/` : trimmed) + name;
}

/** The object of the lock: `<prefix>/default.tflock`. */
export function stateLockKey(prefix: string): string {
  return defaultWorkspaceObject(prefix, 'default.tflock');
}

/** The records object: `<prefix>/default.tfstate`. */
export function stateRecordsKey(prefix: string): string {
  return defaultWorkspaceObject(prefix, 'default.tfstate');
}

/** What the lock object holds, in OpenTofu's format (the gcs backend shows it to a program that waits). */
interface LockInfo {
  ID?: string;
  Operation?: string;
  Info?: string;
  Who?: string;
  Version?: string;
  Created?: string;
  Path?: string;
}

/** `Info` of a lock Soldeck took. */
const SOLDECK_INFO = 'Soldeck';

function operation(args: readonly string[]) {
  if (args[0] === 'plan') return 'OperationTypePlan';
  if (args[0] === 'apply' || args[0] === 'destroy') return 'OperationTypeApply';
  if (args[0] === 'refresh') return 'OperationTypeRefresh';
  return args[0] === 'state' ? `state ${args[1] ?? ''}`.trim() : args[0] ?? 'command';
}

/** A lock held by somebody else: the message says who, since when, and how to release it. */
export class StateLockHeldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StateLockHeldError';
  }
}

export interface HeldStateLock {
  key: string;
  generation: string;
}

/**
 * Locks this worker took whose command has ended (or never started) but that may still be there:
 * the removal failed (the generation is known), or the answer to the creation was lost (only the
 * random `ID` in the lock is known). Keyed by bucket and object.
 */
const unreleased = new Map<string, { generation?: string; id: string }>();

/** Stores of the same bucket are new objects for each command: the bucket names them. Others (in-memory stores) by identity. */
const storeScopes = new WeakMap<object, string>();

function scopeOf(store: Pick<StructuralArtifactStore, 'location'>): string {
  if (typeof store.location === 'string' && store.location) return store.location;
  let scope = storeScopes.get(store);
  if (!scope) {
    scope = `store ${randomUUID()}`;
    storeScopes.set(store, scope);
  }
  return scope;
}

function unreleasedKey(store: Pick<StructuralArtifactStore, 'location'>, key: string) {
  return `${scopeOf(store)}\n${key}`;
}

/** Larger lock objects are not read: OpenTofu's are a few hundred bytes. */
const LOCK_READ_LIMIT = 16 * 1024;

function readable(bytes: Buffer): LockInfo {
  if (bytes.length > LOCK_READ_LIMIT) return {};
  try {
    const info = JSON.parse(bytes.toString('utf8')) as unknown;
    return info && typeof info === 'object' ? info as LockInfo : {};
  } catch {
    return {};
  }
}

function when(created: string | undefined) {
  const time = created ? Date.parse(created) : Number.NaN;
  return Number.isFinite(time) ? new Date(time).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'an unknown time';
}

/**
 * The sentence for a lock Soldeck will not remove. It starts with "The OpenTofu backend lock is
 * held." (what the app recognises), then says who holds the lock, since when, its ID, and how to
 * release it. The name of the computer's user is not repeated; the computer is named only as "this
 * computer" or "another computer".
 */
export function describeStateLock(bucket: string | null, key: string, lock: ArtifactObject | null, thisComputer = hostname()): string {
  const info = lock ? readable(lock.bytes) : {};
  const who = typeof info.Who === 'string' ? info.Who : '';
  const computer = who.includes('@')
    ? (who.slice(who.lastIndexOf('@') + 1).toLowerCase() === thisComputer.toLowerCase() ? 'this computer' : 'another computer')
    : 'an unknown computer';
  // Anybody who may write the bucket may write the lock: only a short word is taken from it.
  const operationWord = typeof info.Operation === 'string' ? /^(?:OperationType)?([A-Za-z][A-Za-z -]{0,30})$/.exec(info.Operation)?.[1] : undefined;
  const action = operationWord ? operationWord.trim().toLowerCase() : 'command';
  // "a plan", not "an OpenTofu plan": the app rewrites "OpenTofu plan" to "change preview", and this
  // text is shown as it is.
  const task = `${/^[aeiou]/.test(action) ? 'an' : 'a'} ${action}`;
  const holder = typeof info.Info === 'string' && info.Info.startsWith(SOLDECK_INFO)
    ? `A Soldeck worker on ${computer} took it for ${task}`
    : `OpenTofu on ${computer} took it for ${task}`;
  const id = lock && /^\d{1,30}$/.test(lock.generation) ? lock.generation : 'unknown';
  return `The OpenTofu backend lock is held. ${holder} at ${when(info.Created)}; its lock ID is ${id}. `
    + 'Soldeck removes only a lock its own command took, once that command has ended, so another program may still be working on these records. '
    + `If none is (no Soldeck worker and no OpenTofu run by hand is working on this Environment), release it: run "tofu force-unlock -force ${id}" `
    + `in a folder set up for these records, or delete the object ${bucket ? `gs://${bucket}/${key}` : `${key} in the records bucket`} if its generation is still ${id}. `
    + 'See "OpenTofu\'s lock on the records is held" in the troubleshooting guide.';
}

export interface AcquireOptions {
  /** Names the bucket in messages and in the lock (`Path`), and scopes the memory of unreleased locks. */
  bucket: string;
  key: string;
  args: readonly string[];
  signal?: AbortSignal;
  /** How long to wait for a lock that is held. Default: the command's own `-lock-timeout`. */
  timeoutMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

function wait(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** How often a held lock is tried again while the command waits for it. */
const RETRY_MS = 2_000;

/** Reads of a held lock that may fail in a row (it was removed or replaced during the read) before the failure counts. */
const READ_ATTEMPTS = 3;

/**
 * Takes the state lock for one command: creates the lock object if it does not exist. Waits for a
 * held lock as long as the command's `-lock-timeout` says; then throws `StateLockHeldError`. A
 * storage failure throws as it is.
 */
export async function acquireStateLock(store: TofuStateLockStore, options: AcquireOptions): Promise<HeldStateLock> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? wait;
  const deadline = now() + (options.timeoutMs ?? lockTimeoutMs(options.args));
  const id = randomUUID();
  const body = Buffer.from(JSON.stringify({
    ID: id,
    Operation: operation(options.args),
    Info: `${SOLDECK_INFO} (worker ${process.pid}): OpenTofu ${options.args[0] === 'state' ? options.args.slice(0, 2).join(' ') : options.args[0]}`,
    Who: `soldeck@${hostname()}`,
    Version: 'soldeck',
    Created: new Date(now()).toISOString(),
    Path: `gs://${options.bucket}/${options.key}`,
  } satisfies LockInfo));
  const memory = unreleasedKey(store, options.key);
  let readFailures = 0;
  for (;;) {
    options.signal?.throwIfAborted();
    const created = await store.put(options.key, body, '0');
    if (created.kind === 'ok') return { key: options.key, generation: created.value };
    if (created.kind === 'storage_error') {
      // The answer may be lost while the lock landed. Read it back: the random ID says whether it is
      // this one. If that cannot be told now, remember the ID, so the lock is removed when a later
      // command of this worker finds it. The command has not started, so nothing works under it.
      const back = await store.get(options.key).catch(() => null);
      if (back?.kind === 'ok' && readable(back.value.bytes).ID === id) return { key: options.key, generation: back.value.generation };
      unreleased.set(memory, { id });
      throw created.error;
    }
    // Held. Is it one of ours whose command has ended? Then remove it now.
    const current = await store.get(options.key);
    if (current.kind === 'storage_error') {
      // A read takes two requests; a lock removed or replaced between them fails the read. Try to
      // take the lock again before calling that a storage failure.
      if (++readFailures < READ_ATTEMPTS) continue;
      throw current.error;
    }
    readFailures = 0;
    if (current.kind === 'not_found') continue;
    if (await removeRememberedStateLock(store, options.key, current.value)) continue;
    const left = deadline - now();
    if (left <= 0) throw new StateLockHeldError(describeStateLock(options.bucket, options.key, current.value));
    await sleep(Math.min(RETRY_MS, left), options.signal);
  }
}

/**
 * When `lock` (found at `key`) is one this worker remembers as its own leftover, removes it, with
 * the condition that its generation is still the one found. Returns whether the lock is gone. A
 * remembered lock that is not this one is forgotten: there is only one lock object, so ours is gone.
 * Throws the storage error of a removal that failed (the lock stays remembered).
 */
export async function removeRememberedStateLock(
  store: Pick<StructuralArtifactStore, 'remove' | 'location'>, key: string, lock: ArtifactObject,
): Promise<boolean> {
  const memory = unreleasedKey(store, key);
  const mine = unreleased.get(memory);
  if (!mine || !store.remove) return false;
  const same = mine.generation !== undefined ? mine.generation === lock.generation : readable(lock.bytes).ID === mine.id;
  if (!same) {
    unreleased.delete(memory);
    return false;
  }
  const removed = await store.remove(key, lock.generation);
  if (removed.kind === 'storage_error') throw removed.error;
  unreleased.delete(memory);
  return removed.kind !== 'conflict';
}

/**
 * Removes a lock this worker took, after its command has ended. Never throws: a removal that fails
 * is remembered and done by the next command of this worker on these records (`acquireStateLock`,
 * and the check before a plan or apply, `assertBackendUnlocked`). Returns whether the lock is gone
 * (or was already replaced by somebody else's, which stays).
 */
export async function releaseStateLock(store: TofuStateLockStore, bucket: string, held: HeldStateLock): Promise<boolean> {
  try {
    const removed = await store.remove(held.key, held.generation);
    if (removed.kind !== 'storage_error') return true;
  } catch {
    // Remembered below.
  }
  unreleased.set(unreleasedKey(store, held.key), { generation: held.generation, id: '' });
  console.warn(`Soldeck could not remove the OpenTofu lock it took on gs://${bucket}/${held.key} (lock ID ${held.generation}). `
    + 'Its command has ended; the next command of this worker on these records removes it.');
  return false;
}

/** For tests: forget the unreleased locks. */
export function forgetUnreleasedStateLocks() {
  unreleased.clear();
}
