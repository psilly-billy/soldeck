// What kind of copy of Soldeck this folder is, for the update check's "can this copy be updated" sentence:
// - git-official: a git clone whose `origin` is the official repository (github.com/psilly-billy/soldeck);
// - git-fork: a git clone of anything else (a fork, a mirror), or one whose details git could not give;
// - archive: no `.git` here (a downloaded source archive).
// Read-only. git runs without a shell, without prompts (GIT_TERMINAL_PROMPT=0), without the file-system
// monitor or optional locks, and with a short timeout, so a broken or slow git never holds anything up.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export type InstallKind = 'git-official' | 'git-fork' | 'archive';

export interface InstallInfo {
  kind: InstallKind;
  /** Tracked files have changes (untracked files do not count). False for an archive. */
  dirty: boolean;
  /** The tracked files with changes, at most the first 20 (absent when there are none or they were not listed). */
  changed?: string[];
  /** The branch checked out; null when HEAD is detached, or for an archive. */
  branch: string | null;
  /** The commit checked out; null for an archive. */
  head: string | null;
  /** `remote.origin.url` as configured; null when there is none, or for an archive. */
  origin: string | null;
  /** Set when git could not be run or could not answer: the details above are then unknown. */
  gitError?: string;
}

/** Runs git with these arguments in `cwd` and answers its output, or throws. Tests pass their own. */
export type GitRunner = (args: string[], cwd: string) => Promise<string>;

const GIT_TIMEOUT_MS = 5_000;

/** The official repository, over https (optionally with a user name) or ssh, with or without `.git`. */
const OFFICIAL_ORIGIN = /^(?:https:\/\/(?:[^@/\s]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com(?::22)?\/)psilly-billy\/soldeck(?:\.git)?\/?$/i;

export function isOfficialOrigin(url: string | null | undefined): boolean {
  return typeof url === 'string' && OFFICIAL_ORIGIN.test(url.trim());
}

/** The real git: no shell, no prompt, no fsmonitor or optional locks, a short timeout. */
export const systemGit: GitRunner = (args, cwd) => new Promise((resolve, reject) => {
  execFile('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd,
    shell: false,
    timeout: GIT_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
  }, (error, stdout) => {
    if (error) reject(error);
    else resolve(String(stdout));
  });
});

/** git's answer, or null when it exits non-zero (no such config key, detached HEAD). */
async function optional(git: GitRunner, args: string[], cwd: string): Promise<string | null> {
  try {
    return (await git(args, cwd)).trim() || null;
  } catch (error) {
    // Not found, or did not answer in time: those are not "no value" but "git could not be asked".
    const code = (error as NodeJS.ErrnoException & { killed?: boolean }).code;
    if (code === 'ENOENT' || (error as { killed?: boolean }).killed) throw error;
    return null;
  }
}

function firstLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.split(/\r?\n/)[0]!.slice(0, 200);
}

export async function inspectInstall(rootDir: string, git: GitRunner = systemGit): Promise<InstallInfo> {
  if (!existsSync(join(rootDir, '.git'))) return { kind: 'archive', dirty: false, branch: null, head: null, origin: null };
  try {
    const head = (await git(['rev-parse', '--verify', 'HEAD'], rootDir)).trim() || null;
    const [branch, origin, status] = await Promise.all([
      optional(git, ['symbolic-ref', '--short', '-q', 'HEAD'], rootDir),
      optional(git, ['config', '--get', 'remote.origin.url'], rootDir),
      git(['status', '--porcelain', '--untracked-files=no'], rootDir),
    ]);
    const changed = status.split(/\r?\n/).map(line => line.slice(3).trim()).filter(Boolean).slice(0, 20);
    return {
      kind: isOfficialOrigin(origin) ? 'git-official' : 'git-fork', dirty: status.trim().length > 0, branch, head, origin,
      ...(changed.length ? { changed } : {}),
    };
  } catch (error) {
    return { kind: 'git-fork', dirty: false, branch: null, head: null, origin: null, gitError: firstLine(error) };
  }
}

/**
 * Why this copy itself cannot be updated from the app, in one plain sentence; null when it can (an official clone
 * with no change to a tracked file). How Soldeck was started, and the release, are checked elsewhere
 * (update-check.ts `canUpdateFrom`).
 */
export function updateRefusalReason(install: InstallInfo): string | null {
  if (install.kind === 'archive') {
    return 'This copy of Soldeck was not cloned with git (it has no .git folder), so it cannot be updated in place. '
      + 'Download the new release and follow docs/upgrading.md.';
  }
  if (install.gitError) {
    return `Soldeck could not read this copy's git details (${install.gitError}). Follow docs/upgrading.md to update it.`;
  }
  if (install.kind === 'git-fork') {
    return 'This copy was cloned from somewhere other than github.com/psilly-billy/soldeck (a fork or a mirror), '
      + 'so Soldeck does not update it. Bring the new release into that repository, or follow docs/upgrading.md.';
  }
  if (install.dirty) {
    const files = install.changed?.length ? ` (${install.changed.slice(0, 10).join(', ')}${install.changed.length > 10 ? ', ...' : ''})` : '';
    return `Files of Soldeck in this folder were changed${files}. Undo or commit those changes to update from the app, or follow docs/upgrading.md.`;
  }
  return null;
}
