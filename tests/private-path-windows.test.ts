// Windows, for real: the access lists `makePathPrivate` leaves, set and read with the real icacls,
// whoami and PowerShell on a temporary folder. Every other test of this file uses tests/fake-icacls.ts;
// this one checks that the commands it sends do what the fake assumes. Skipped on macOS and Linux.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  makePathPrivate, othersWhoCanRead, systemPrivacyCommands, windowsOwnerSid, windowsSystemProgram, WINDOWS_KEEP,
} from '../scripts/soldeck/private-path';
import { windowsPowerShellEnvironment } from '../packages/core/src/windows-powershell';

const SYSTEM = 'S-1-5-18';
const ADMINISTRATORS = 'S-1-5-32-544';
const USERS = 'S-1-5-32-545';
const EVERYONE = 'S-1-1-0';

interface AccessList {
  /** Nothing is inherited from the folder above. */
  protected: boolean;
  owner: string;
  entries: { sid: string; type: string; inherited: boolean }[];
}

/** The access list as Windows itself reports it (Get-Acl, security ids), read apart from the code under test. */
function accessList(path: string): AccessList {
  const literal = path.replaceAll("'", "''");
  const script = [
    `$acl = Get-Acl -LiteralPath '${literal}';`,
    '$sid = [System.Security.Principal.SecurityIdentifier];',
    '[pscustomobject]@{ protected = $acl.AreAccessRulesProtected; owner = $acl.GetOwner($sid).Value;',
    '  entries = @($acl.GetAccessRules($true, $true, $sid) | ForEach-Object {',
    '    [pscustomobject]@{ sid = $_.IdentityReference.Value; type = [string]$_.AccessControlType; inherited = $_.IsInherited } }) }',
    '| ConvertTo-Json -Depth 4 -Compress',
  ].join(' ');
  // Windows PowerShell's own modules only, also when the tests run from PowerShell 7 (as on the CI runner).
  const output = execFileSync(windowsSystemProgram('powershell'), ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', windowsHide: true, env: windowsPowerShellEnvironment() });
  const parsed = JSON.parse(output) as AccessList;
  return { ...parsed, entries: Array.isArray(parsed.entries) ? parsed.entries : [parsed.entries] };
}

function icacls(...args: string[]) {
  execFileSync(windowsSystemProgram('icacls'), args, { encoding: 'utf8', windowsHide: true });
}

function currentUserSid(): string {
  const output = execFileSync(windowsSystemProgram('whoami'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
  const sid = /"(S-1-[0-9-]+)"/.exec(output)?.[1];
  if (!sid) throw new Error('whoami gave no security id');
  return sid;
}

describe.runIf(process.platform === 'win32')('makePathPrivate on Windows, for real', () => {
  let root = '';
  let folder = '';
  let file = '';
  let me = '';

  beforeAll(() => {
    me = currentUserSid();
    root = mkdtempSync(join(tmpdir(), 'soldeck-private-path-'));
    folder = join(root, 'backups');
    file = join(root, '.env');
    mkdirSync(folder);
    writeFileSync(file, 'EXAMPLE=1\n');
    // The usual trouble: "Users: read" passed down from the folder above (a checkout on a second
    // drive), and an entry set on the file itself.
    icacls(root, '/grant', `*${USERS}:(OI)(CI)R`);
    icacls(file, '/grant', `*${EVERYONE}:R`);
  });

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  /** Only this user, the owner, SYSTEM and Administrators, each allowed, nothing inherited. */
  function expectPrivate(path: string) {
    const list = accessList(path);
    const keep = new Set([me, list.owner, ...WINDOWS_KEEP]);
    expect(list.protected).toBe(true);
    expect(list.entries.filter(entry => entry.inherited)).toEqual([]);
    expect(list.entries.filter(entry => entry.type === 'Allow' && !keep.has(entry.sid))).toEqual([]);
    const allowed = new Set(list.entries.filter(entry => entry.type === 'Allow').map(entry => entry.sid));
    expect(allowed.has(me)).toBe(true);
    expect(allowed.has(SYSTEM)).toBe(true);
    expect(allowed.has(ADMINISTRATORS)).toBe(true);
    expect(allowed.has(USERS)).toBe(false);
    expect(allowed.has(EVERYONE)).toBe(false);
  }

  test('before: the folder and the file are open to others, and the check says so', async () => {
    expect(await othersWhoCanRead(folder)).toContain(USERS);
    const fileOthers = await othersWhoCanRead(file);
    expect(fileOthers).toEqual(expect.arrayContaining([USERS, EVERYONE]));
  }, 60_000);

  test('a folder: only this user, the owner, SYSTEM and Administrators remain', async () => {
    await makePathPrivate(folder, { directory: true });
    expectPrivate(folder);
    // A folder's entries also apply to what will be created in it.
    const list = accessList(folder);
    expect(list.entries.find(entry => entry.sid === me)).toBeTruthy();
    expect(await othersWhoCanRead(folder)).toEqual([]);
  }, 60_000);

  test('a file: the entry set on the file itself goes too, and the user can still read it', async () => {
    await makePathPrivate(file, { directory: false });
    expectPrivate(file);
    expect(await othersWhoCanRead(file)).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe('EXAMPLE=1\n');
  }, 60_000);

  test('the owner is read through the real PowerShell, also when started from PowerShell 7', async () => {
    // The test runner itself may run under PowerShell 7 (the CI runner does): its PSModulePath must not reach powershell.exe.
    expect(await windowsOwnerSid(file, systemPrivacyCommands())).toBe(accessList(file).owner);
  }, 60_000);

  test('a second run changes nothing', async () => {
    const before = accessList(file);
    await makePathPrivate(file, { directory: false });
    expect(accessList(file)).toEqual(before);
  }, 60_000);
});
