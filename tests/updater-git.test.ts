/**
 * The updater fetches and checks a release with real git and real ssh-keygen, against a local "official" repository
 * (tests/updater-git-fixture.ts): only an annotated tag named as asked, signed by a key listed for the release
 * principal in the installed copy's .github/allowed_signers, that is a fast-forward of a clean official clone and
 * holds the version asked for, newer than the installed one, is accepted. Then the checkout moves to it, and back.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import {
  applyRelease, hardenedGitConfig, parseTag, prepareRelease, ReleaseError, restoreCheckout, UPDATE_REF_PREFIX,
} from '../scripts/soldeck/updater/git-release.mjs';
import { GitWorld, skipReason, sshKeygen } from './updater-git-fixture';

const CURRENT = '0.1.0-alpha.1';
let template: GitWorld;
let world: GitWorld;

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ReleaseError) return error.code;
    throw error;
  }
  throw new Error('It was accepted.');
}

const prepare = (version: string, extra: Partial<Parameters<typeof prepareRelease>[0]> = {}) => prepareRelease({
  rootDir: world.install, version, current: CURRENT, remote: world.remote, sshKeygen: sshKeygen!, ...extra,
});

// Each test starts git and ssh-keygen: generate the SSH keys and base repositories once, then copy
// them per test so mutations never leak between tests.
describe.skipIf(skipReason !== null)(`releases fetched with git and checked with ssh-keygen${skipReason ? ` (skipped: ${skipReason})` : ''}`, { timeout: 90_000 }, () => {
  beforeAll(() => {
    template = new GitWorld();
    template.setUp(CURRENT);
    template.key('stranger');
  }, 90_000);

  afterAll(() => template?.remove());

  beforeEach(() => {
    world = GitWorld.cloneFrom(template);
  }, 90_000);

  afterEach(() => world.remove());

  test('a signed release that follows this copy is accepted, put in place on the branch, and put back', async () => {
    const before = world.head();
    const commit = world.release('0.1.0-alpha.2', { key: 'a' });
    const lines: string[] = [];
    const release = await prepare('0.1.0-alpha.2', { log: line => lines.push(line) });
    expect(release).toEqual({ version: '0.1.0-alpha.2', tagName: 'v0.1.0-alpha.2', ref: `${UPDATE_REF_PREFIX}v0.1.0-alpha.2`, commit, oldHead: before, oldBranch: 'main' });
    expect(world.git(world.install, ['rev-parse', `${UPDATE_REF_PREFIX}v0.1.0-alpha.2^{commit}`])).toBe(commit);
    // Fetched into its own namespace only: no tag of the release is created in this copy.
    expect(world.git(world.install, ['tag', '--list'])).not.toContain('v0.1.0-alpha.2');
    expect(lines.join('\n')).toContain('is signed by a Soldeck release key');
    await applyRelease({ rootDir: world.install, commit, oldHead: before, oldBranch: 'main', version: '0.1.0-alpha.2' });
    expect(world.head()).toBe(commit);
    expect(world.git(world.install, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');
    await restoreCheckout({ rootDir: world.install, oldHead: before, oldBranch: 'main' });
    expect(world.head()).toBe(before);
    expect(world.git(world.install, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');
  });

  test('the supervisor checks again that the fetched tag leads to the commit checked, before it changes anything', async () => {
    const before = world.head();
    const commit = world.release('0.1.0-alpha.2', { key: 'a' });
    await prepare('0.1.0-alpha.2');
    // The tag fetched into this copy now leads elsewhere (the checked commit's parent).
    world.git(world.install, ['update-ref', `${UPDATE_REF_PREFIX}v0.1.0-alpha.2`, before]);
    expect(await refusal(applyRelease({ rootDir: world.install, commit, oldHead: before, oldBranch: 'main', version: '0.1.0-alpha.2' }))).toBe('release_changed');
    expect(world.head()).toBe(before);
  });

  test('a detached checkout is moved with checkout --detach, and stays detached', async () => {
    const before = world.head();
    world.git(world.install, ['checkout', '-q', '--detach', before]);
    const commit = world.release('0.1.0-alpha.2', { key: 'a' });
    const prepared = await prepare('0.1.0-alpha.2');
    expect(prepared.oldBranch).toBeNull();
    await applyRelease({ rootDir: world.install, commit, oldHead: before, oldBranch: null });
    expect(world.head()).toBe(commit);
    expect(world.git(world.install, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('HEAD');
    await restoreCheckout({ rootDir: world.install, oldHead: before, oldBranch: null });
    expect(world.head()).toBe(before);
  });

  test('an unsigned annotated tag is refused', async () => {
    world.release('0.1.0-alpha.2', {});
    expect(await refusal(prepare('0.1.0-alpha.2'))).toBe('unsigned');
  });

  test('a lightweight tag is refused', async () => {
    world.release('0.1.0-alpha.2', { lightweight: true });
    expect(await refusal(prepare('0.1.0-alpha.2'))).toBe('not_annotated');
  });

  test('a tag signed with a key that is not listed is refused', async () => {
    world.release('0.1.0-alpha.2', { key: 'stranger' });
    expect(await refusal(prepare('0.1.0-alpha.2'))).toBe('bad_signature');
  });

  test('a tag signed with a listed key, but listed under another principal, is refused (git verify-tag alone accepts it)', async () => {
    world.release('0.1.0-alpha.2', { key: 'b' });
    expect(await refusal(prepare('0.1.0-alpha.2'))).toBe('bad_signature');
  });

  test('the keys come from the installed copy: a release cannot let in its own key', async () => {
    // The release lists the stranger's key itself; the installed copy does not.
    writeFileSync(join(world.maker, '.github', 'allowed_signers'),
      `soldeck-release@users.noreply.github.com namespaces="git" ${world.key('stranger').public}\n`);
    world.release('0.1.0-alpha.2', { key: 'stranger' });
    expect(await refusal(prepare('0.1.0-alpha.2'))).toBe('bad_signature');
  });

  test('a tag whose own name is not the one asked for is refused', async () => {
    world.release('0.1.0-alpha.9', { key: 'a', pushAs: 'v0.1.0-alpha.5', packageVersion: '0.1.0-alpha.5' });
    expect(await refusal(prepare('0.1.0-alpha.5'))).toBe('tag_name_mismatch');
  });

  test('a release that does not follow this copy is refused', async () => {
    world.git(world.maker, ['checkout', '-q', '--orphan', 'elsewhere']);
    world.release('0.1.0-alpha.2', { key: 'a' });
    expect(await refusal(prepare('0.1.0-alpha.2'))).toBe('not_ancestor');
  });

  test('a copy with a changed tracked file is refused, and the file is named', async () => {
    world.release('0.1.0-alpha.2', { key: 'a' });
    writeFileSync(join(world.install, 'version.txt'), 'edited\n');
    const error = await prepare('0.1.0-alpha.2').catch(caught => caught as ReleaseError);
    expect((error as ReleaseError).code).toBe('dirty');
    expect((error as ReleaseError).message).toContain('version.txt');
  });

  test('a fork (origin is not the official repository) is refused', async () => {
    world.release('0.1.0-alpha.2', { key: 'a' });
    world.git(world.install, ['remote', 'set-url', 'origin', join(world.dir, 'fork.git')]);
    expect(await refusal(prepare('0.1.0-alpha.2'))).toBe('not_official');
  });

  test('a tag whose package.json says another version is refused', async () => {
    world.release('0.1.0-alpha.7', { key: 'a', packageVersion: '0.1.0-alpha.6' });
    expect(await refusal(prepare('0.1.0-alpha.7'))).toBe('version_mismatch');
  });

  test('a version that is not newer than this copy is refused before anything is fetched', async () => {
    expect(await refusal(prepare(CURRENT))).toBe('not_newer');
    expect(await refusal(prepare('0.0.9'))).toBe('not_newer');
    expect(await refusal(prepare('main'))).toBe('bad_version');
    expect(world.git(world.install, ['for-each-ref', UPDATE_REF_PREFIX])).toBe('');
  });

  test('a release that must be installed by hand from this version is refused', async () => {
    world.release('0.2.0', { key: 'a', extra: { soldeck: { minAutoUpdateFrom: '0.1.5' } } });
    expect(await refusal(prepare('0.2.0'))).toBe('min_auto_update');
  });

  test('without ssh-keygen nothing is accepted, and the manual steps are named', async () => {
    world.release('0.1.0-alpha.2', { key: 'a' });
    const error = await prepare('0.1.0-alpha.2', { sshKeygen: join(world.dir, 'no-such-ssh-keygen') }).catch(caught => caught as ReleaseError);
    expect((error as ReleaseError).code).toBe('ssh_keygen_missing');
    expect((error as ReleaseError).message).toContain('docs/upgrading.md');
  });

  test('a release missing from the official repository is a fetch failure, said plainly', async () => {
    expect(await refusal(prepare('0.1.0-alpha.3'))).toBe('fetch_failed');
  });
});

describe('git runs hardened', () => {
  test('https only (file only when a test passes its own repository), no hooks, no fsmonitor, no credential helper', () => {
    const dir = mkdtempSync(join(tmpdir(), 'soldeck-updater-hooks-'));
    const args = hardenedGitConfig(dir);
    expect(args).toEqual(expect.arrayContaining(['protocol.allow=never', 'protocol.https.allow=always', 'core.fsmonitor=false', 'credential.helper=']));
    expect(args.some(arg => arg.startsWith('core.hooksPath='))).toBe(true);
    expect(args).not.toContain('protocol.file.allow=always');
    expect(hardenedGitConfig(dir, { allowFile: true })).toContain('protocol.file.allow=always');
    rmSync(dir, { recursive: true, force: true });
  });

  test('a tag object splits into its payload and its signature at the last signature block', () => {
    const raw = Buffer.from('object abc\ntype commit\ntag v1.0.0\ntagger X <x@example.com> 1 +0000\n\nSoldeck 1.0.0\n-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----\n');
    const tag = parseTag(raw);
    expect(tag).toMatchObject({ object: 'abc', type: 'commit', tag: 'v1.0.0', signatureKind: 'ssh' });
    expect(tag.payload.toString()).toBe('object abc\ntype commit\ntag v1.0.0\ntagger X <x@example.com> 1 +0000\n\nSoldeck 1.0.0\n');
    expect(tag.signature!.toString()).toMatch(/^-----BEGIN SSH SIGNATURE-----/);
    expect(parseTag(Buffer.from('object abc\ntype commit\ntag v1.0.0\n\nno signature\n')).signature).toBeNull();
  });
});
