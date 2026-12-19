// When `pnpm start` builds the web app first: when there is no production build, or the build was made from
// other files than the ones in this folder now.
//
// After a successful build, `pnpm start` writes a fingerprint of everything the build is made from next to it
// (apps/web/.next/soldeck-build.json). Each start compares that with a fingerprint of the files as they are now:
// the web app's source, the packages it includes, the workspace settings, the lockfile and the
// dependencies pnpm really installed (node_modules/.pnpm/lock.yaml), and the Node.js major version. Contents are
// compared, not dates or git commits: a pulled update, an edited file, a `pnpm install` and a download without
// git are all seen, and a `git checkout` that only touches dates is not.
//
// Not part of the fingerprint: settings files (.env*: Next.js reads them when the server starts, not when it
// builds), files Next.js or tools write themselves (next-env.d.ts, AGENTS.md, *.tsbuildinfo), and files the
// operating system or an editor leaves in any folder (.DS_Store, Thumbs.db, desktop.ini, backups and swap files:
// JUNK_FILE). No code imports those, so leaving them out never serves a stale build; counting them would make
// the next start build for one to three minutes for nothing.
//
// Two `pnpm start` from one folder: each start notes its process in .local/starts while it runs. A start that
// has to build refuses while another start from this folder is still running (building or serving), because
// `next build` empties the folder the other one serves from (otherRunningStarts).
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Raise when what goes into the fingerprint changes, so every install builds once more. */
export const BUILD_FINGERPRINT_FORMAT = 1;
/** Written into apps/web/.next after a successful build (`next build` empties that folder when it starts). */
export const BUILD_STAMP_FILE = 'soldeck-build.json';

/**
 * Folders the production build is made from: the web app and the packages it imports. Not the worker: the web
 * app may not import it (eslint.config.mjs, soldeck/import-boundaries), and the worker runs from its source
 * files (tsx), so a change only the worker uses needs no build.
 */
export const BUILD_SOURCE_DIRS = ['apps/web', 'packages'] as const;
/** Single files the build depends on. A missing one counts as missing, not as an error. */
export const BUILD_SOURCE_FILES = [
  'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.json', 'node_modules/.pnpm/lock.yaml',
] as const;

const SKIPPED_FOLDERS = new Set(['node_modules', '.next', '.turbo', 'coverage', 'dist']);
const SKIPPED_FILES = new Set(['next-env.d.ts', 'AGENTS.md']);

/**
 * Files the operating system or an editor writes next to source files: Finder's and Explorer's folder
 * settings, merge and patch leftovers, backups, swap and lock files of vim and Emacs.
 */
export const JUNK_FILE = /^(?:\.DS_Store|\._.*|Thumbs\.db|ehthumbs\.db|desktop\.ini|\.#.*|#.*#|\..*\.sw[a-p])$|(?:~|\.orig|\.rej|\.bak|\.swp|\.swo)$/i;

function skippedFile(name: string): boolean {
  return SKIPPED_FILES.has(name) || name.startsWith('.env') || name.endsWith('.tsbuildinfo') || JUNK_FILE.test(name);
}

export function webAppDir(rootDir: string): string {
  return join(rootDir, 'apps', 'web');
}

export function buildStampPath(rootDir: string): string {
  return join(webAppDir(rootDir), '.next', BUILD_STAMP_FILE);
}

/** Where the output of the last build is kept (`.local` is ignored by git). */
export function buildLogPath(rootDir: string): string {
  return join(rootDir, '.local', 'logs', 'web-build.log');
}

/** Every file the fingerprint reads, as sorted paths relative to `rootDir` with `/` separators. */
export function buildInputs(rootDir: string): string[] {
  const found: string[] = [];
  const walk = (relative: string) => {
    let entries;
    try {
      entries = readdirSync(join(rootDir, relative), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIPPED_FOLDERS.has(entry.name) && !entry.name.startsWith('.')) walk(path);
      } else if (entry.isFile() && !skippedFile(entry.name)) {
        found.push(path);
      }
    }
  };
  for (const dir of BUILD_SOURCE_DIRS) walk(dir);
  for (const file of BUILD_SOURCE_FILES) if (existsSync(join(rootDir, file))) found.push(file);
  return found.sort();
}

/** A fingerprint of everything the production build is made from. */
export function sourceFingerprint(rootDir: string, nodeVersion: string = process.versions.node): string {
  const hash = createHash('sha256');
  hash.update(`format ${BUILD_FINGERPRINT_FORMAT}\nnode ${nodeVersion.split('.')[0]}\n`);
  for (const path of buildInputs(rootDir)) {
    hash.update(path);
    hash.update('\0');
    hash.update(createHash('sha256').update(readFileSync(join(rootDir, path))).digest('hex'));
    hash.update('\n');
  }
  return hash.digest('hex');
}

export type BuildState =
  | { needed: false }
  /** `none`: there is no production build. `changed`: the build was made from other files (or by an older Soldeck). */
  | { needed: true; reason: 'none' | 'changed' };

/** Whether `pnpm start` must build before it serves, given the fingerprint of the files now. */
export function buildState(rootDir: string, fingerprint: string): BuildState {
  if (!existsSync(join(webAppDir(rootDir), '.next', 'BUILD_ID'))) return { needed: true, reason: 'none' };
  try {
    const stamp = JSON.parse(readFileSync(buildStampPath(rootDir), 'utf8')) as { fingerprint?: unknown };
    if (stamp.fingerprint === fingerprint) return { needed: false };
  } catch {
    // No stamp: a build made by hand or by an older Soldeck. It is not known what it was made from.
  }
  return { needed: true, reason: 'changed' };
}

/**
 * The line `pnpm start` prints before it builds, with the reason when it is known. `updateTarget`: the version an
 * in-app update is starting. `builtBefore`: this folder has a build log, so it was built before (an update moves
 * the build aside, and a person may delete it).
 */
export function buildStartLine(reason: 'none' | 'changed', shownLog: string, { updateTarget, builtBefore }: {
  updateTarget: string | null; builtBefore: boolean;
}): string {
  const time = `This takes one to three minutes. Output: ${shownLog}`;
  if (updateTarget) return `Building Soldeck ${updateTarget} after the update. ${time}`;
  if (reason === 'changed') return `Soldeck's files changed since it was last built (an update, an edit or pnpm install): building it again. ${time}`;
  if (builtBefore) return `Building Soldeck: its last build is not there any more. ${time}`;
  return `Building Soldeck for its first start. This takes one to three minutes; later starts skip it. Output: ${shownLog}`;
}

/** Records that the build in apps/web/.next was made from the files with this fingerprint. */
export function writeBuildStamp(rootDir: string, fingerprint: string, now: Date = new Date()): void {
  writeFileSync(buildStampPath(rootDir), `${JSON.stringify({ fingerprint, builtAt: now.toISOString() }, null, 2)}\n`);
}

/** The last `count` lines of the build log that say something, for the message when a build fails. */
export function lastLines(text: string, count = 25): string[] {
  return text.split(/\r?\n/).map(line => line.trimEnd()).filter(Boolean).slice(-count);
}

/** Where each running `pnpm start` of this folder notes its process id. */
export function startsDir(rootDir: string): string {
  return join(rootDir, '.local', 'starts');
}

/** Notes that the `pnpm start` with this process id runs from this folder. Returns the undo. */
export function noteRunningStart(rootDir: string, pid: number = process.pid): () => void {
  const dir = startsDir(rootDir);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, String(pid));
  writeFileSync(file, `${new Date().toISOString()}
`);
  return () => {
    try { unlinkSync(file); } catch { /* gone already */ }
  };
}

/** True when a process with this id exists (EPERM: it exists, as another user's). */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * The process ids of the other `pnpm start` of this folder that still run. A note whose process is gone
 * (a start that was killed) is removed.
 */
export function otherRunningStarts(rootDir: string, pid: number = process.pid, alive: (pid: number) => boolean = processAlive): number[] {
  let names: string[];
  try {
    names = readdirSync(startsDir(rootDir));
  } catch {
    return [];
  }
  const running: number[] = [];
  for (const name of names) {
    const other = Number(name);
    if (!/^[1-9][0-9]*$/.test(name) || other === pid) continue;
    if (alive(other)) {
      running.push(other);
    } else {
      try { unlinkSync(join(startsDir(rootDir), name)); } catch { /* gone already */ }
    }
  }
  return running.sort((a, b) => a - b);
}
