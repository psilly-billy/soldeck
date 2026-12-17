/**
 * The new version's packages are downloaded while the app still runs (scripts/soldeck/updater/prefetch.mjs): the
 * release's lockfile and pnpm settings are read from the release commit with real git into a scratch folder, and a
 * fake pnpm (a small Node script written below) stands in for `pnpm fetch`. It is called there with the store this
 * folder uses, without NODE_ENV=production; a failure, a timeout or a stop is only reported; the scratch folder is
 * always removed and this folder's own files never change.
 */
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { prefetchDir, prefetchPackages, storeDirFrom } from '../scripts/soldeck/updater/prefetch.mjs';
import { updateDir } from '../scripts/soldeck/updater/state.mjs';
import { GitWorld } from './updater-git-fixture';

// What the fake pnpm saw (FAKE_PNPM_OUT), then: exit 0 (ok), exit 1 (fail), or never end (hang).
const FAKE_PNPM = `
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
const files = {};
for (const name of readdirSync('.')) files[name] = readFileSync(name, 'utf8');
writeFileSync(process.env.FAKE_PNPM_OUT, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), nodeEnv: process.env.NODE_ENV ?? null, marker: process.env.FAKE_MARKER ?? null, files }));
const mode = process.env.FAKE_PNPM_MODE;
if (mode === 'hang') setInterval(() => undefined, 1000);
else process.exit(mode === 'fail' ? 1 : 0);
`;

const LOCK = "lockfileVersion: '9.0'\n\nimporters:\n  .: {}\n";
const WORKSPACE = "packages:\n  - apps/*\nstoreDir: .local/pnpm-store # the store\n";

let world: GitWorld;
let root: string;
let commit: string;
let out: string;
let pnpm: { command: string; args: string[] };

const seen = () => JSON.parse(readFileSync(out, 'utf8')) as { args: string[]; cwd: string; nodeEnv: string | null; marker: string | null; files: Record<string, string> };
const env = (mode: string) => ({ ...process.env, NODE_ENV: 'production', FAKE_PNPM_OUT: out, FAKE_PNPM_MODE: mode, FAKE_MARKER: 'passed' });
const canon = (path: string) => (process.platform === 'win32' ? realpathSync.native(path).toLowerCase() : realpathSync.native(path));

/** A commit in `root` with these files (and this folder's own package.json as it was), answered as its id. */
function commitFiles(files: Record<string, string | null>): string {
  for (const [name, text] of Object.entries(files)) {
    if (text === null) {
      world.git(root, ['rm', '-q', '--cached', '--ignore-unmatch', name]);
      rmSync(join(root, name), { force: true });
    } else writeFileSync(join(root, name), text);
  }
  world.git(root, ['add', '-A', '--', ...Object.keys(files).filter(name => files[name] !== null)]);
  world.git(root, ['commit', '-q', '--allow-empty', '-m', 'release']);
  return world.head(root);
}

beforeEach(() => {
  world = new GitWorld();
  root = join(world.dir, 'copy');
  world.git(world.dir, ['init', '-q', root]);
  out = join(world.dir, 'pnpm-saw.json');
  writeFileSync(join(world.dir, 'fake-pnpm.mjs'), FAKE_PNPM);
  pnpm = { command: process.execPath, args: [join(world.dir, 'fake-pnpm.mjs')] };
  commit = commitFiles({ '.gitignore': '.local/\n', 'package.json': '{"name":"soldeck","version":"0.1.0-alpha.2","packageManager":"pnpm@11.2.2"}\n', 'pnpm-lock.yaml': LOCK, 'pnpm-workspace.yaml': WORKSPACE });
  // The checkout itself moves on: what pnpm gets must come from the release commit, not from these files.
  commitFiles({ 'pnpm-lock.yaml': 'not the release\n' });
});

afterEach(() => world.remove());

describe('downloading the new version\'s packages ahead', { timeout: 30_000 }, () => {
  test('pnpm fetch runs in the scratch folder with the release\'s files, the store of this folder, and installEnv', async () => {
    const lines: string[] = [];
    const result = await prefetchPackages({ rootDir: root, commit, pnpm, env: env('ok'), log: line => lines.push(line) });
    expect(result).toEqual({ ok: true, code: 0 });
    const saw = seen();
    expect(saw.args).toEqual(['fetch', '--ignore-scripts', `--store-dir=${resolve(root, '.local/pnpm-store')}`]);
    expect(basename(saw.cwd)).toBe('prefetch');
    expect(canon(dirname(saw.cwd))).toBe(canon(updateDir(root)));
    expect(saw.files).toEqual({
      'package.json': '{"name":"soldeck","version":"0.1.0-alpha.2","packageManager":"pnpm@11.2.2"}\n', 'pnpm-lock.yaml': LOCK, 'pnpm-workspace.yaml': WORKSPACE,
    });
    // NODE_ENV=production would leave the devDependencies out; the rest of the environment is passed on.
    expect(saw.nodeEnv).toBeNull();
    expect(saw.marker).toBe('passed');
    expect(existsSync(prefetchDir(root))).toBe(false);
    expect(readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8')).toBe('not the release\n');
    expect(world.git(root, ['status', '--porcelain'])).toBe('');
    expect(readFileSync(join(root, '.local', 'logs', 'update.log'), 'utf8')).toMatch(/pnpm fetch --ignore-scripts --store-dir=.*\n.*pnpm fetch: done/);
    expect(lines.join('\n')).toContain('were downloaded while Soldeck ran');
  });

  test('a release without pnpm-workspace.yaml gets an empty one (its own workspace), and its .npmrc is used', async () => {
    const other = commitFiles({ 'pnpm-workspace.yaml': null, '.npmrc': 'registry=https://registry.example.com/\n', 'pnpm-lock.yaml': LOCK });
    expect((await prefetchPackages({ rootDir: root, commit: other, pnpm, env: env('ok') })).ok).toBe(true);
    const saw = seen();
    expect(saw.args).toEqual(['fetch', '--ignore-scripts']);
    expect(saw.files['pnpm-workspace.yaml']).toBe('');
    expect(saw.files['.npmrc']).toBe('registry=https://registry.example.com/\n');
  });

  test('a failing pnpm fetch is reported, not thrown, and the scratch folder is removed', async () => {
    const lines: string[] = [];
    const result = await prefetchPackages({ rootDir: root, commit, pnpm, env: env('fail'), log: line => lines.push(line) });
    expect(result).toMatchObject({ ok: false, code: 1 });
    expect(lines.join('\n')).toContain('the install after the stop downloads them');
    expect(existsSync(prefetchDir(root))).toBe(false);
  });

  test('a stop (the update was cancelled) ends pnpm fetch at once, and the scratch folder is removed', async () => {
    const stop = new AbortController();
    const running = prefetchPackages({ rootDir: root, commit, pnpm, env: env('hang'), signal: stop.signal });
    for (let waited = 0; !existsSync(out) && waited < 15_000; waited += 50) await new Promise(done => setTimeout(done, 50));
    expect(existsSync(out)).toBe(true);
    stop.abort();
    expect(await running).toEqual({ ok: false, code: null, detail: 'it was stopped' });
    expect(existsSync(prefetchDir(root))).toBe(false);
  });

  test('one that takes too long is given up', async () => {
    const result = await prefetchPackages({ rootDir: root, commit, pnpm, env: env('hang'), timeoutMs: 1_500 });
    expect(result).toMatchObject({ ok: false, detail: expect.stringContaining('did not finish') });
    expect(existsSync(prefetchDir(root))).toBe(false);
  });

  test('nothing runs without pnpm, a release commit, or a lockfile at the release', async () => {
    expect(await prefetchPackages({ rootDir: root, commit, pnpm: null, env: env('ok') })).toMatchObject({ ok: false, detail: 'pnpm was not found' });
    expect(await prefetchPackages({ rootDir: root, commit: 'HEAD', pnpm, env: env('ok') })).toMatchObject({ ok: false, detail: 'no release commit' });
    const bare = commitFiles({ 'pnpm-lock.yaml': null });
    expect(await prefetchPackages({ rootDir: root, commit: bare, pnpm, env: env('ok') })).toMatchObject({ ok: false, detail: 'the release has no pnpm-lock.yaml' });
    expect(existsSync(out)).toBe(false);
    expect(existsSync(prefetchDir(root))).toBe(false);
  });
});

describe('the store folder a release names', () => {
  test('relative to this folder, absolute as it is, and left to pnpm when it expands it', () => {
    const base = resolve('/soldeck');
    expect(storeDirFrom('packages:\n  - apps/*\nstoreDir: .local/pnpm-store\n', base)).toBe(resolve(base, '.local/pnpm-store'));
    expect(storeDirFrom('storeDir: "../store" # shared\r\n', base)).toBe(resolve(base, '../store'));
    expect(storeDirFrom(`storeDir: ${resolve('/elsewhere/store')}\n`, base)).toBe(resolve('/elsewhere/store'));
    expect(storeDirFrom('storeDir: ~/store\n', base)).toBeNull();
    expect(storeDirFrom('  storeDir: nested\n', base)).toBeNull();
    expect(storeDirFrom('packages: []\n', base)).toBeNull();
    expect(storeDirFrom(undefined, base)).toBeNull();
  });
});
