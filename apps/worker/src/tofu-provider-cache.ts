/**
 * Soldeck's own OpenTofu provider cache: one folder per checkout (`.local/opentofu-providers`) that
 * every `tofu init` of the worker gets as `TF_PLUGIN_CACHE_DIR`. The Google provider is downloaded
 * once (about 38 MB, 137 MB unpacked) instead of once per working folder; a later `init` links to
 * the cached copy.
 *
 * Why a cache and a lock, not a read-only mirror (`-plugin-dir`): a mirror must be filled by a
 * separate download step and stops every `init` when it lacks a provider, while the cache fills
 * itself on first use. OpenTofu does not make writes to the cache safe for several `init`s at the
 * same time, so `withProviderCache` runs one `init` at a time per cache folder: inside this process
 * by a queue, and between processes by a lock folder (`mkdir` is atomic on every system) that its
 * holder renews every few seconds and that is taken over once it is no longer renewed. Only
 * `init` reads or writes the cache; the other commands use what `init` linked into the working
 * folder, so they run in parallel as before.
 *
 * OpenTofu checks every cached provider against the hashes in the lock file before it uses it, and
 * refuses one that does not match ("existing cached package ... does not match"); it does not
 * repair it. `repairProviderCache` does: after a failed `init` it removes each cached provider whose
 * contents match none of the `h1:` hashes of the lock file (a download cut off half way, a file
 * changed or removed), and the `init` is tried once more, which downloads that provider again.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

/**
 * The cache folder of this checkout. `.local/` is ignored by git. `SOLDECK_PROVIDER_CACHE_DIR`
 * replaces it (the tests give each test file its own, tests/local-folders.ts).
 */
export function defaultProviderCacheDir(): string {
  return process.env.SOLDECK_PROVIDER_CACHE_DIR || fileURLToPath(new URL('../../../.local/opentofu-providers', import.meta.url));
}

/** The lock folder inside the cache. OpenTofu ignores a folder it does not know there. */
export const CACHE_LOCK_NAME = '.soldeck-init.lock';
/** Held only while a stale lock is removed, so that two waiters never both take one over. */
export const CACHE_TAKEOVER_NAME = '.soldeck-init.takeover';

/**
 * The holder of the lock writes the time into its owner file this often (a lease). The write stops
 * when the process stops, however it stops, so a lock left by a crash goes stale within
 * `CACHE_LOCK_STALE_MS` whatever happened to its process id: a process id is reused (by another
 * program, or by the next worker itself, as in a container) and says nothing on its own.
 */
export const CACHE_LOCK_HEARTBEAT_MS = 5_000;
/** A lock whose owner file was not rewritten for this long is left over. */
export const CACHE_LOCK_STALE_MS = 60_000;
/** After this long, a waiter says once what it waits for. */
export const CACHE_LOCK_WAIT_NOTICE_MS = 5_000;
const LOCK_POLL_MS = 250;

/** This worker process, as owner files name it (a process id alone can belong to an earlier process). */
const INSTANCE = randomUUID();

export interface ProviderCacheLockOptions {
  signal?: AbortSignal;
  /** Injectable for tests. */
  isProcessAlive?: (pid: number) => boolean;
  now?: () => number;
  pollMs?: number;
  heartbeatMs?: number;
  /** Where the one line about a long wait goes. Default `console.warn`. */
  notice?: (line: string) => void;
}

interface LockOwner { pid: number; instance?: string; at: number }

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists, but belongs to another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const queues = new Map<string, Promise<unknown>>();

function stoppedError() {
  return Object.assign(new Error('The OpenTofu provider cache wait was stopped.'), { name: 'AbortError' });
}

/** Resolves when `promise` does, or rejects with `stoppedError()` as soon as `signal` is aborted. */
function untilStopped<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(stoppedError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(stoppedError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(value => {
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    }, error => {
      signal.removeEventListener('abort', onAbort);
      reject(error);
    });
  });
}

const waitFor = (ms: number, signal?: AbortSignal) => untilStopped(new Promise<void>(resolve => setTimeout(resolve, ms)), signal);

/**
 * Writes the owner file whole: a temporary file, then a rename over it. A reader (another process
 * checking the lock) then never sees a half-written file, which it would take for "no owner" and, for
 * a lock older than the lease, for a stale lock. Windows refuses the rename for a moment while a
 * reader has the file open, so it is tried again a few times.
 */
async function writeOwner(lock: string, owner: LockOwner): Promise<void> {
  const file = join(lock, 'owner.json');
  // A name of its own for every write: two writes sharing one temporary file could rename a file the
  // other has just emptied, and a reader would then see an empty owner file.
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(owner));
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temporary, file);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 4 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) {
        await rm(temporary, { force: true }).catch(() => {});
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
}

async function readOwner(lock: string): Promise<LockOwner | null> {
  try {
    const owner = JSON.parse(await readFile(join(lock, 'owner.json'), 'utf8'));
    // `instance` is missing in a lock left by a Soldeck from before this release: its time still counts.
    return owner && typeof owner.pid === 'number' && typeof owner.at === 'number' ? owner : null;
  } catch {
    return null;
  }
}

/** True when the lock folder at `lock` was left by a process that no longer holds it. */
async function lockIsStale(lock: string, options: ProviderCacheLockOptions): Promise<boolean> {
  const now = (options.now ?? Date.now)();
  const owner = await readOwner(lock);
  if (!owner) {
    // Created, but the owner file is not written yet (or by an older Soldeck): give it time.
    const changed = await stat(lock).then(info => info.mtimeMs, () => null);
    return changed === null || now - changed > CACHE_LOCK_STALE_MS;
  }
  // This process holds no lock it does not know of (the queue lets one `init` of it in at a time),
  // so a lock in its own process id is an earlier process's, also when its instance is this one's.
  if (owner.pid === process.pid) return true;
  if (now - owner.at > CACHE_LOCK_STALE_MS) return true;
  return !(options.isProcessAlive ?? processAlive)(owner.pid);
}

/**
 * Removes the lock at `lock` if it is still stale, while holding the take-over folder: a second
 * waiter that also found it stale waits for the folder, then finds the first waiter's new lock
 * fresh and leaves it. A take-over folder left by a crash in this short step is removed after
 * `CACHE_LOCK_STALE_MS`.
 */
export async function takeOverStaleLock(cacheDir: string, lock: string, options: ProviderCacheLockOptions): Promise<boolean> {
  const takeover = join(cacheDir, CACHE_TAKEOVER_NAME);
  try {
    await mkdir(takeover);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const changed = await stat(takeover).then(info => info.mtimeMs, () => null);
    if (changed !== null && (options.now ?? Date.now)() - changed > CACHE_LOCK_STALE_MS) await rm(takeover, { recursive: true, force: true }).catch(() => {});
    return false;
  }
  try {
    if (await lockIsStale(lock, options)) await rm(lock, { recursive: true, force: true });
    return true;
  } finally {
    await rm(takeover, { recursive: true, force: true }).catch(() => {});
  }
}

async function acquireCrossProcessLock(cacheDir: string, options: ProviderCacheLockOptions): Promise<{ lock: string; owner: LockOwner }> {
  const lock = join(cacheDir, CACHE_LOCK_NAME);
  const now = options.now ?? Date.now;
  const started = now();
  let told = false;
  for (;;) {
    if (options.signal?.aborted) throw stoppedError();
    try {
      await mkdir(lock);
      const owner = { pid: process.pid, instance: INSTANCE, at: now() };
      await writeOwner(lock, owner);
      return { lock, owner };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if (await lockIsStale(lock, options)) {
      // The owner ended without removing it (a crash, a forced stop).
      // Another waiter is taking it over: look again shortly.
      if (!await takeOverStaleLock(cacheDir, lock, options)) await waitFor(options.pollMs ?? LOCK_POLL_MS, options.signal);
      continue;
    }
    if (!told && now() - started >= CACHE_LOCK_WAIT_NOTICE_MS) {
      told = true;
      const owner = await readOwner(lock);
      (options.notice ?? console.warn)(`Waiting for another Soldeck process (process ${owner?.pid ?? 'unknown'}) to finish preparing OpenTofu with the provider cache (${lock}). ` +
        `A lock its process no longer renews is taken over after ${CACHE_LOCK_STALE_MS / 1000} seconds.`);
    }
    await waitFor(options.pollMs ?? LOCK_POLL_MS, options.signal);
  }
}

/**
 * Runs `work` (an `init` that uses the cache) while no other `init` of this process or of another
 * Soldeck process uses the same cache folder. Creates the folder (this user only) when it is missing.
 * While `work` runs, the owner file is rewritten every `CACHE_LOCK_HEARTBEAT_MS`, so a long `init`
 * (or a repair and a second `init`) keeps its lock and a crashed one loses it within a minute. A
 * stopped change stops waiting at once, also for an `init` of this process in front of it.
 */
export async function withProviderCache<T>(cacheDir: string, work: () => Promise<T>, options: ProviderCacheLockOptions = {}): Promise<T> {
  const previous = queues.get(cacheDir) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>(resolve => { release = resolve; });
  const tail = previous.then(() => mine);
  queues.set(cacheDir, tail);
  try {
    await untilStopped(previous, options.signal);
    await mkdir(cacheDir, { recursive: true, mode: 0o700 });
    const { lock, owner } = await acquireCrossProcessLock(cacheDir, options);
    const now = options.now ?? Date.now;
    // One renewal at a time: a slow disk must not pile up writes.
    const renewal: { running: Promise<void> | null } = { running: null };
    const heartbeat = setInterval(() => {
      if (renewal.running) return;
      renewal.running = writeOwner(lock, { ...owner, at: now() }).catch(() => {}).finally(() => { renewal.running = null; });
    }, options.heartbeatMs ?? CACHE_LOCK_HEARTBEAT_MS);
    heartbeat.unref();
    try {
      return await work();
    } finally {
      clearInterval(heartbeat);
      await renewal.running;
      // Only our own lock: if it was taken over meanwhile (this process stalled past the lease), it is another's now.
      if ((await readOwner(lock))?.instance === INSTANCE) await rm(lock, { recursive: true, force: true }).catch(() => {});
    }
  } finally {
    release();
    if (queues.get(cacheDir) === tail) queues.delete(cacheDir);
  }
}

export interface LockedProvider {
  /** For example `registry.opentofu.org/hashicorp/google`. */
  address: string;
  version: string;
  /** The `h1:` hashes: one per platform, of the unpacked provider folder. */
  h1: string[];
}

/** The providers of an OpenTofu lock file (`.terraform.lock.hcl`), with their `h1:` hashes. */
export function parseLockFile(text: string): LockedProvider[] {
  const providers: LockedProvider[] = [];
  for (const block of text.matchAll(/provider\s+"([^"]+)"\s*\{([\s\S]*?)\n\}/g)) {
    const version = /\bversion\s*=\s*"([^"]+)"/.exec(block[2]!)?.[1];
    if (!version) continue;
    const h1 = [...block[2]!.matchAll(/"(h1:[A-Za-z0-9+/=]+)"/g)].map(match => match[1]!);
    providers.push({ address: block[1]!, version, h1 });
  }
  return providers;
}

async function filesUnder(root: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (folder: string) => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) await walk(path);
      else files.push(relative(root, path).split(sep).join('/'));
    }
  };
  await walk(root);
  return files;
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/**
 * The `h1:` hash OpenTofu records for an unpacked provider folder (Go's `dirhash.Hash1`): the
 * SHA-256 of the lines `<sha256 of the file>  <path with forward slashes>`, one per file, sorted
 * by path, in base64.
 */
export async function providerFolderHash(folder: string): Promise<string> {
  const summary = createHash('sha256');
  for (const file of (await filesUnder(folder)).sort()) {
    summary.update(`${await sha256File(join(folder, ...file.split('/')))}  ${file}\n`);
  }
  return 'h1:' + summary.digest('base64');
}

/**
 * Removes every cached provider folder (`<cache>/<host>/<namespace>/<type>/<version>/<os_arch>`) of
 * a provider in `lockText` whose contents match none of its `h1:` hashes. Providers and versions
 * the lock file does not name are left alone. Returns the folders removed (relative to the cache).
 * Never throws.
 */
export async function repairProviderCache(cacheDir: string, lockText: string): Promise<string[]> {
  const removed: string[] = [];
  for (const provider of parseLockFile(lockText)) {
    if (!provider.h1.length) continue; // Nothing to compare with.
    const versionFolder = join(cacheDir, ...provider.address.split('/'), provider.version);
    let platforms;
    try {
      platforms = await readdir(versionFolder, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const platform of platforms) {
      if (!platform.isDirectory()) continue;
      const folder = join(versionFolder, platform.name);
      try {
        if (provider.h1.includes(await providerFolderHash(folder))) continue;
        await rm(folder, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 });
        removed.push(relative(cacheDir, folder).split(sep).join('/'));
      } catch {
        // In use or unreadable: OpenTofu reports it again on the next run.
      }
    }
  }
  if (removed.length) console.warn(`Removed ${removed.length} damaged provider download(s) from Soldeck's OpenTofu provider cache; downloading again.`);
  return removed;
}

/**
 * The lock file a saved OpenTofu plan was made with. A plan file is a zip archive, and OpenTofu
 * stores the working folder's `.terraform.lock.hcl` in it; it applies the plan only in a folder
 * whose lock file names the same providers, versions and hashes, neither more nor fewer
 * (measured with OpenTofu 1.13.9: a lock with more hashes and one with fewer both end in
 * "Inconsistent dependency lock file"). Returns null for anything that is not such an archive.
 */
export function lockFileOfPlan(plan: Buffer): Buffer | null {
  try {
    const end = plan.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (end < 0 || end + 22 > plan.length) return null;
    const count = plan.readUInt16LE(end + 10);
    let at = plan.readUInt32LE(end + 16);
    for (let index = 0; index < count; index++) {
      if (plan.readUInt32LE(at) !== 0x02014b50) return null;
      const method = plan.readUInt16LE(at + 10);
      const size = plan.readUInt32LE(at + 20);
      const nameLength = plan.readUInt16LE(at + 28);
      const name = plan.subarray(at + 46, at + 46 + nameLength).toString();
      if (name === '.terraform.lock.hcl') {
        const local = plan.readUInt32LE(at + 42);
        if (plan.readUInt32LE(local) !== 0x04034b50) return null;
        const start = local + 30 + plan.readUInt16LE(local + 26) + plan.readUInt16LE(local + 28);
        const raw = plan.subarray(start, start + size);
        if (raw.length !== size) return null;
        if (method === 0) return Buffer.from(raw);
        return method === 8 ? inflateRawSync(raw, { maxOutputLength: 1024 * 1024 }) : null;
      }
      at += 46 + nameLength + plan.readUInt16LE(at + 30) + plan.readUInt16LE(at + 32);
    }
    return null;
  } catch {
    return null;
  }
}
