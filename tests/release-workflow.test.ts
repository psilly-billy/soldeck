import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { changelogSection, releaseNotes } from '../scripts/soldeck/changelog-section.mjs';
import { isReleaseVersion } from '../scripts/soldeck/release-version.mjs';
import { parseReleaseVersion } from '../packages/core/src/release-version';
import { minAutoUpdateFrom } from '../scripts/soldeck/update-check';

const root = join(__dirname, '..');
const CHANGELOG = [
  '# Changelog', '', '## Unreleased', '', '- Next thing.', '',
  '## 0.2.0-alpha.1 — 2027-01-10', '', '- Alpha of 0.2.0.', '',
  '## 0.2.0 — 2027-02-01', '', '### Added', '', '- A thing.', '- Another.', '',
  '## 0.1.0', '', '- First.', '', '## 0.0.9', '',
].join('\r\n');

describe('the changelog section of a version', () => {
  test('is the text under its heading, with or without a date, up to the next version', () => {
    expect(changelogSection(CHANGELOG, '0.2.0')).toBe('### Added\n\n- A thing.\n- Another.');
    expect(changelogSection(CHANGELOG, '0.2.0-alpha.1')).toBe('- Alpha of 0.2.0.');
    expect(changelogSection(CHANGELOG, '0.1.0')).toBe('- First.');
  });

  test('a version without a heading of its own has none, and an empty one is empty', () => {
    expect(changelogSection(CHANGELOG, '0.2')).toBeNull();
    expect(changelogSection(CHANGELOG, '9.9.9')).toBeNull();
    expect(changelogSection(CHANGELOG, '0.0.9')).toBe('');
  });

  test('the command prints it, and refuses a missing or empty section', () => {
    const dir = mkdtempSync(join(tmpdir(), 'soldeck-changelog-'));
    try {
      const file = join(dir, 'CHANGELOG.md');
      writeFileSync(file, CHANGELOG);
      const run = (version: string) => spawnSync(process.execPath, [join(root, 'scripts', 'soldeck', 'changelog-section.mjs'), version, file], { encoding: 'utf8' });
      expect(run('0.1.0')).toMatchObject({ status: 0, stdout: '- First.\n' });
      expect(run('9.9.9')).toMatchObject({ status: 1, stderr: expect.stringContaining('has no "## 9.9.9" section') });
      expect(run('0.0.9')).toMatchObject({ status: 1, stderr: expect.stringContaining('is empty') });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the release notes say from which version the app may update', () => {
  test('package.json soldeck.minAutoUpdateFrom becomes a hidden first line the app reads', () => {
    expect(releaseNotes('- A thing.', { soldeck: { minAutoUpdateFrom: '0.1.5' } })).toBe('<!-- soldeck.minAutoUpdateFrom: 0.1.5 -->\n- A thing.');
    expect(releaseNotes('- A thing.', {})).toBe('- A thing.');
    expect(releaseNotes('- A thing.', { soldeck: { minAutoUpdateFrom: '1.0 --> <script>' } })).toBe('- A thing.');
    expect(minAutoUpdateFrom(releaseNotes('- A thing.', { soldeck: { minAutoUpdateFrom: '0.1.5' } }))).toBe('0.1.5');
  });

  test('the workflow passes the release commit\'s package.json to it', () => {
    const workflow = readFileSync(join(root, '.github', 'workflows', 'release.yml'), 'utf8').replace(/\r\n/g, '\n');
    expect(workflow).toContain('git show "$COMMIT:package.json" > "$package"');
    expect(workflow).toContain('node scripts/soldeck/changelog-section.mjs "$VERSION" "$changelog" "$package" > "$notes"');
  });
});

describe('the release workflow', () => {
  const workflow = readFileSync(join(root, '.github', 'workflows', 'release.yml'), 'utf8').replace(/\r\n/g, '\n');

  test('runs on pushes to main and by hand, never on a tag push, one at a time', () => {
    expect(workflow).toMatch(/on:\n {2}push:\n {4}branches: \[main\]\n {2}workflow_dispatch:\n/);
    expect(workflow).not.toMatch(/^\s+tags:/m);
    expect(workflow).toMatch(/concurrency:\n {2}group: release\n/);
  });

  test('writes nothing but contents, and pins every action to a commit', () => {
    expect(workflow).toMatch(/permissions:\n {2}contents: write\n {2}actions: read\n\n/);
    const uses = [...workflow.matchAll(/uses:\s*(\S+)/g)].map(match => match[1]!);
    expect(uses.length).toBeGreaterThan(0);
    for (const action of uses) expect(action).toMatch(/@[0-9a-f]{40}$/);
    const ci = readFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
    for (const action of uses) expect(ci).toContain(action);
  });

  test('checks the version with the strict rule of the app before using it', () => {
    const check = workflow.indexOf('node scripts/soldeck/release-version.mjs "$version"');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(workflow.indexOf('echo "VERSION=$version"'));
  });

  test('counts only the CI run on a push to main of the exact commit', () => {
    expect(workflow).toContain('-f head_sha="$COMMIT" -f event=push -f branch=main');
  });

  test('can be run again after a run that pushed the tag but made no release', () => {
    // The tag exists: with a release nothing is done; without one no tag is made, the existing one is checked and drafted.
    expect(workflow).toMatch(/if gh release view "\$tag"[^\n]*\n[^\n]*nothing to do[\s\S]*?mode=none[\s\S]*?mode=draft/);
    expect(workflow).toMatch(/- name: Make the signed tag\n {8}if: steps\.version\.outputs\.mode == 'tag'/);
    expect(workflow).toMatch(/- name: Push the tag\n {8}if: steps\.version\.outputs\.mode == 'tag'/);
    expect(workflow).toMatch(/- name: The tag is annotated and signed by an allowed key\n {8}if: steps\.version\.outputs\.mode != 'none'/);
    expect(workflow).toMatch(/- name: Draft the release\n {8}if: steps\.version\.outputs\.mode != 'none'/);
    // In draft mode the notes come from the tagged commit, not from main as it is now.
    expect(workflow).toContain('git show "$COMMIT:CHANGELOG.md"');
  });

  test('runs in the release environment', () => {
    expect(workflow).toMatch(/\n {4}environment: release\n/);
  });

  test('signs and checks the tag, never makes an unsigned one, and removes the key whatever happens', () => {
    expect(workflow).toContain('git tag -s ');
    expect(workflow).not.toMatch(/git tag (?!-s)/);
    expect(workflow).toContain('git -c gpg.format=ssh -c gpg.ssh.allowedSignersFile=.github/allowed_signers verify-tag "$TAG"');
    expect(workflow.indexOf('verify-tag')).toBeLessThan(workflow.indexOf('git push origin'));
    expect(workflow.indexOf('verify-tag')).toBeLessThan(workflow.indexOf('gh release create'));
    expect(workflow).toContain('RELEASE_SIGNING_KEY is not set');
    expect(workflow).toContain('.github/allowed_signers lists no key');
    expect(workflow).toMatch(/- name: Remove the signing key\n {8}if: always\(\)/);
    expect(workflow).toContain('gh release create "$TAG" --draft');
  });

  test('the allowed signers file explains its format, and every key in it follows it', () => {
    const signers = readFileSync(join(root, '.github', 'allowed_signers'), 'utf8');
    expect(signers).toContain('namespaces="git"');
    expect(signers).toContain('soldeck-release@users.noreply.github.com');
    for (const line of signers.split(/\r?\n/).filter(text => text.trim() && !text.startsWith('#'))) {
      expect(line).toMatch(/^soldeck-release@users\.noreply\.github\.com namespaces="git" (ssh-ed25519|sk-ssh-ed25519@openssh\.com|ecdsa-sha2-nistp256|ssh-rsa) [A-Za-z0-9+/=]+( .*)?$/);
    }
  });
});

describe('the release version check the workflow runs', () => {
  const samples = [
    '0.1.0', '0.1.0-alpha.1', '1.2.3-rc.10', '10.20.30', '1.0.0-0a', '1.0.0-x-y.z', '01.2.3', '1.02.3', '1.2.3-alpha.01',
    '1.2.3-', '1.2', 'v1.2.3', '1.2.3+build', '1.2.3-a..b', ' 1.2.3', '', '99999999999999999999.0.0', `1.0.0-${'a'.repeat(70)}`,
  ];

  test('agrees with the app\'s parser (build metadata, which a release never has, aside)', () => {
    for (const sample of samples) {
      expect(isReleaseVersion(sample), sample).toBe(parseReleaseVersion(sample) !== null && !sample.includes('+'));
    }
    expect(isReleaseVersion('01.2.3')).toBe(false);
    expect(isReleaseVersion('1.2.3-alpha.01')).toBe(false);
  });

  test('the command exits 1 with a sentence for a bad version', () => {
    const run = (version: string) => spawnSync(process.execPath, [join(root, 'scripts', 'soldeck', 'release-version.mjs'), version], { encoding: 'utf8' });
    expect(run('0.1.0-alpha.1').status).toBe(0);
    expect(run('1.2.3-alpha.01')).toMatchObject({ status: 1, stderr: expect.stringContaining('is not a release version') });
  });
});

describe('CI', () => {
  test('a later push to main never cancels the run a release waits for', () => {
    const ci = readFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
    expect(ci).toContain("cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}");
    expect(ci).toContain("group: ci-${{ github.workflow }}-${{ github.ref == 'refs/heads/main' && github.sha || github.ref }}");
  });
  test('the install steps in README and Get started name the version in package.json', () => {
    const tag = `git checkout v${JSON.parse(readFileSync('package.json', 'utf8')).version}`;
    for (const file of ['README.md', 'docs/getting-started.md']) expect(readFileSync(file, 'utf8'), file).toContain(tag);
  });
});
