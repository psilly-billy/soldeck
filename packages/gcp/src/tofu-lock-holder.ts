/**
 * What this computer knows about a lock on the records that a Soldeck worker on it took
 * (`tofu-state-lock.ts`): which worker process took it, in which start of the computer, and which
 * OpenTofu process ran under it.
 *
 * A worker that is stopped hard (a crash, a power cut, Task Manager, `kill -9`) cannot remove its
 * lock, and an OpenTofu process it started may even keep running after it, with OpenTofu's own lock
 * turned off. So the lock is removed by a later worker only when this computer can prove that
 * nothing of that command still runs (`provablyAbandoned` in `tofu-state-lock.ts`). The proof needs
 * the OpenTofu process number, which is known only after the lock was taken; it is kept here, in a
 * small file per lock in Soldeck's own folder, and removed with the lock.
 *
 * The file is written:
 * - when the lock was taken (`noted`), with no OpenTofu process yet;
 * - right before OpenTofu is started (`starting`): a worker stopped between this and the next write
 *   leaves a lock nobody can prove free, which the user can release in the app. When this write
 *   fails, the earlier record is removed, and when that fails too, OpenTofu is not started: a record
 *   that says "not started yet" never stays while OpenTofu runs;
 * - right after OpenTofu was started, synchronously, with its process number (`running`).
 *
 * Each record names the start of the computer it was written in (`bootId`, from the operating
 * system: Linux's `boot_id`, macOS's boot session, Windows' boot counter). It does not depend on the
 * clock, so a clock that is set or synchronised later cannot make a running worker look as if it ran
 * before a restart.
 *
 * Nothing here is a secret: process numbers, the lock's object name and its generation.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export interface LockHolderRecord {
  /** The lock object, `<prefix>/default.tflock`. */
  key: string;
  /** The generation of the lock object Soldeck created. */
  generation: string;
  /** The worker that took the lock. */
  workerPid: number;
  /** `noted`: OpenTofu not started yet; `starting`: being started; `running`: started, with `tofuPids`. */
  stage: 'noted' | 'starting' | 'running';
  tofuPids: number[];
  /** The start of this computer the record was written in (`currentBootId`); null when the system does not say. */
  bootId: string | null;
  /** The operating system that wrote it (`process.platform`): a worker in WSL shares a folder, not its processes. */
  platform: string;
}

/**
 * The folder of the records: `.local/tofu-lock-holders` in this checkout (ignored by git, like the
 * provider cache), which only this user writes. `SOLDECK_LOCK_HOLDER_DIR` replaces it (tests). Not
 * the shared temporary folder: on Linux any local user may create a folder there first and change a
 * record.
 */
export function lockHolderDirectory(): string {
  return process.env.SOLDECK_LOCK_HOLDER_DIR || join(soldeckFolder(), '.local', 'tofu-lock-holders');
}

/**
 * The Soldeck folder, found from the working folder: the web app and the worker run in apps/<name>,
 * tests and scripts in the folder itself. Not from `import.meta.url`: the web build bundles this
 * file, and the bundler would try to resolve a relative URL as an asset.
 */
function soldeckFolder(here: string = process.cwd()): string {
  for (const candidate of [here, resolve(here, '..', '..')]) {
    if (existsSync(join(candidate, 'pnpm-workspace.yaml'))) return candidate;
  }
  return here;
}

function fileOf(key: string, directory: string) {
  return join(directory, `${createHash('sha256').update(key).digest('hex').slice(0, 40)}.json`);
}

let bootId: string | null | undefined;

/** Reads the start of the computer from the operating system, or null. */
function readBootId(): string | null {
  try {
    if (process.platform === 'linux') return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null;
    if (process.platform === 'darwin') {
      return execFileSync('sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8', timeout: 5_000, windowsHide: true }).trim() || null;
    }
    if (process.platform === 'win32') {
      // Windows counts every start of the computer here (since Windows 8).
      const output = execFileSync('reg', ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Memory Management\\PrefetchParameters',
        '/v', 'BootId'], { encoding: 'utf8', timeout: 5_000, windowsHide: true });
      const match = /BootId\s+REG_DWORD\s+(0x[0-9a-f]+)/i.exec(output);
      return match ? `windows-${Number(match[1])}` : null;
    }
  } catch {
    // Unknown: no restart is ever proven.
  }
  return null;
}

/** The start of this computer as the operating system names it (the same for the whole life of this process), or null. */
export function currentBootId(): string | null {
  if (bootId === undefined) bootId = readBootId();
  return bootId;
}

/**
 * Writes the record of a lock. Returns whether it was written. A record that could not be written
 * leaves the lock unprovable, unless an earlier record of the same lock stays (see the header and
 * `tofu-command.ts`, which removes it then).
 */
export function noteLockHolder(record: Omit<LockHolderRecord, 'bootId' | 'platform'> & Partial<Pick<LockHolderRecord, 'bootId' | 'platform'>>,
  directory = lockHolderDirectory()): boolean {
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(fileOf(record.key, directory), JSON.stringify({
      bootId: currentBootId(), platform: process.platform, ...record,
    } satisfies LockHolderRecord), { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** The record of the lock object `key` with exactly `generation`, or null. */
export function readLockHolder(key: string, generation: string, directory = lockHolderDirectory()): LockHolderRecord | null {
  try {
    const record = JSON.parse(readFileSync(fileOf(key, directory), 'utf8')) as Partial<LockHolderRecord>;
    const pid = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0;
    if (record?.key !== key || record.generation !== generation || !pid(record.workerPid) ||
        !['noted', 'starting', 'running'].includes(record.stage as string) ||
        !Array.isArray(record.tofuPids) || !record.tofuPids.every(pid) ||
        !(record.bootId === null || typeof record.bootId === 'string') || typeof record.platform !== 'string') return null;
    return record as LockHolderRecord;
  } catch {
    return null;
  }
}

/** Removes the record of `key` if it is the one of `generation`. Never throws. */
export function forgetLockHolder(key: string, generation: string, directory = lockHolderDirectory()): void {
  try {
    if (readLockHolder(key, generation, directory)) rmSync(fileOf(key, directory), { force: true });
  } catch {
    // A record left behind names a generation that no lock has any more: it proves nothing.
  }
}

/** Removes whatever record of `key` there is. Returns whether none is left. */
export function removeLockHolder(key: string, directory = lockHolderDirectory()): boolean {
  try {
    rmSync(fileOf(key, directory), { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether a process with this number runs on this computer. A number the system reuses for another
 * program counts as running: the answer can only err towards "still running", never towards
 * removing a lock that is in use.
 */
export function processRuns(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}
