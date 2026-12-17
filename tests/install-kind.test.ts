import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { inspectInstall, isOfficialOrigin, updateRefusalReason, type GitRunner } from '../scripts/soldeck/install-kind';

let dir: string;
const git = (...args: string[]) => execFileSync('git', args, {
  cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, windowsHide: true,
}).trim();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'soldeck-install-kind-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function makeRepository() {
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(dir, 'package.json'), '{"version":"0.1.0"}\n');
  git('add', '.');
  git('commit', '-q', '-m', 'first');
}

describe('the official repository', () => {
  test('is recognised over https and ssh, with or without .git', () => {
    for (const url of [
      'https://github.com/psilly-billy/soldeck', 'https://github.com/psilly-billy/soldeck.git', 'https://github.com/psilly-billy/soldeck/',
      'https://someone@github.com/psilly-billy/soldeck.git', 'git@github.com:psilly-billy/soldeck.git', 'git@github.com:psilly-billy/soldeck',
      'ssh://git@github.com/psilly-billy/soldeck.git', 'ssh://git@github.com:22/psilly-billy/soldeck', 'https://GitHub.com/Psilly-Billy/Soldeck.git',
    ]) expect(isOfficialOrigin(url), url).toBe(true);
    for (const url of [
      'https://github.com/someone/soldeck.git', 'https://github.com/psilly-billy/soldeck-fork', 'https://gitlab.com/psilly-billy/soldeck',
      'https://github.com.evil.example/psilly-billy/soldeck', 'http://github.com/psilly-billy/soldeck', 'git@evil.example:psilly-billy/soldeck',
      'https://github.com/psilly-billy/soldeck/../other', '/home/me/soldeck', '', null, undefined,
    ]) expect(isOfficialOrigin(url), String(url)).toBe(false);
  });
});

describe('inspecting this copy', () => {
  test('a folder without .git is an archive', async () => {
    expect(await inspectInstall(dir)).toEqual({ kind: 'archive', dirty: false, branch: null, head: null, origin: null });
  });

  test('a clone of the official repository, its branch, commit and changes', async () => {
    makeRepository();
    git('remote', 'add', 'origin', 'https://github.com/psilly-billy/soldeck.git');
    const head = git('rev-parse', 'HEAD');
    expect(await inspectInstall(dir)).toEqual({ kind: 'git-official', dirty: false, branch: 'main', head, origin: 'https://github.com/psilly-billy/soldeck.git' });
    // An untracked file does not count; a change to a tracked one does.
    writeFileSync(join(dir, 'notes.txt'), 'mine');
    expect((await inspectInstall(dir)).dirty).toBe(false);
    writeFileSync(join(dir, 'package.json'), '{"version":"0.2.0"}\n');
    expect((await inspectInstall(dir)).dirty).toBe(true);
  });

  test('a detached HEAD has no branch', async () => {
    makeRepository();
    git('checkout', '-q', '--detach');
    expect(await inspectInstall(dir)).toMatchObject({ kind: 'git-fork', branch: null, origin: null });
  });

  test('a fork is not the official repository', async () => {
    makeRepository();
    git('remote', 'add', 'origin', 'git@github.com:someone/soldeck.git');
    expect(await inspectInstall(dir)).toMatchObject({ kind: 'git-fork', origin: 'git@github.com:someone/soldeck.git' });
  });

  test('git that cannot be run is said, not guessed at', async () => {
    makeRepository();
    const missing: GitRunner = () => Promise.reject(Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }));
    const info = await inspectInstall(dir, missing);
    expect(info).toMatchObject({ kind: 'git-fork', gitError: 'spawn git ENOENT' });
    expect(updateRefusalReason(info)).toMatch(/could not read this copy's git details \(spawn git ENOENT\)/);
  });

  test('git is run without a shell, a prompt or the file-system monitor', async () => {
    makeRepository();
    const calls: string[][] = [];
    const recording: GitRunner = async args => { calls.push(args); return args[0] === 'status' ? '' : 'x'; };
    await inspectInstall(dir, recording);
    expect(calls.map(args => args[0]).sort()).toEqual(['config', 'rev-parse', 'status', 'symbolic-ref']);
    const source = (await import('node:fs')).readFileSync(join(__dirname, '..', 'scripts', 'soldeck', 'install-kind.ts'), 'utf8');
    expect(source).toContain("shell: false");
    expect(source).toContain("GIT_TERMINAL_PROMPT: '0'");
    expect(source).toContain("'core.fsmonitor=false'");
  });
});
