/**
 * What keeps the automatic backups safe when things go wrong (docs/backup-and-restore.md):
 * - a dump whose file cannot be written, or that hangs, fails with a reason instead of ending or stalling the
 *   process, and a start says what it is doing before the dump;
 * - backups are named with the install id, so a database that was lost and set up again under the same name never
 *   has its backups pruned away with the new one's, and retries of a failing upgrade never push out the backup of
 *   the version the older Soldeck can run;
 * - a backup dated in the future does not stop the daily backups;
 * - Windows access lists: the owner keeps access (a start from another administrator account), a drive without
 *   access lists is a warning, domain short names and conditional entries are read.
 * pg_dump, Docker, icacls, whoami and PowerShell are fakes (tests/fake-icacls.ts); runDump runs this Node itself as
 * the dump program; the files are real, in a temporary folder.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { backupFileName, parseBackupFileName, type ComposeContainerState, type DumpCommand } from '../scripts/soldeck/backup-commands';
import { ensurePrivateBackupFolder, installNoteFile, listBackups, readBackupStatus, readLastAttempt } from '../scripts/soldeck/backup-files';
import { backupsToDelete, DAY_MS, KEEP_DAILY, KEEP_PRE_MIGRATION, type BackupStatusReport } from '../scripts/soldeck/backup-policy';
import { backupBeforeMigration, migrationBackupLines, runDump, writeBackup, type BackupDeps } from '../scripts/soldeck/backup-run';
import { dailyBackupTick } from '../apps/worker/src/automatic-backups';
import { checkEnvFilePrivacy, secureEnvFile } from '../scripts/soldeck/env-privacy';
import { allowedSids, makePathPrivate, othersWhoCanRead } from '../scripts/soldeck/private-path';
import { FAKE_USER_SID, fakeWindows, PRIVATE } from './fake-icacls';
import { DATABASE_SCHEMA_VERSION } from '../packages/db/src/schema-version';

const ENV = { SOLDECK_DB_PORT: '5439', SOLDECK_DB_PASSWORD: 'not-a-real-password' };
const DB = 'soldeck';
const LOST = 'aaaaaaaa-0000-4000-8000-000000000001';
const NEW = 'bbbbbbbb-0000-4000-8000-000000000002';
let root: string;
let dir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'soldeck-backup-safety-'));
  dir = join(root, 'backups');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const at = (y: number, mo: number, d: number, h = 3, mi = 0) => new Date(y, mo - 1, d, h, mi, 0);

function fakeDeps(options: { dump?: (out: string) => void; calls?: string[]; acl?: Parameters<typeof fakeWindows>[0] } = {}): BackupDeps {
  return {
    findExecutable: name => name === 'docker' ? '/fake/docker' : null,
    composeContainerState: async (): Promise<ComposeContainerState> => ({ state: 'running', host: '127.0.0.1', port: 5439 }),
    runDump: async (_program, dump, out) => {
      options.calls?.push(dump.args.join(' '));
      (options.dump ?? (file => writeFileSync(file, 'PGDMP fake custom-format dump')))(out);
      return '';
    },
    privacy: fakeWindows(options.acl ?? { acl: PRIVATE }).commands,
  };
}

function put(name: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), 'PGDMP');
}

function clock(start: Date, installId: string | null, deps: BackupDeps = fakeDeps()) {
  let now = start.getTime();
  const logs: string[] = [];
  const context = {
    rootDir: root, env: ENV, dir, database: DB, now: () => new Date(now), deps, readInstallId: async () => installId,
    log: (line: string) => logs.push(line), failures: { failed: () => undefined, succeeded: () => undefined },
  };
  return { context, logs, advance: (ms: number) => { now += ms; } };
}

describe('the dump fails with a reason; it never ends or stalls the process', () => {
  const nodeDump = (script: string): DumpCommand => ({ program: 'docker', args: ['-e', script], env: {}, stdoutToFile: true });

  test('an output file that cannot be opened rejects the backup (it used to be an uncaught error that ended the worker)', async () => {
    const out = join(root, 'no-such-folder', 'x.dump.1.partial');
    let uncaught: unknown = null;
    const listener = (error: unknown) => { uncaught = error; };
    process.on('uncaughtException', listener);
    try {
      await expect(runDump(process.execPath, nodeDump('process.stdout.write("data")'), out, root)).rejects.toThrow(/the backup file could not be written \(ENOENT/);
      await new Promise(resolve => setTimeout(resolve, 200));
    } finally {
      process.off('uncaughtException', listener);
    }
    expect(uncaught).toBeNull();
  });

  test('a dump that runs past the time limit is stopped and fails with that reason', async () => {
    const out = join(root, 'x.dump.1.partial');
    const started = Date.now();
    // The stopped program may take a moment to exit: it does not run in the folder this test deletes.
    await expect(runDump(process.execPath, nodeDump('setTimeout(() => undefined, 60000)'), out, tmpdir(), { timeoutMs: 500 }))
      .rejects.toThrow(/did not finish within .*so it was stopped/);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  test('the same in pnpm start: a build log that cannot be written does not end the start', () => {
    const start = readFileSync(join(__dirname, '..', 'scripts', 'soldeck', 'start.ts'), 'utf8');
    const stream = start.indexOf('const log = createWriteStream(logPath);');
    expect(stream).toBeGreaterThan(0);
    expect(start.slice(stream, stream + 600)).toMatch(/log\.on\('error'/);
    expect(start).toContain('if (!logFailed) await new Promise<void>(resolve => log.end(() => resolve()));');
  });

  test('pg_dump gives up on a table lock instead of waiting for ever', async () => {
    const calls: string[] = [];
    await writeBackup({ rootDir: root, env: ENV, naming: { kind: 'daily' }, dir, deps: fakeDeps({ calls }) });
    expect(calls[0]).toContain('--lock-wait-timeout=60s');
  });

  test('a start says it is backing up before the dump begins', async () => {
    const order: string[] = [];
    const deps = fakeDeps({ dump: out => { order.push('dump'); writeFileSync(out, 'PGDMP'); } });
    await backupBeforeMigration({
      rootDir: root, env: ENV, deps, readSchema: async () => ({ state: 'version', version: DATABASE_SCHEMA_VERSION - 1 }),
      announce: line => order.push(line),
    });
    expect(order).toEqual([`Backing up the database before upgrading its schema from version ${DATABASE_SCHEMA_VERSION - 1} to ${DATABASE_SCHEMA_VERSION}...`, 'dump']);
    const start = readFileSync(join(__dirname, '..', 'scripts', 'soldeck', 'start.ts'), 'utf8');
    expect(start).toMatch(/await backupBeforeMigration\(\{\s*rootDir, env, announce: line => console\.log\(line\)/);
  });
});

describe('backups are told apart by install id', () => {
  test('names carry the first 8 characters of the install id, and are read back', () => {
    const when = new Date(2026, 11, 5, 9, 4, 7);
    expect(backupFileName(DB, when, { kind: 'daily', installId: NEW })).toBe('soldeck-soldeck-20261205-090407-daily-install-bbbbbbbb.dump');
    expect(backupFileName(DB, when, { kind: 'pre-migration', schemaVersion: 58, installId: NEW })).toBe('soldeck-soldeck-20261205-090407-before-upgrade-v58-install-bbbbbbbb.dump');
    expect(backupFileName(DB, when, { kind: 'manual', installId: null })).toBe('soldeck-soldeck-20261205-090407.dump');
    expect(parseBackupFileName('soldeck-soldeck-20261205-090407-before-upgrade-v58-install-bbbbbbbb.dump', DB))
      .toMatchObject({ kind: 'pre-migration', schemaVersion: 58, install: 'bbbbbbbb' });
    expect(parseBackupFileName('soldeck-soldeck-20261205-090407-install-bbbbbbbb.dump', DB)).toMatchObject({ kind: 'manual', install: 'bbbbbbbb' });
  });

  test('a lost database set up again under the same name: its daily backups are never pruned, the new one gets its own, and the status says so', async () => {
    for (let day = 1; day <= KEEP_DAILY; day++) put(backupFileName(DB, at(2026, 11, 20 + day), { kind: 'daily', installId: LOST }));
    // `docker compose down -v`, then a new, empty database with a new install id. Its worker runs for 10 days.
    const { context, advance } = clock(at(2026, 11, 28, 9), NEW);
    // Before its first backup the earlier database's are the only ones: a warning, that says to restore one if it was lost.
    writeFileSync(installNoteFile(dir, DB), JSON.stringify({ install: 'bbbbbbbb' }));
    const before = readBackupStatus({ rootDir: root, env: ENV, now: context.now() });
    expect(before.status).toBe('warn');
    expect(before.notes).toEqual([]);
    expect(before.warnings.join(' ')).toContain(`backups/ also holds ${KEEP_DAILY} backups of an earlier database with the same name (install aaaaaaaa)`);
    expect(before.warnings.join(' ')).toContain('If that database was lost, restore one of them');
    expect(await dailyBackupTick(context)).toBe('taken');
    for (let day = 0; day < 10; day++) {
      advance(DAY_MS);
      expect(await dailyBackupTick(context)).toBe('taken');
    }
    const all = listBackups(dir, DB);
    expect(all.filter(b => b.install === 'aaaaaaaa')).toHaveLength(KEEP_DAILY);
    expect(all.filter(b => b.install === 'bbbbbbbb')).toHaveLength(KEEP_DAILY);
    const report = readBackupStatus({ rootDir: root, env: ENV, now: context.now() });
    expect(report.newest?.file).toMatch(/-install-bbbbbbbb\.dump$/);
    // Next to this database's own backups they are a plain note: nothing needs doing, the status stays ok.
    expect(report.status).toBe('ok');
    expect(report.warnings).toEqual([]);
    expect(report.notes).toEqual([`backups/ also holds ${KEEP_DAILY} backups of an earlier database with the same name (install aaaaaaaa), `
      + 'the newest from 2026-11-27 03:00. Soldeck never deletes them. Delete them when you no longer need them.']);
  });

  test('the lost database\'s recent backup does not count as this database\'s: the new one is backed up at once', async () => {
    put(backupFileName(DB, at(2026, 12, 1, 8), { kind: 'daily', installId: LOST }));
    const { context } = clock(at(2026, 12, 1, 9), NEW);
    expect(await dailyBackupTick(context)).toBe('taken');
  });

  test('names without an install id (from before) count as this install\'s, and are never deleted', async () => {
    put(backupFileName(DB, at(2026, 12, 1, 7)));
    for (let day = 1; day <= 9; day++) put(backupFileName(DB, at(2026, 11, day), { kind: 'daily' }));
    const { context } = clock(at(2026, 12, 1, 8), NEW);
    expect(await dailyBackupTick(context)).toBe('not_due');
    expect(backupsToDelete(listBackups(dir, DB), 'bbbbbbbb', context.now())).toEqual([]);
  });

  test('with no install id known nothing is deleted', () => {
    for (let day = 1; day <= 9; day++) put(backupFileName(DB, at(2026, 11, day), { kind: 'daily', installId: NEW }));
    expect(backupsToDelete(listBackups(dir, DB), null, at(2026, 12, 1))).toEqual([]);
  });

  test('the install note is written by the backup, so pnpm doctor and the Status page need no database', async () => {
    const { context } = clock(at(2026, 12, 1, 9), NEW);
    await dailyBackupTick(context);
    expect(JSON.parse(readFileSync(installNoteFile(dir, DB), 'utf8'))).toEqual({ install: 'bbbbbbbb' });
    expect(readdirSync(dir).filter(name => name.endsWith('.tmp'))).toEqual([]);
  });
});

describe('retries of a failing upgrade', () => {
  const pending = (version: number) => async () => ({ state: 'version' as const, version, installId: NEW });

  test('a retry within minutes takes no second backup of the same version', async () => {
    const calls: string[] = [];
    let now = at(2026, 12, 1, 9);
    const first = await backupBeforeMigration({ rootDir: root, env: ENV, deps: fakeDeps({ calls }), readSchema: pending(55), now: () => now });
    expect(first.outcome).toBe('taken');
    now = at(2026, 12, 1, 9, 4);
    const retry = await backupBeforeMigration({ rootDir: root, env: ENV, deps: fakeDeps({ calls }), readSchema: pending(55), now: () => now });
    expect(retry).toMatchObject({ outcome: 'not_needed', decision: { why: 'recent' } });
    expect(calls).toHaveLength(1);
    if (retry.outcome === 'not_needed') {
      expect(migrationBackupLines(retry, root)[0]).toMatch(/^No new backup before the schema upgrade: backups\/soldeck-soldeck-20261201-090000-before-upgrade-v55-install-bbbbbbbb\.dump was taken 4 minutes ago/);
    }
  });

  test('many retries over days never push out the backup of the version the older Soldeck can run', async () => {
    let now = at(2026, 12, 1, 9);
    // The first try upgrades 55 → 57 and fails; every later try backs up the half-upgraded database at 57.
    await backupBeforeMigration({ rootDir: root, env: ENV, deps: fakeDeps(), readSchema: pending(55), now: () => now });
    for (let retry = 1; retry <= 12; retry++) {
      now = new Date(now.getTime() + 3 * 60 * 60 * 1000);
      const outcome = await backupBeforeMigration({ rootDir: root, env: ENV, deps: fakeDeps(), readSchema: pending(57), now: () => now });
      expect(outcome.outcome).toBe('taken');
    }
    const kept = listBackups(dir, DB);
    expect(kept.filter(b => b.schemaVersion === 55)).toHaveLength(1);
    // Version 57: the first (oldest) and the latest data.
    const at57 = kept.filter(b => b.schemaVersion === 57).map(b => b.takenAt.getTime()).sort();
    expect(at57).toEqual([at(2026, 12, 1, 12).getTime(), now.getTime()]);
  });

  test(`kept for the newest ${KEEP_PRE_MIGRATION} schema versions`, () => {
    const files = Array.from({ length: 8 }, (_, i) => ({
      name: `p${50 + i}`, kind: 'pre-migration' as const, takenAt: at(2026, 6, 1 + i), schemaVersion: 50 + i, install: 'bbbbbbbb',
    }));
    expect(backupsToDelete(files, 'bbbbbbbb', at(2026, 12, 1)).sort()).toEqual(['p50', 'p51', 'p52']);
  });
});

describe('a backup dated in the future', () => {
  test('does not stop the daily backups, is never deleted, and the status names it', async () => {
    const future = backupFileName(DB, at(2027, 6, 1), { kind: 'daily', installId: NEW });
    put(future);
    const { context, advance } = clock(at(2026, 12, 1, 9), NEW);
    expect(await dailyBackupTick(context)).toBe('taken');
    for (let day = 0; day < 9; day++) {
      advance(DAY_MS);
      expect(await dailyBackupTick(context)).toBe('taken');
    }
    expect(readdirSync(dir)).toContain(future);
    expect(listBackups(dir, DB).filter(b => b.kind === 'daily' && b.takenAt <= context.now())).toHaveLength(KEEP_DAILY);
    const report = readBackupStatus({ rootDir: root, env: ENV, now: context.now() });
    expect(report.newest?.file).not.toContain('20270601');
    expect(report.warnings.join(' ')).toContain(`backups/${future} is dated in the future`);
  });
});

describe('Windows access lists', () => {
  const ADMIN = 'S-1-5-21-1-2-3-1100';

  test('a start from another administrator account keeps the owner (the everyday account) in the list', async () => {
    mkdirSync(dir, { recursive: true });
    // backups/ belongs to the everyday account and inherits "Users: read"; an elevated terminal of a separate
    // administrator account runs pnpm start.
    const windows = fakeWindows({ me: ADMIN, owner: FAKE_USER_SID });
    await ensurePrivateBackupFolder(dir, windows.commands);
    expect(windows.calls.find(call => call.includes('/inheritance:r'))).toEqual([
      'icacls', dir, '/inheritance:r', '/grant:r', `*${ADMIN}:(OI)(CI)F`, `*${FAKE_USER_SID}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F',
    ]);
    expect(allowedSids(windows.acl()).sort()).toEqual([ADMIN, FAKE_USER_SID, 'S-1-5-18', 'S-1-5-32-544'].sort());
  });

  test('the same for .env: the everyday account can still read it after an administrator account started Soldeck', async () => {
    writeFileSync(join(root, '.env'), 'X=1\n');
    const windows = fakeWindows({ me: ADMIN, owner: FAKE_USER_SID });
    expect(await secureEnvFile(root, windows.commands)).toMatchObject({ status: 'pass', changed: true });
    expect(allowedSids(windows.acl())).toContain(FAKE_USER_SID);
    expect(allowedSids(windows.acl())).not.toContain('S-1-5-32-545');
  });

  test('the owner is not reported as another reader; PowerShell is asked only when someone else is in the list', async () => {
    const windows = fakeWindows({ acl: PRIVATE });
    expect(await othersWhoCanRead(root, windows.commands)).toEqual([]);
    expect(windows.calls.some(call => call[0] === 'powershell')).toBe(false);
    const owned = fakeWindows({ me: ADMIN, owner: FAKE_USER_SID, acl: `(A;;FA;;;${ADMIN})(A;;FA;;;${FAKE_USER_SID})(A;;FA;;;SY)(A;;FA;;;BA)` });
    expect(await othersWhoCanRead(root, owned.commands)).toEqual([]);
  });

  test('a drive without access lists: the backup is written, with a warning that is recorded and shown', async () => {
    const deps = fakeDeps({ acl: { noAccessLists: true } });
    await expect(ensurePrivateBackupFolder(dir, deps.privacy)).resolves.toMatchObject({ warning: expect.stringContaining('could not tell who can read the backups folder') });
    const { context, logs } = clock(at(2026, 12, 1, 9), NEW, deps);
    expect(await dailyBackupTick(context)).toBe('taken');
    expect(logs.join('\n')).toContain('Warning: Soldeck could not tell who can read the backups folder (icacls could not read the access list: ');
    expect(readLastAttempt(dir, DB)).toMatchObject({ ok: true, warning: expect.stringContaining('exFAT') });
    const report: BackupStatusReport = readBackupStatus({ rootDir: root, env: ENV, now: context.now() });
    expect(report.status).toBe('warn');
    expect(report.warnings.join(' ')).toContain('could not tell who can read the backups folder');
  });

  test('others known to have access that cannot be removed: still refused', async () => {
    const deps = fakeDeps({ acl: { refuse: '/grant:r' } });
    await expect(writeBackup({ rootDir: root, env: ENV, naming: { kind: 'daily' }, dir, deps })).rejects.toThrow(/readable by other users/);
    expect(existsSync(dir) ? readdirSync(dir).filter(n => n.endsWith('.dump')) : []).toEqual([]);
  });

  test('domain short names are read as the domain\'s groups and removed by security id', async () => {
    writeFileSync(join(root, '.env'), 'X=1\n');
    const windows = fakeWindows({ acl: `(A;;FR;;;DU)(A;ID;FA;;;${FAKE_USER_SID})(A;ID;FA;;;SY)(A;ID;FA;;;BA)` });
    expect(allowedSids(windows.acl(), 'S-1-5-21-1-2-3')).toContain('S-1-5-21-1-2-3-513');
    expect((await checkEnvFilePrivacy(root, windows.commands)).detail).toContain('(Domain Users)');
    await makePathPrivate(join(root, '.env'), { directory: false }, windows.commands);
    expect(windows.calls.find(call => call.includes('/remove:g'))).toEqual(['icacls', join(root, '.env'), '/remove:g', '*S-1-5-21-1-2-3-513']);
    expect(allowedSids(windows.acl(), 'S-1-5-21-1-2-3').sort()).toEqual([FAKE_USER_SID, 'S-1-5-18', 'S-1-5-32-544'].sort());
  });

  test('an entry with a condition (brackets of its own) does not hide the entries after it', () => {
    const sddl = 'f\r\nD:AI(XA;;FR;;;WD;(@USER.department == "x(y)"))(A;;0x1200a9;;;S-1-5-21-9-9-9-1005)(A;ID;FA;;;SY)\r\n';
    expect(allowedSids(sddl).sort()).toEqual(['S-1-1-0', 'S-1-5-18', 'S-1-5-21-9-9-9-1005'].sort());
  });
});

describe('apps/web/.env.local is kept private too', () => {
  const local = () => join(root, 'apps', 'web', '.env.local');

  test('made private by pnpm start and setup, and doctor names it when others can read it', async () => {
    mkdirSync(join(root, 'apps', 'web'), { recursive: true });
    writeFileSync(join(root, '.env'), 'X=1\n');
    writeFileSync(local(), 'DATABASE_URL=postgres://u:not-a-real-password@127.0.0.1:5439/x\n');
    const windows = fakeWindows();
    const doctor = await checkEnvFilePrivacy(root, windows.commands);
    expect(doctor.status).toBe('warn');
    expect(doctor.detail).toContain('apps/web/.env.local holds the database password and other users of this computer can read it (Users)');
    const start = await secureEnvFile(root, windows.commands);
    expect(start).toMatchObject({ status: 'pass', changed: true, detail: '.env and apps/web/.env.local made readable by you only (it holds the database password)' });
    expect(windows.calls.filter(call => call.includes('/inheritance:r')).map(call => call[1])).toEqual([join(root, '.env'), local()]);
    expect(JSON.stringify(start)).not.toContain('not-a-real-password');
  });

  test('the web app\'s other local env files (pnpm start, pnpm dev) are kept private too', async () => {
    mkdirSync(join(root, 'apps', 'web'), { recursive: true });
    writeFileSync(join(root, 'apps', 'web', '.env.production.local'), 'DATABASE_URL=x\n');
    writeFileSync(join(root, 'apps', 'web', '.env.development.local'), 'DATABASE_URL=x\n');
    const windows = fakeWindows();
    expect(await secureEnvFile(root, windows.commands)).toMatchObject({ status: 'pass', changed: true });
    expect(windows.calls.filter(call => call.includes('/inheritance:r')).map(call => call[1])).toEqual([
      join(root, 'apps/web/.env.production.local'), join(root, 'apps/web/.env.development.local'),
    ]);
  });

  test('no .env.local: nothing changes for it', async () => {
    writeFileSync(join(root, '.env'), 'X=1\n');
    const windows = fakeWindows({ acl: PRIVATE });
    expect(await checkEnvFilePrivacy(root, windows.commands)).toMatchObject({ status: 'pass', detail: '.env readable by you only' });
  });
});
