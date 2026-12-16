/**
 * Soldeck's private folders (the access-key folder and `.local/`) must stay accessible by this
 * user only (scripts/soldeck/folder-privacy.ts), including on Windows drives where folders inherit
 * "Authenticated Users: Modify" by default.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { readOrCreateAccessKey } from '../packages/core/src/local-access-key';
import { checkPrivateFolders, ensurePrivateDirectory, securePrivateFolders } from '../scripts/soldeck/folder-privacy';
import { allowedSids, type PrivacyCommands } from '../scripts/soldeck/private-path';
import { FAKE_USER_SID, fakeWindows, PRIVATE } from './fake-icacls';

let root: string;
let accessDir: string;
let localDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'soldeck-folder-privacy-'));
  accessDir = join(root, 'custom-access');
  localDir = join(root, '.local');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('Windows', () => {
  test('tightens an open SOLDECK_ACCESS_DIR and .local/ with inherited folder flags (OI)(CI)', async () => {
    mkdirSync(accessDir);
    mkdirSync(localDir);
    const windows = fakeWindows();
    const env = { SOLDECK_ACCESS_DIR: accessDir };

    const result = await securePrivateFolders(root, env, windows.commands);
    expect(result).toMatchObject({ title: 'Private folders', status: 'pass', changed: true });
    expect(result.detail).toContain('access key folder');
    expect(result.detail).toContain('.local folder');

    const grantCalls = windows.calls.filter(call => call.includes('/inheritance:r'));
    expect(grantCalls).toEqual([
      ['icacls', accessDir, '/inheritance:r', '/grant:r', `*${FAKE_USER_SID}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'],
      ['icacls', localDir, '/inheritance:r', '/grant:r', `*${FAKE_USER_SID}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'],
    ]);
    expect(allowedSids(windows.acl()).sort()).toEqual([FAKE_USER_SID, 'S-1-5-18', 'S-1-5-32-544'].sort());
  });

  test('pnpm doctor warns read-only when another user can access a custom access dir or .local', async () => {
    mkdirSync(accessDir);
    mkdirSync(localDir);
    const windows = fakeWindows();
    const env = { SOLDECK_ACCESS_DIR: accessDir };

    const result = await checkPrivateFolders(root, env, windows.commands);
    expect(result).toMatchObject({ title: 'Private folders', status: 'warn' });
    expect(result.detail).toContain('access key folder');
    expect(result.detail).toContain('.local folder');
    expect(result.fix?.[0]).toContain('pnpm start');
    expect(windows.calls.some(call => call.includes('/inheritance:r') || call.includes('/remove:g'))).toBe(false);
  });

  test('pnpm doctor passes when private folders are already private', async () => {
    mkdirSync(accessDir);
    mkdirSync(localDir);
    const env = { SOLDECK_ACCESS_DIR: accessDir };
    const result = await checkPrivateFolders(root, env, fakeWindows({ acl: PRIVATE }).commands);
    expect(result).toMatchObject({ title: 'Private folders', status: 'pass' });
  });

  test('first start: creates a missing SOLDECK_ACCESS_DIR and locks its ACL before the first access key is written', async () => {
    expect(existsSync(accessDir)).toBe(false);
    const windows = fakeWindows();
    const env = { SOLDECK_ACCESS_DIR: accessDir };

    const result = await securePrivateFolders(root, env, windows.commands);
    expect(result).toMatchObject({ title: 'Private folders', status: 'pass', changed: true });
    expect(existsSync(accessDir)).toBe(true);
    expect(windows.calls.filter(call => call.includes('/inheritance:r'))).toEqual([
      ['icacls', accessDir, '/inheritance:r', '/grant:r', `*${FAKE_USER_SID}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'],
    ]);
    expect(allowedSids(windows.acl()).sort()).toEqual([FAKE_USER_SID, 'S-1-5-18', 'S-1-5-32-544'].sort());

    const key = readOrCreateAccessKey(accessDir);
    expect(key.length).toBeGreaterThan(20);
    expect(existsSync(join(accessDir, 'access-key'))).toBe(true);
  });

  test('warns cleanly without throwing when icacls refuses to tighten a folder', async () => {
    mkdirSync(localDir);
    const env = { SOLDECK_ACCESS_DIR: accessDir };
    const result = await securePrivateFolders(root, env, fakeWindows({ refuse: '/grant:r' }).commands);
    expect(result).toMatchObject({ title: 'Private folders', status: 'warn', changed: false });
    expect(result.detail).toContain('.local folder');
    expect(result.fix?.[0]).toMatch(/Properties, Security/);
  });
});

describe('when neither folder exists yet', () => {
  test('ensurePrivateDirectory without create skips, doctor passes read-only without creating anything', async () => {
    const { calls, commands } = fakeWindows();
    const env = { SOLDECK_ACCESS_DIR: accessDir };
    expect(await ensurePrivateDirectory(accessDir, commands)).toBe('missing');
    expect(await checkPrivateFolders(root, env, commands)).toMatchObject({ status: 'pass' });
    expect(existsSync(accessDir)).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')('macOS and Linux', () => {
  const posix: PrivacyCommands = { platform: process.platform, run: async () => ({ ok: false, stdout: '', stderr: 'not used' }) };

  test('tightens mode 755 folders to 700; doctor warns before and passes after', async () => {
    mkdirSync(accessDir);
    chmodSync(accessDir, 0o755);
    const env = { SOLDECK_ACCESS_DIR: accessDir };
    expect(await checkPrivateFolders(root, env, posix)).toMatchObject({ status: 'warn' });
    expect(await securePrivateFolders(root, env, posix)).toMatchObject({ status: 'pass', changed: true });
    expect(statSync(accessDir).mode & 0o777).toBe(0o700);
    expect(await checkPrivateFolders(root, env, posix)).toMatchObject({ status: 'pass' });
  });
});

test('start.ts, setup.ts, and doctor.ts wire private folder checks and startup refuses VITEST', () => {
  const repo = join(__dirname, '..');
  const start = readFileSync(join(repo, 'scripts/soldeck/start.ts'), 'utf8');
  const setup = readFileSync(join(repo, 'scripts/soldeck/setup.ts'), 'utf8');
  const doctor = readFileSync(join(repo, 'scripts/soldeck/doctor.ts'), 'utf8');
  const workerMain = readFileSync(join(repo, 'apps/worker/src/main.ts'), 'utf8');

  const startSecure = start.indexOf('await securePrivateFolders(rootDir, env)');
  const setupSecure = setup.indexOf('await securePrivateFolders(rootDir, env)');
  expect(startSecure).toBeGreaterThan(0);
  expect(startSecure).toBeLessThan(start.indexOf('newAccessLink('));
  expect(setupSecure).toBeGreaterThan(0);
  expect(setupSecure).toBeLessThan(setup.indexOf('checkAccessKey(env)'));
  expect(doctor).toContain('await checkPrivateFolders(rootDir, env)');
  expect(start).toContain('VITEST');
  expect(workerMain).toContain('VITEST');
});
