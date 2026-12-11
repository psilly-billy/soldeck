/**
 * The root .env holds the bundled database's password, so it is kept readable by this user only
 * (scripts/soldeck/env-privacy.ts), as the backups folder is: `pnpm setup:local` and `pnpm start` make it
 * private, also an existing one from before this rule, and `pnpm doctor` warns when others can read it.
 * icacls and whoami are fakes that answer as the real ones do (tests/fake-icacls.ts); on macOS and Linux the
 * file's real mode is used.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { checkEnvFilePrivacy, ensurePrivateEnvFile, secureEnvFile } from '../scripts/soldeck/env-privacy';
import { allowedSids, type PrivacyCommands } from '../scripts/soldeck/private-path';
import { FAKE_USER_SID, fakeWindows, PRIVATE } from './fake-icacls';

let root: string;
let file: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'soldeck-env-privacy-'));
  file = join(root, '.env');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('Windows', () => {
  test('a .env that inherits "Users: read" gets an access list for this user, SYSTEM and Administrators only (no folder inheritance flags)', async () => {
    writeFileSync(file, 'SOLDECK_DB_PASSWORD=not-a-real-password\n');
    const windows = fakeWindows();
    await expect(ensurePrivateEnvFile(root, windows.commands)).resolves.toBe('made_private');
    expect(windows.calls.find(call => call.includes('/inheritance:r'))).toEqual(['icacls', file, '/inheritance:r', '/grant:r', `*${FAKE_USER_SID}:F`, '*S-1-5-18:F', '*S-1-5-32-544:F']);
    expect(allowedSids(windows.acl()).sort()).toEqual([FAKE_USER_SID, 'S-1-5-18', 'S-1-5-32-544'].sort());
    // The second time nothing is changed.
    await expect(ensurePrivateEnvFile(root, windows.commands)).resolves.toBe('private');
    expect(windows.calls.filter(call => call.includes('/inheritance:r'))).toHaveLength(1);
    expect(readFileSync(file, 'utf8')).toBe('SOLDECK_DB_PASSWORD=not-a-real-password\n');
  });

  test('an entry set on the file itself (not inherited), for a group or for another account, is removed too', async () => {
    writeFileSync(file, 'X=1\n');
    const other = 'S-1-5-21-1-2-3-1004';
    const windows = fakeWindows({ acl: `(A;;FR;;;BU)(A;;0x1200a9;;;${other})(A;ID;FA;;;${FAKE_USER_SID})(A;ID;FA;;;SY)(A;ID;FA;;;BA)` });
    expect(await checkEnvFilePrivacy(root, windows.commands)).toMatchObject({ status: 'warn' });
    expect((await checkEnvFilePrivacy(root, windows.commands)).detail).toContain(`(Users, account ${other})`);
    await expect(ensurePrivateEnvFile(root, windows.commands)).resolves.toBe('made_private');
    expect(windows.calls.find(call => call.includes('/remove:g'))).toEqual(['icacls', file, '/remove:g', '*S-1-5-32-545', `*${other}`]);
    expect(allowedSids(windows.acl()).sort()).toEqual([FAKE_USER_SID, 'S-1-5-18', 'S-1-5-32-544'].sort());
  });

  test('pnpm start and setup: a .env that stays open is a warning with the fix, never the password', async () => {
    writeFileSync(file, 'SOLDECK_DB_PASSWORD=not-a-real-password\n');
    const result = await secureEnvFile(root, fakeWindows({ refuse: '/grant:r' }).commands);
    expect(result).toMatchObject({ status: 'warn', changed: false });
    expect(result.detail).toMatch(/^\.env \(it holds the database password\) is readable by other users of this computer and Soldeck could not make it private \(icacls: .*Access is denied\.\)$/);
    expect(result.fix?.[0]).toMatch(/Properties, Security/);
    expect(JSON.stringify(result)).not.toContain('not-a-real-password');
  });

  test('pnpm doctor warns when others can read it, by group name, and changes nothing', async () => {
    writeFileSync(file, 'X=1\n');
    const windows = fakeWindows();
    const result = await checkEnvFilePrivacy(root, windows.commands);
    expect(result).toMatchObject({ title: '.env privacy', status: 'warn' });
    expect(result.detail).toContain('(Users)');
    expect(result.fix?.[0]).toBe('pnpm start or pnpm setup:local makes it readable by you only');
    expect(windows.calls.some(call => call.includes('/inheritance:r') || call.includes('/remove:g'))).toBe(false);
  });

  test('pnpm doctor: a private .env passes', async () => {
    writeFileSync(file, 'X=1\n');
    expect(await checkEnvFilePrivacy(root, fakeWindows({ acl: PRIVATE }).commands)).toMatchObject({ status: 'pass', detail: '.env readable by you only' });
  });

  test('the access list is read as security ids, whatever the language: short names, inherit-only entries and deny entries', () => {
    expect(allowedSids('f\r\nD:PAI(A;OICIIO;GA;;;CO)(D;;FA;;;WD)(A;;0x1200a9;;;S-1-5-21-9-9-9-1005)(A;ID;FA;;;AU)\r\n').sort())
      .toEqual(['S-1-3-0', 'S-1-5-11', 'S-1-5-21-9-9-9-1005'].sort());
  });
});

describe('no .env', () => {
  test('nothing to do and nothing to warn about', async () => {
    const { calls, commands } = fakeWindows();
    await expect(ensurePrivateEnvFile(root, commands)).resolves.toBe('missing');
    expect(await secureEnvFile(root, commands)).toMatchObject({ status: 'skip', changed: false });
    expect(await checkEnvFilePrivacy(root, commands)).toMatchObject({ status: 'pass' });
    expect(calls).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')('macOS and Linux', () => {
  const posix: PrivacyCommands = { platform: process.platform, run: async () => ({ ok: false, stdout: '', stderr: 'not used' }) };

  test('an existing .env with a looser mode is set to 600; doctor warns before and passes after', async () => {
    writeFileSync(file, 'X=1\n');
    chmodSync(file, 0o644);
    expect(await checkEnvFilePrivacy(root, posix)).toMatchObject({ status: 'warn' });
    expect((await checkEnvFilePrivacy(root, posix)).detail).toContain('(group, others)');
    await expect(ensurePrivateEnvFile(root, posix)).resolves.toBe('made_private');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(await checkEnvFilePrivacy(root, posix)).toMatchObject({ status: 'pass' });
  });

  test('a .env that is already 600 is left as it is', async () => {
    writeFileSync(file, 'X=1\n', { mode: 0o600 });
    chmodSync(file, 0o600);
    await expect(ensurePrivateEnvFile(root, posix)).resolves.toBe('private');
  });
});

describe('the commands that use it', () => {
  const source = (name: string) => readFileSync(join(__dirname, '..', 'scripts', 'soldeck', name), 'utf8');

  test('pnpm start makes an existing .env private before it starts anything', () => {
    const start = source('start.ts');
    const call = start.indexOf('await secureEnvFile(rootDir)');
    expect(call).toBeGreaterThan(0);
    expect(call).toBeLessThan(start.indexOf('await buildIfNeeded();'));
    expect(call).toBeLessThan(start.indexOf('startCommands(rootDir, port)'));
  });

  test('pnpm setup:local makes .env private after its last change to it (the database password)', () => {
    const setup = source('setup.ts');
    const call = setup.indexOf('await secureEnvFile(rootDir)');
    expect(call).toBeGreaterThan(setup.indexOf('await ensureBundledDatabasePassword('));
    expect(call).toBeGreaterThan(setup.indexOf('copyFileSync(examplePath, envPath)'));
  });

  test('pnpm doctor checks it', () => {
    expect(source('doctor.ts')).toContain('show(await checkEnvFilePrivacy(rootDir));');
  });
});
