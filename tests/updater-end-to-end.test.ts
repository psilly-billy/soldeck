/**
 * A whole update from the app, with the real pieces joined: in a temporary folder, a small "official" repository
 * holds copies of the real supervisor (scripts/soldeck/launch.mjs and scripts/soldeck/updater/**, with what they
 * import) and a fake start.ts, in two versions whose annotated tags are signed with a throwaway SSH key that
 * .github/allowed_signers lists. The installed copy is a clone of it on the older version, with a file:// origin.
 * Then the real launch.mjs runs (as `pnpm start` would) and the fake start.ts of the older version asks for the
 * update the way update-request.ts does: real git fetch of the tag, real signature check with ssh-keygen, the
 * real prefetch, the handoff; the real supervisor swaps the checkout with real git, installs, starts the new
 * start.ts, which answers ready, and the update ends `done` with the copy on the new commit.
 *
 * What is not real, and why:
 * - start.ts is a few lines of plain JavaScript speaking the supervisor's protocol (the real one needs the
 *   database, the web build and everything else of Soldeck). It calls the real prepareRelease and prefetchPackages.
 * - pnpm is a fake (a Node script named by npm_execpath, as `pnpm start` sets it): a real `pnpm install` needs the
 *   network or a filled store, and pnpm itself on the computer (and its version), which a test cannot count on.
 *   The fake records how it was called and marks node_modules with the version it installed.
 * - `node --import tsx` loads a tiny stand-in for tsx in node_modules (untracked, as node_modules is), which only
 *   lets Node load the .ts file as JavaScript.
 *
 * tests/updater-git.test.ts covers each refusal of a release one by one, and tests/updater-flow.test.ts every
 * failure path of the supervisor with git replaced; this test is about the pieces working together.
 */
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { RELEASE_PRINCIPAL } from '../scripts/soldeck/updater/git-release.mjs';
import { killTree } from '../scripts/soldeck/updater/install.mjs';
import { prefetchDir } from '../scripts/soldeck/updater/prefetch.mjs';
import { readState } from '../scripts/soldeck/updater/state.mjs';
import { GitWorld, skipReason as sshSkipReason, sshKeygen } from './updater-git-fixture';

const ROOT = join(__dirname, '..');
const FROM = '0.1.0-alpha.1';
const TO = '0.1.0-alpha.2';

const gitMissing = spawnSync('git', ['--version'], { windowsHide: true }).status !== 0;
const skipReason = gitMissing ? 'git is not installed on this computer' : sshSkipReason;

/** The fake start.ts: the old version asks for the update as update-request.ts does; the new one answers ready. */
const FAKE_START = `
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareRelease } from './updater/git-release.mjs';
import { prefetchPackages } from './updater/prefetch.mjs';
import { nextStep, writeState } from './updater/state.mjs';

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const version = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')).version;
const target = process.env.SOLDECK_UPDATE_TARGET;
const report = entry => appendFileSync(process.env.E2E_REPORT, JSON.stringify(entry) + '\\n');
const send = message => new Promise(done => process.send(message, () => done()));

if (target) {
  const marker = join(rootDir, 'node_modules', '.installed-version');
  report({ run: 'new', version, target, installed: existsSync(marker) ? readFileSync(marker, 'utf8') : null });
  process.on('message', async message => {
    if (message?.type !== 'port-free') return;
    await send({ type: 'ready', version });
    process.exit(0);
  });
  process.send({ type: 'committed', willMigrate: false });
} else {
  report({ run: 'old', version });
  const now = () => new Date().toISOString();
  let record = { id: 'e2e', phase: 'requested', from: version, to: process.env.E2E_TO, startedAt: now(), updatedAt: now() };
  const step = event => {
    record = nextStep(record, { at: now(), ...event });
    writeState(rootDir, record);
  };
  writeState(rootDir, record);
  step({ type: 'ok' });
  let release;
  try {
    release = await prepareRelease({ rootDir, version: record.to, current: version, remote: process.env.E2E_REMOTE, sshKeygen: process.env.E2E_SSH_KEYGEN });
  } catch (error) {
    step({ type: 'fail', message: error.message });
    report({ run: 'old', refused: error.code ?? String(error) });
    process.exit(0);
  }
  const prefetched = await prefetchPackages({ rootDir, commit: release.commit });
  report({ run: 'old', prefetched: prefetched.ok });
  step({ type: 'ok', patch: { commit: release.commit, oldHead: release.oldHead, oldBranch: release.oldBranch } });
  step({ type: 'ok' });
  step({ type: 'ok' });
  await send({ type: 'handoff', record, port: Number(process.env.E2E_PORT), keyHash: '', status: { enabled: true, current: version, channel: 'prerelease' } });
  process.exit(75);
}
`;

/** The fake pnpm: records each call; \`install\` marks node_modules with the version in package.json. */
const FAKE_PNPM = `
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const entry = { args, cwd: process.cwd(), nodeEnv: process.env.NODE_ENV ?? null };
if (args[0] === 'fetch') entry.lock = readFileSync('pnpm-lock.yaml', 'utf8');
if (args[0] === 'install') {
  entry.version = JSON.parse(readFileSync('package.json', 'utf8')).version;
  mkdirSync('node_modules', { recursive: true });
  writeFileSync('node_modules/.installed-version', entry.version);
}
appendFileSync(process.env.E2E_PNPM_LOG, JSON.stringify(entry) + '\\n');
`;

/** A stand-in for tsx: Node loads the .ts files as JavaScript (they hold no types). */
const FAKE_TSX = {
  'package.json': '{ "name": "tsx", "type": "module", "exports": "./register.mjs" }\n',
  'register.mjs': "import { register } from 'node:module';\nregister('./hooks.mjs', import.meta.url);\n",
  'hooks.mjs': `import { readFile } from 'node:fs/promises';
export async function load(url, context, next) {
  if (url.startsWith('file:') && url.endsWith('.ts')) return { format: 'module', source: await readFile(new URL(url), 'utf8'), shortCircuit: true };
  return next(url, context);
}
`,
};

/** launch.mjs, every file of updater/, and every file they import (relative imports), relative to the repository. */
function supervisorFiles(): string[] {
  const updater = join(ROOT, 'scripts', 'soldeck', 'updater');
  const pending = [join(ROOT, 'scripts', 'soldeck', 'launch.mjs'), ...readdirSync(updater).filter(name => name.endsWith('.mjs')).map(name => join(updater, name))];
  const seen = new Set<string>();
  while (pending.length) {
    const file = pending.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const match of readFileSync(file, 'utf8').matchAll(/^(?:import|export)\b[^;]*?\bfrom\s+'(\.{1,2}\/[^']+)'/gms)) pending.push(resolve(dirname(file), match[1]!));
  }
  return [...seen].map(file => relative(ROOT, file));
}

async function freePort(): Promise<number> {
  return new Promise(done => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });
}

const canon = (path: string) => (process.platform === 'win32' ? realpathSync.native(path).toLowerCase() : realpathSync.native(path));
const lines = <T>(file: string): T[] => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as T) : []);

let world: GitWorld;
let remoteUrl: string;

/** Writes version `version` of the tree into the maker's folder and commits it. Answers the commit. */
function commitTree(version: string, signers: string): string {
  const maker = world.maker;
  for (const file of supervisorFiles()) {
    mkdirSync(dirname(join(maker, file)), { recursive: true });
    copyFileSync(join(ROOT, file), join(maker, file));
  }
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(maker, file)), { recursive: true });
    writeFileSync(join(maker, file), text);
  };
  write('.gitignore', 'node_modules/\n.local/\napps/web/.next/\n');
  // Files as committed, whatever core.autocrlf the computer's git has (the updater's git reads it; the fixture's not).
  write('.gitattributes', '* -text\n');
  write('.github/allowed_signers', signers);
  write('package.json', `${JSON.stringify({
    name: 'soldeck', version, private: true, type: 'module', packageManager: 'pnpm@11.2.2', engines: { node: '>=22' },
    scripts: { start: 'node scripts/soldeck/launch.mjs' },
  }, null, 2)}\n`);
  write('pnpm-workspace.yaml', 'packages: []\nstoreDir: .local/pnpm-store\n');
  write('pnpm-lock.yaml', `lockfileVersion: '9.0'\n\n# Soldeck ${version}\nimporters:\n  .: {}\n`);
  write('scripts/soldeck/start.ts', `${FAKE_START}\n// Soldeck ${version}\n`);
  world.git(maker, ['add', '-A']);
  world.git(maker, ['commit', '-q', '-m', `Soldeck ${version}`]);
  return world.head(maker);
}

/** The official repository on FROM, the installed clone of it, and the release TO signed with `key`. */
function setUp(releaseKey: string): { before: string; release: string } {
  const signers = `# release keys\n${RELEASE_PRINCIPAL} namespaces="git" ${world.key('a').public}\n`;
  world.git(world.dir, ['init', '-q', '--bare', world.remote]);
  mkdirSync(world.maker);
  world.git(world.maker, ['init', '-q']);
  const before = commitTree(FROM, signers);
  world.git(world.maker, ['remote', 'add', 'origin', world.remote]);
  world.git(world.maker, ['push', '-q', 'origin', 'main']);
  world.tag(FROM, { key: 'a' });
  remoteUrl = pathToFileURL(world.remote).href;
  world.git(world.dir, ['clone', '--quiet', remoteUrl, world.install]);
  for (const [name, text] of Object.entries(FAKE_TSX)) {
    mkdirSync(join(world.install, 'node_modules', 'tsx'), { recursive: true });
    writeFileSync(join(world.install, 'node_modules', 'tsx', name), text);
  }
  writeFileSync(join(world.dir, 'fake-pnpm.mjs'), FAKE_PNPM);
  const release = commitTree(TO, signers);
  world.git(world.maker, ['push', '-q', 'origin', 'main']);
  world.tag(TO, { key: releaseKey });
  return { before, release };
}

/** Runs the installed copy's launch.mjs as `pnpm start` would, until it ends. */
async function pnpmStart(): Promise<{ code: number | null; output: string }> {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(GIT_|SOLDECK_|NODE_OPTIONS$|npm_)/i.test(key)) continue;
    env[key] = value;
  }
  Object.assign(env, {
    npm_execpath: join(world.dir, 'fake-pnpm.mjs'), NODE_ENV: 'production',
    E2E_REMOTE: remoteUrl, E2E_SSH_KEYGEN: sshKeygen!, E2E_TO: TO, E2E_PORT: String(await freePort()),
    E2E_REPORT: join(world.dir, 'report.log'), E2E_PNPM_LOG: join(world.dir, 'pnpm.log'),
  });
  const child = spawn(process.execPath, [join(world.install, 'scripts', 'soldeck', 'launch.mjs'), '--no-open'], {
    cwd: world.install, env: env as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    // Its own process group on POSIX, so a stuck run can be ended with everything it started (killTree).
    detached: process.platform !== 'win32',
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  // A stuck run: end the whole tree (start.ts holds the same output pipes, so 'close' alone might never come) and
  // finish on 'exit' shortly after, so the output below is shown instead of a bare test timeout.
  let stuck = false;
  const timer = setTimeout(() => { stuck = true; killTree(child.pid); }, 45_000);
  const code = await new Promise<number | null>(done => {
    child.on('close', exitCode => done(exitCode));
    child.on('exit', exitCode => { if (stuck) setTimeout(() => done(exitCode), 1_000); });
  });
  clearTimeout(timer);
  if (stuck) output += '\n[the update did not finish within 45 s and was ended]';
  return { code, output };
}

const phasesLogged = () => [...readFileSync(join(world.install, '.local', 'logs', 'update.log'), 'utf8').matchAll(/Update e2e: (\w+)/g)].map(match => match[1]);

describe.skipIf(skipReason !== null)(`an update from one signed release to the next, end to end${skipReason ? ` (skipped: ${skipReason})` : ''}`, { timeout: 60_000 }, () => {
  beforeEach(() => {
    world = new GitWorld();
  });

  afterEach(() => world.remove());

  test('the real supervisor takes the copy from v1 to v2: fetched, checked, prefetched, swapped, installed, started, done', async () => {
    const { before, release } = setUp('a');
    expect(world.head()).toBe(before);
    const { code, output } = await pnpmStart();
    expect(code, output).toBe(0);
    expect(readState(world.install), output).toMatchObject({ phase: 'done', from: FROM, to: TO, commit: release, oldHead: before, oldBranch: 'main' });
    expect(phasesLogged()).toEqual(['swapping', 'installing', 'starting_new', 'committed', 'verifying', 'done']);
    // The copy is on the release, on its branch, with nothing changed by hand.
    expect(world.head()).toBe(release);
    expect(world.git(world.install, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');
    expect(world.git(world.install, ['status', '--porcelain', '--untracked-files=no'])).toBe('');
    expect(readFileSync(join(world.install, 'scripts', 'soldeck', 'start.ts'), 'utf8')).toContain(`// Soldeck ${TO}`);
    // The old start.ts prepared it; the new one, after the install of its own package.json, answered ready.
    expect(lines(join(world.dir, 'report.log'))).toEqual([
      { run: 'old', version: FROM },
      { run: 'old', prefetched: true },
      { run: 'new', version: TO, target: TO, installed: TO },
    ]);
    // pnpm: first fetch, while the app ran, of the release's lockfile into the store of this copy; then the install.
    const calls = lines<{ args: string[]; cwd: string; nodeEnv: string | null; lock?: string; version?: string }>(join(world.dir, 'pnpm.log'));
    expect(calls.map(call => call.args[0])).toEqual(['fetch', 'install']);
    const [fetch, install] = calls as [typeof calls[0], typeof calls[0]];
    expect(fetch.lock).toContain(`# Soldeck ${TO}`);
    expect(basename(fetch.cwd)).toBe('prefetch');
    expect(fetch.args[1]).toBe('--ignore-scripts');
    const storeDir = fetch.args[2]!.replace(/^--store-dir=/, '');
    expect(basename(storeDir)).toBe('pnpm-store');
    expect(canon(dirname(storeDir))).toBe(canon(join(world.install, '.local')));
    expect(install.args).toEqual(['install', '--frozen-lockfile', '--config.confirm-modules-purge=false']);
    expect(canon(install.cwd)).toBe(canon(world.install));
    expect(install.version).toBe(TO);
    expect(calls.every(call => call.nodeEnv === null)).toBe(true);
    expect(existsSync(prefetchDir(world.install))).toBe(false);
  });

  test('a release tag signed by a key the copy does not list is refused: nothing installed, the copy unchanged', async () => {
    const { before } = setUp('stranger');
    const { code, output } = await pnpmStart();
    expect(code, output).toBe(0);
    expect(readState(world.install)).toMatchObject({ phase: 'failed_before_stop', message: expect.stringContaining('not signed by a Soldeck release key') });
    expect(lines(join(world.dir, 'report.log'))).toEqual([{ run: 'old', version: FROM }, { run: 'old', refused: 'bad_signature' }]);
    expect(world.head()).toBe(before);
    expect(world.git(world.install, ['status', '--porcelain', '--untracked-files=no'])).toBe('');
    expect(readFileSync(join(world.install, 'scripts', 'soldeck', 'start.ts'), 'utf8')).toContain(`// Soldeck ${FROM}`);
    expect(lines(join(world.dir, 'pnpm.log'))).toEqual([]);
  });
});
