// Which supervisors (pnpm start, launch.mjs) run from this folder. Each one notes itself in
// `.local/update/supervisors/<pid>.json` with the time its process started, and removes the note when it ends.
// A supervisor that starts and finds an update that did not finish asks here first: when another supervisor of this
// folder is still alive, that one carries the update out (in another terminal), and this one must not touch it.
//
// A process id can be reused once its process has ended, so a note counts only while a process with that id runs,
// started at the time noted, and the computer has not restarted since the note was written (a note from before the
// current boot is always dead). A process that runs but whose start time Windows does not show this user (a
// service) reads as `unreadable`, which never equals a time noted: such a note is dropped. Only when the look
// itself fails does a live process id count as alive: never "recover" an update that may be running.
//
// Each supervisor writes its own note first, then looks at the others: of two starts at the same moment, the one
// whose note is older (then the lower process id) is the one that goes on, so they never both act.
//
// Plain JavaScript with Node's own modules only, like the rest of the supervisor.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { uptime } from 'node:os';
import { join, win32 } from 'node:path';
import { windowsSystemRoot } from '../../../packages/core/src/windows-system-root.mjs';
import { processAlive, updateDir, writeJsonAtomic } from './state.mjs';

export { processAlive };

export const supervisorsDir = dir => join(updateDir(dir), 'supervisors');
/** How far two readings of the boot time may differ and still be the same boot (seconds). */
export const BOOT_TOLERANCE_S = 10;

/** When this computer last started, in seconds since 1970. */
export function bootTime() {
  return Math.round(Date.now() / 1000 - uptime());
}

/**
 * When the process `pid` started, as text that only compares equal for the same process, or null when it cannot be
 * told. Linux: the start time in /proc; macOS and others: `ps -o lstart=`; Windows: the process's start time.
 */
export function processStartTime(pid, platform = process.platform, env = process.env) {
  try {
    if (platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      // After "pid (name) ": the fields from the third on; the start time is the 22nd.
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
    }
    if (platform === 'win32') {
      const powershell = win32.join(windowsSystemRoot(env), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const out = execFileSync(powershell, [
        // A process this user may not look into (a service) has no StartTime here: `unreadable`, not a failure.
        '-NoProfile', '-NonInteractive', '-Command',
        '$p = Get-Process -Id ([int]$env:SOLDECK_OWNER_PID) -ErrorAction Stop; '
          + 'try { $t = $p.StartTime } catch { $t = $null }; if ($t) { $t.ToUniversalTime().Ticks } else { "unreadable" }',
      ], { env: { ...env, SOLDECK_OWNER_PID: String(pid) }, encoding: 'utf8', windowsHide: true, timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'] });
      return out.trim() || null;
    }
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      env: { ...env, LC_ALL: 'C' }, encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.trim() || null;
  } catch {
    return null;
  }
}

/** Whether the note `a` was written before `b` (then the lower process id): the older start goes on. */
export const notedBefore = (a, b) => (a.notedAt ?? 0) < (b.notedAt ?? 0) || ((a.notedAt ?? 0) === (b.notedAt ?? 0) && a.pid < b.pid);

/**
 * The other supervisors of this folder that still run (`[{ pid, notedAt }]`). Notes of ended processes, of reused
 * process ids and from before the current boot are removed. `deps` (tests): alive(pid), startTime(pid), boot().
 */
export function otherLiveSupervisors(dir, { self = process.pid, alive = processAlive, startTime = processStartTime, boot = bootTime } = {}) {
  let names;
  try {
    names = readdirSync(supervisorsDir(dir));
  } catch {
    return [];
  }
  const live = [];
  for (const name of names) {
    const match = /^(\d+)\.json$/.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === self) continue;
    const file = join(supervisorsDir(dir), name);
    let note = {};
    try {
      note = JSON.parse(readFileSync(file, 'utf8')) ?? {};
    } catch {
      // Half written: the times are not known.
    }
    const noted = typeof note.startedAt === 'string' ? note.startedAt : null;
    const before = typeof note.bootAt === 'number' && note.bootAt < boot() - BOOT_TOLERANCE_S;
    const now = !before && alive(pid) ? startTime(pid) : undefined;
    const same = now !== undefined && (noted === null || now === null || noted === now);
    if (same) {
      live.push({ pid, notedAt: typeof note.notedAt === 'number' ? note.notedAt : 0 });
    } else {
      rmSync(file, { force: true });
    }
  }
  return live;
}

/**
 * Notes this supervisor. Answers the note and the function that removes it. Never throws: the note is a help.
 * `now` (tests): when the note is written.
 */
export function noteSupervisor(dir, { pid = process.pid, startTime = processStartTime, boot = bootTime, now = Date.now() } = {}) {
  const file = join(supervisorsDir(dir), `${pid}.json`);
  const note = { pid, startedAt: startTime(pid), bootAt: boot(), notedAt: now };
  try {
    mkdirSync(supervisorsDir(dir), { recursive: true, mode: 0o700 });
    writeJsonAtomic(file, note);
  } catch {
    return { note, forget: () => undefined };
  }
  return { note, forget: () => rmSync(file, { force: true }) };
}

/** The live supervisors of this folder whose note is older than `note`: one of them goes on, not this one. */
export function olderLiveSupervisors(dir, note, deps = {}) {
  return otherLiveSupervisors(dir, { ...deps, self: note.pid }).filter(other => notedBefore(other, note));
}
