/**
 * Automatic backups of Soldeck's own database (docs/backup-and-restore.md): the kinds told apart by file
 * name, what is kept, the backup before a schema upgrade (and that a failed one stops the start), the skip
 * setting, the worker's daily schedule on a fake clock, the private backups folder, and what pnpm doctor
 * and the Status page say. pg_dump, Docker, icacls and whoami are fakes; the files are real, in a temporary
 * folder.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { backupFileName, parseBackupFileName, type BackupFileInfo, type ComposeContainerState } from '../scripts/soldeck/backup-commands';
import {
  attemptFile, ensurePrivateBackupFolder, listBackups, pruneBackups, readBackupStatus, readLastAttempt, systemPrivacyCommands,
  type PrivacyCommands,
} from '../scripts/soldeck/backup-files';
import {
  autoBackupEnabled, backupStatusReport, backupsToDelete, dailyBackupDue, DAY_MS, KEEP_DAILY, KEEP_PRE_MIGRATION, migrationBackupDecision,
  skipBackupRequested, type AutomaticAttempt,
} from '../scripts/soldeck/backup-policy';
import { backupBeforeMigration, failedMigrationBackupLines, writeBackup, type BackupDeps } from '../scripts/soldeck/backup-run';
import { backupCheckResult } from '../scripts/soldeck/checks';
import { dailyBackupTick, runDailyBackups, startAutomaticBackups } from '../apps/worker/src/automatic-backups';
import { allowedSids } from '../scripts/soldeck/private-path';
import { FAKE_USER_SID, fakeWindows, PRIVATE } from './fake-icacls';
import { DATABASE_SCHEMA_VERSION } from '../packages/db/src/schema-version';

const ENV = { SOLDECK_DB_PORT: '5439', SOLDECK_DB_PASSWORD: 'not-a-real-password' };
const DB = 'soldeck';
/** The install id the fake database answers with; backup names carry its first 8 characters. */
const INSTALL_ID = '1a2b3c4d-0000-4000-8000-000000000001';
const TAG = '1a2b3c4d';
let root: string;
let dir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'soldeck-auto-backup-'));
  dir = join(root, 'backups');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** icacls/whoami as they answer for a folder nobody else can read. */
const privateFolder: PrivacyCommands = fakeWindows({ acl: PRIVATE }).commands;

/** pg_dump in this checkout's container, as `pnpm backup` finds it with the bundled database running. */
function fakeDeps(options: { dump?: (out: string) => void; calls?: string[] } = {}): BackupDeps {
  return {
    findExecutable: name => name === 'docker' ? '/fake/docker' : null,
    composeContainerState: async (): Promise<ComposeContainerState> => ({ state: 'running', host: '127.0.0.1', port: 5439 }),
    runDump: async (_program, dump, out) => {
      options.calls?.push(dump.args.join(' '));
      (options.dump ?? (file => writeFileSync(file, 'PGDMP fake custom-format dump')))(out);
      return '';
    },
    privacy: privateFolder,
  };
}

function put(name: string, content = 'PGDMP') {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), content);
}

const at = (y: number, mo: number, d: number, h = 3) => new Date(y, mo - 1, d, h, 0, 0);

describe('backup kinds are told apart by file name', () => {
  test('manual (pnpm backup), daily and before a schema upgrade', () => {
    const when = new Date(2026, 11, 5, 9, 4, 7);
    expect(backupFileName(DB, when)).toBe('soldeck-soldeck-20261205-090407.dump');
    expect(backupFileName(DB, when, { kind: 'daily' })).toBe('soldeck-soldeck-20261205-090407-daily.dump');
    expect(backupFileName(DB, when, { kind: 'pre-migration', schemaVersion: 58 })).toBe('soldeck-soldeck-20261205-090407-before-upgrade-v58.dump');
    expect(parseBackupFileName('soldeck-soldeck-20261205-090407.dump', DB)).toEqual({ name: 'soldeck-soldeck-20261205-090407.dump', kind: 'manual', takenAt: when });
    expect(parseBackupFileName('soldeck-soldeck-20261205-090407-daily.dump', DB)?.kind).toBe('daily');
    expect(parseBackupFileName('soldeck-soldeck-20261205-090407-before-upgrade-v58.dump', DB)).toMatchObject({ kind: 'pre-migration', schemaVersion: 58 });
  });

  test('another database, a file still being written, the record file and anything else are not backups of this database', () => {
    for (const name of [
      'soldeck-other-20261205-090407-daily.dump', 'soldeck-soldeck_copy-20261205-090407.dump',
      'soldeck-soldeck-20261205-090407-daily.dump.1234.partial', '.soldeck-soldeck-automatic.json',
      'soldeck-soldeck-20261205-090407-weekly.dump', 'soldeck-soldeck-20261399-090407.dump', 'notes.txt',
    ]) expect(parseBackupFileName(name, DB)).toBeNull();
    // A database whose name starts like another's is still told apart.
    expect(parseBackupFileName('soldeck-soldeck-x-20261205-090407.dump', DB)).toBeNull();
    expect(parseBackupFileName('soldeck-soldeck-x-20261205-090407.dump', 'soldeck-x')?.kind).toBe('manual');
  });
});

describe('retention', () => {
  test(`keeps the newest ${KEEP_DAILY} daily and ${KEEP_PRE_MIGRATION} pre-migration backups, never one pnpm backup wrote`, () => {
    const files: BackupFileInfo[] = [];
    for (let day = 1; day <= 10; day++) files.push({ name: `d${day}`, kind: 'daily', takenAt: at(2026, 11, day), install: TAG });
    for (let n = 1; n <= 8; n++) files.push({ name: `p${n}`, kind: 'pre-migration', takenAt: at(2026, 10, n), schemaVersion: 40 + n, install: TAG });
    for (let n = 1; n <= 12; n++) files.push({ name: `m${n}`, kind: 'manual', takenAt: at(2025, 1, n), install: TAG });
    expect(backupsToDelete(files, TAG, at(2026, 12, 1)).sort()).toEqual(['d1', 'd2', 'd3', 'p1', 'p2', 'p3']);
  });

  test('on disk: deletes only this database\'s old automatic backups and stale partial files', () => {
    for (let day = 1; day <= 9; day++) put(backupFileName(DB, at(2026, 11, day), { kind: 'daily', installId: INSTALL_ID }));
    for (let n = 1; n <= 6; n++) put(backupFileName(DB, at(2026, 10, n), { kind: 'pre-migration', schemaVersion: 50 + n, installId: INSTALL_ID }));
    put(backupFileName(DB, at(2020, 1, 1), { kind: 'manual', installId: INSTALL_ID }));
    put(backupFileName('other', at(2020, 1, 1), { kind: 'daily', installId: INSTALL_ID }));
    for (let day = 1; day <= 9; day++) put(backupFileName('other', at(2026, 11, day), { kind: 'daily', installId: INSTALL_ID }));
    const stale = `${backupFileName(DB, at(2026, 11, 10), { kind: 'daily' })}.999.partial`;
    const fresh = `${backupFileName(DB, at(2026, 11, 11), { kind: 'daily' })}.998.partial`;
    put(stale);
    put(fresh);
    const old = (Date.now() - 7 * 60 * 60 * 1000) / 1000;
    utimesSync(join(dir, stale), old, old);
    const deleted = pruneBackups(dir, DB, new Date(), INSTALL_ID);
    expect(deleted.sort()).toEqual([
      backupFileName(DB, at(2026, 11, 1), { kind: 'daily', installId: INSTALL_ID }), backupFileName(DB, at(2026, 11, 2), { kind: 'daily', installId: INSTALL_ID }),
      backupFileName(DB, at(2026, 10, 1), { kind: 'pre-migration', schemaVersion: 51, installId: INSTALL_ID }), stale,
    ].sort());
    const left = readdirSync(dir);
    expect(left).toContain(backupFileName(DB, at(2020, 1, 1), { kind: 'manual', installId: INSTALL_ID }));
    expect(left).toContain(fresh);
    expect(left.filter(n => n.startsWith('soldeck-other-'))).toHaveLength(10);
  });
});

describe('the backup before a schema upgrade', () => {
  const older = DATABASE_SCHEMA_VERSION - 1;

  test('only when Soldeck\'s schema is there and older than this checkout\'s', () => {
    expect(migrationBackupDecision({ state: 'empty' }, 59, ENV)).toMatchObject({ take: false, why: 'empty' });
    expect(migrationBackupDecision({ state: 'version', version: 59 }, 59, ENV)).toMatchObject({ take: false, why: 'current' });
    expect(migrationBackupDecision({ state: 'version', version: 60 }, 59, ENV)).toMatchObject({ take: false, why: 'newer' });
    expect(migrationBackupDecision({ state: 'not_soldeck', tables: 3 }, 59, ENV)).toMatchObject({ take: false, why: 'not_soldeck' });
    expect(migrationBackupDecision({ state: 'version', version: 47 }, 59, ENV)).toEqual({ take: true, fromVersion: 47 });
    expect(migrationBackupDecision({ state: 'version', version: 47 }, 59, { ...ENV, SOLDECK_AUTO_BACKUP: 'off' })).toMatchObject({ take: false, why: 'off' });
    expect(migrationBackupDecision({ state: 'version', version: 47 }, 59, { ...ENV, SOLDECK_SKIP_BACKUP: '1' })).toMatchObject({ take: false, why: 'skip_requested' });
  });

  test('settings: on unless off; the skip flag only when set to yes', () => {
    expect(autoBackupEnabled({})).toBe(true);
    for (const value of ['off', 'OFF', '0', 'false', 'no']) expect(autoBackupEnabled({ SOLDECK_AUTO_BACKUP: value })).toBe(false);
    for (const value of ['on', '1', '', 'yes']) expect(autoBackupEnabled({ SOLDECK_AUTO_BACKUP: value })).toBe(true);
    expect(skipBackupRequested({})).toBe(false);
    expect(skipBackupRequested({ SOLDECK_SKIP_BACKUP: '0' })).toBe(false);
    expect(skipBackupRequested({ SOLDECK_SKIP_BACKUP: '1' })).toBe(true);
  });

  test('a pending migration: writes backups/soldeck-<db>-<time>-before-upgrade-v<old>.dump and records it', async () => {
    const calls: string[] = [];
    const outcome = await backupBeforeMigration({
      rootDir: root, env: ENV, deps: fakeDeps({ calls }), readSchema: async () => ({ state: 'version', version: older }), now: () => at(2026, 12, 1, 4),
    });
    expect(outcome.outcome).toBe('taken');
    const name = backupFileName(DB, at(2026, 12, 1, 4), { kind: 'pre-migration', schemaVersion: older });
    expect(readdirSync(dir)).toContain(name);
    expect(calls[0]).toContain('pg_dump --format=custom');
    expect(readLastAttempt(dir, DB)).toMatchObject({ kind: 'pre-migration', ok: true, file: name });
  });

  test('after an update, the backup the update took counts whatever its age, and an older recent one does not', async () => {
    const now = at(2026, 12, 1, 4);
    const schema = async () => ({ state: 'version' as const, version: older, installId: INSTALL_ID });
    const naming = { kind: 'pre-migration' as const, schemaVersion: older, installId: INSTALL_ID };
    const updates = backupFileName(DB, new Date(now.getTime() - 30 * 60_000), naming);
    const recent = backupFileName(DB, new Date(now.getTime() - 2 * 60_000), naming);
    put(updates);
    put(recent);
    const calls: string[] = [];
    const run = (updateBackup?: string | null) => backupBeforeMigration({
      rootDir: root, env: ENV, deps: fakeDeps({ calls }), readSchema: schema, now: () => now, ...(updateBackup !== undefined ? { updateBackup } : {}),
    });
    // The update's own backup, 30 minutes old (a slow install): counted, no second dump.
    expect(await run(updates)).toMatchObject({ outcome: 'not_needed', decision: { why: 'recent', detail: expect.stringContaining(updates) } });
    expect(calls).toEqual([]);
    // The update took none: the backup of 2 minutes ago is not the update's, so a backup is taken now.
    expect((await run(null)).outcome).toBe('taken');
    expect(calls).toHaveLength(1);
    // An ordinary start retried within minutes still counts the recent one.
    expect(await run()).toMatchObject({ outcome: 'not_needed', decision: { why: 'recent' } });
  });

  test('a new empty database or a current schema: no backup, no pg_dump', async () => {
    for (const schema of [{ state: 'empty' as const }, { state: 'version' as const, version: DATABASE_SCHEMA_VERSION }]) {
      const calls: string[] = [];
      const outcome = await backupBeforeMigration({ rootDir: root, env: ENV, deps: fakeDeps({ calls }), readSchema: async () => schema });
      expect(outcome.outcome).toBe('not_needed');
      expect(calls).toEqual([]);
    }
    expect(existsSync(dir)).toBe(false);
  });

  test('a failed backup is returned with its reason; no file that looks like a backup is left, and the failure is recorded', async () => {
    const deps = fakeDeps({ dump: out => { writeFileSync(out, 'half'); throw new Error('pg_dump in the database container exited with code 1. It said: connection refused'); } });
    const outcome = await backupBeforeMigration({ rootDir: root, env: ENV, deps, readSchema: async () => ({ state: 'version', version: older }) });
    expect(outcome.outcome).toBe('failed');
    expect(readdirSync(dir).filter(n => n.endsWith('.dump') || n.endsWith('.partial'))).toEqual([]);
    expect(readLastAttempt(dir, DB)).toMatchObject({ kind: 'pre-migration', ok: false, reason: expect.stringContaining('connection refused') });
    if (outcome.outcome !== 'failed') return;
    const lines = failedMigrationBackupLines(outcome, 'pnpm start').join('\n');
    expect(lines).toContain('Soldeck did not start');
    expect(lines).toContain('connection refused');
    expect(lines).toContain(`still at schema version ${older}`);
    expect(lines).toContain('SOLDECK_SKIP_BACKUP=1 pnpm start');
    expect(lines).toContain('$env:SOLDECK_SKIP_BACKUP=1; pnpm start');
  });

  test('an empty dump is a failure, not a backup', async () => {
    const outcome = await backupBeforeMigration({
      rootDir: root, env: ENV, deps: fakeDeps({ dump: out => writeFileSync(out, '') }), readSchema: async () => ({ state: 'version', version: older }),
    });
    expect(outcome.outcome).toBe('failed');
    expect(readdirSync(dir).filter(n => n.endsWith('.dump') || n.endsWith('.partial'))).toEqual([]);
  });

  test('the worker stops before it migrates when that backup fails, and goes on with SOLDECK_SKIP_BACKUP=1', async () => {
    // The worker runs migrate() only after startAutomaticBackups() resolved (apps/worker/src/main.ts).
    const failing = fakeDeps({ dump: () => { throw new Error('no space left on device'); } });
    const errors: string[] = [];
    const stop = new AbortController();
    stop.abort();
    const pending = { state: 'version', version: older } as const;
    const deps = { ...failing };
    const start = (extra: Record<string, string>) => startAutomaticBackups({
      signal: stop.signal, env: { ...ENV, ...extra }, rootDir: root, log: () => undefined, error: line => errors.push(line), deps,
      readSchema: async () => pending,
    });
    await expect(start({})).rejects.toThrow(/did not start/);
    expect(errors.join('\n')).toContain('no space left on device');
    await expect(start({ SOLDECK_SKIP_BACKUP: '1' })).resolves.toBeDefined();
    // Started by pnpm start, which decided already: no second backup.
    await expect(start({ SOLDECK_MIGRATION_BACKUP_CHECKED: '1' })).resolves.toBeDefined();
  });

  test('pnpm start backs up before it builds or starts the web app and worker, and stops when that fails', () => {
    const source = readFileSync(join(__dirname, '..', 'scripts', 'soldeck', 'start.ts'), 'utf8');
    const gate = source.indexOf('await backupBeforeMigration(');
    expect(gate).toBeGreaterThan(0);
    expect(gate).toBeLessThan(source.indexOf('await buildIfNeeded();'));
    expect(gate).toBeLessThan(source.indexOf('startCommands(rootDir, port)'));
    expect(source.slice(gate, gate + 400)).toMatch(/outcome === 'failed'[\s\S]*process\.exit\(1\)/);
    const worker = readFileSync(join(__dirname, '..', 'apps', 'worker', 'src', 'main.ts'), 'utf8');
    expect(worker.indexOf('await startAutomaticBackups(')).toBeGreaterThan(0);
    expect(worker.indexOf('await startAutomaticBackups(')).toBeLessThan(worker.indexOf('await migrate(pool)'));
    // Worker tracks the daily backup loop and awaits it during shutdown.
    expect(worker).toContain('daily: dailyBackups');
    expect(worker).toContain('await dailyBackups?.catch');
  });
});

describe('the worker\'s daily backup', () => {
  function clockContext(start: Date, options: { env?: Record<string, string>; deps?: BackupDeps } = {}) {
    let now = start.getTime();
    const logs: string[] = [];
    const failures: unknown[] = [];
    let recovered = 0;
    const context = {
      rootDir: root, env: options.env ?? ENV, dir, database: DB, now: () => new Date(now), deps: options.deps ?? fakeDeps(),
      readInstallId: async () => INSTALL_ID,
      log: (line: string) => logs.push(line),
      failures: { failed: (error: unknown) => failures.push(error), succeeded: () => { recovered += 1; } },
    };
    return { context, logs, failures, recovered: () => recovered, advance: (ms: number) => { now += ms; } };
  }

  test('aborting the daily backup signal cancels an in-flight dump, removes its partial file, and records no fake failure', async () => {
    const stop = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const deps: BackupDeps = {
      ...fakeDeps(),
      async runDump(_exe, _dump, out, _root, options) {
        seenSignal = options?.signal;
        writeFileSync(out, 'partial-bytes');
        stop.abort();
        options?.signal?.throwIfAborted();
        return '';
      },
    };
    const { context, failures } = clockContext(at(2026, 12, 1, 8), { deps });
    const outcome = await dailyBackupTick({ ...context, signal: stop.signal });
    expect(outcome).toBe('cancelled');
    expect(seenSignal).toBe(stop.signal);
    expect(failures).toEqual([]);
    expect(readdirSync(dir).filter(n => n.endsWith('.partial') || n.endsWith('.dump'))).toEqual([]);
    expect(readLastAttempt(dir, DB)).toBeNull();
  });

  test('due when the newest backup of any kind is a day old, or there is none; not while off', () => {
    const now = at(2026, 12, 10, 12);
    expect(dailyBackupDue({ enabled: true, newestAt: null, lastAttempt: null, now })).toBe(true);
    expect(dailyBackupDue({ enabled: true, newestAt: new Date(now.getTime() - DAY_MS + 60_000), lastAttempt: null, now })).toBe(false);
    expect(dailyBackupDue({ enabled: true, newestAt: new Date(now.getTime() - DAY_MS), lastAttempt: null, now })).toBe(true);
    expect(dailyBackupDue({ enabled: false, newestAt: null, lastAttempt: null, now })).toBe(false);
    const failedJustNow: AutomaticAttempt = { kind: 'daily', at: new Date(now.getTime() - 10 * 60_000).toISOString(), ok: false, reason: 'x' };
    expect(dailyBackupDue({ enabled: true, newestAt: null, lastAttempt: failedJustNow, now })).toBe(false);
    expect(dailyBackupDue({ enabled: true, newestAt: null, lastAttempt: failedJustNow, now: new Date(now.getTime() + 60 * 60_000) })).toBe(true);
  });

  test('on a fake clock: one backup at start, none an hour later, the next a day later; old ones pruned', async () => {
    const { context, logs, advance } = clockContext(at(2026, 12, 1, 8));
    expect(await dailyBackupTick(context)).toBe('taken');
    expect(logs[0]).toMatch(/^Daily backup written: backups\/soldeck-soldeck-20261201-080000-daily-install-1a2b3c4d\.dump/);
    advance(60 * 60_000);
    expect(await dailyBackupTick(context)).toBe('not_due');
    advance(DAY_MS - 60 * 60_000);
    expect(await dailyBackupTick(context)).toBe('taken');
    for (let day = 0; day < 10; day++) {
      advance(DAY_MS);
      expect(await dailyBackupTick(context)).toBe('taken');
    }
    expect(listBackups(dir, DB).filter(b => b.kind === 'daily')).toHaveLength(KEEP_DAILY);
  });

  test('a pnpm backup taken today counts: no daily one on top', async () => {
    put(backupFileName(DB, at(2026, 12, 1, 7)));
    const { context } = clockContext(at(2026, 12, 1, 8));
    expect(await dailyBackupTick(context)).toBe('not_due');
  });

  test('a failure is logged with its reason, recorded, never thrown, and tried again an hour later', async () => {
    let broken = true;
    const deps = fakeDeps({ dump: out => { if (broken) throw new Error('Docker did not answer (no answer within 90 seconds)'); writeFileSync(out, 'PGDMP'); } });
    const { context, failures, recovered, advance } = clockContext(at(2026, 12, 1, 8), { deps });
    expect(await dailyBackupTick(context)).toBe('failed');
    expect(String((failures[0] as Error).message)).toContain('Docker did not answer');
    expect(readLastAttempt(dir, DB)).toMatchObject({ kind: 'daily', ok: false, reason: expect.stringContaining('Docker did not answer') });
    advance(30 * 60_000);
    expect(await dailyBackupTick(context)).toBe('not_due');
    broken = false;
    advance(30 * 60_000);
    expect(await dailyBackupTick(context)).toBe('taken');
    expect(recovered()).toBe(1);
    expect(readLastAttempt(dir, DB)).toMatchObject({ kind: 'daily', ok: true });
  });

  test('off: no backup', async () => {
    const { context } = clockContext(at(2026, 12, 1, 8), { env: { ...ENV, SOLDECK_AUTO_BACKUP: 'off' } });
    expect(await dailyBackupTick(context)).toBe('off');
    expect(existsSync(dir)).toBe(false);
  });

  test('the loop: first look after the start delay, then every interval, until stopped', async () => {
    const { context, advance } = clockContext(at(2026, 12, 1, 8));
    const stop = new AbortController();
    const waits: number[] = [];
    await runDailyBackups({
      ...context, signal: stop.signal, firstDelayMs: 120_000, intervalMs: 3_600_000,
      sleep: async ms => {
        waits.push(ms);
        advance(ms);
        if (waits.length === 30) stop.abort();
      },
    });
    expect(waits[0]).toBe(120_000);
    expect(new Set(waits.slice(1))).toEqual(new Set([3_600_000]));
    // 29 looks over 29 hours: the one at the start and one a day later.
    expect(listBackups(dir, DB).map(b => b.kind)).toEqual(['daily', 'daily']);
  });
});

describe('the backups folder is private', () => {
  test('Windows: a folder others can read gets an access list for this user, SYSTEM and Administrators only', async () => {
    const windows = fakeWindows();
    await ensurePrivateBackupFolder(dir, windows.commands);
    const set = windows.calls.find(call => call.includes('/inheritance:r'));
    expect(set).toEqual(['icacls', dir, '/inheritance:r', '/grant:r', `*${FAKE_USER_SID}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F']);
    // Read back as security ids: nobody else is left.
    expect(allowedSids(windows.acl()).sort()).toEqual([FAKE_USER_SID, 'S-1-5-18', 'S-1-5-32-544'].sort());
  });

  test('Windows: an entry set on the folder itself for another account is removed too', async () => {
    const windows = fakeWindows({ acl: `(A;OICI;0x1200a9;;;S-1-5-21-1-2-3-1004)(A;OICIID;FA;;;${FAKE_USER_SID})(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)` });
    await ensurePrivateBackupFolder(dir, windows.commands);
    expect(allowedSids(windows.acl()).sort()).toEqual([FAKE_USER_SID, 'S-1-5-18', 'S-1-5-32-544'].sort());
  });

  test('Windows: icacls and whoami run from System32, never another whoami first on PATH (Git for Windows has one)', async () => {
    const ran: string[] = [];
    const commands = systemPrivacyCommands('win32', async file => { ran.push(file); return { ok: true, stdout: '', stderr: '' }; });
    await commands.run('whoami', []);
    await commands.run('icacls', []);
    const windows = process.env.SystemRoot || process.env.SYSTEMROOT || process.env.windir || 'C:\\Windows';
    expect(ran).toEqual([win32.join(windows, 'System32', 'whoami.exe'), win32.join(windows, 'System32', 'icacls.exe')]);
  });

  test('Windows: refused when the folder stays open, and no backup is written into it', async () => {
    const open = fakeWindows({ refuse: '/grant:r' }).commands;
    await expect(ensurePrivateBackupFolder(dir, open)).rejects.toThrow(/readable by other users.*Access is denied/);
    await expect(writeBackup({ rootDir: root, env: ENV, naming: { kind: 'daily' }, dir, deps: { ...fakeDeps(), privacy: open } }))
      .rejects.toThrow(/readable by other users/);
    expect(readdirSync(dir).filter(n => n.endsWith('.dump'))).toEqual([]);
  });

  test.skipIf(process.platform === 'win32')('macOS/Linux: the folder is 0700 and the backup 0600', async () => {
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    const written = await writeBackup({
      rootDir: root, env: ENV, naming: { kind: 'daily' }, dir, deps: { ...fakeDeps(), privacy: { platform: process.platform, run: async () => ({ ok: true, stdout: '', stderr: '' }) } },
    });
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(written.file).mode & 0o077).toBe(0);
  });
});

describe('what pnpm doctor and the Status page say', () => {
  const now = at(2026, 12, 10, 12);
  const newest = (hoursOld: number, kind: BackupFileInfo['kind'] = 'daily') => ({
    name: backupFileName(DB, new Date(now.getTime() - hoursOld * 3_600_000), kind === 'pre-migration' ? { kind, schemaVersion: 58 } : { kind }),
    kind, takenAt: new Date(now.getTime() - hoursOld * 3_600_000), size: 2_400_000,
  });

  test('all well: the newest backup\'s file, age and kind', () => {
    const report = backupStatusReport({ enabled: true, newest: newest(5), lastAttempt: null, now });
    expect(report.status).toBe('ok');
    expect(report.summary).toBe('newest backup backups/soldeck-soldeck-20261210-070000-daily.dump, 5 hours old (daily automatic backup)');
    expect(backupCheckResult(report)).toEqual({
      title: 'Backups', status: 'pass',
      detail: 'newest backup backups/soldeck-soldeck-20261210-070000-daily.dump, 5 hours old (daily automatic backup); automatic backups on (daily, and before each schema upgrade)',
    });
  });

  test('backups of an earlier database next to the current database\'s own are a note: the check passes and names them', () => {
    const otherInstalls = [{ install: 'aaaaaaaa', count: 3, newestAt: at(2026, 12, 1, 3) }];
    const report = backupStatusReport({ enabled: true, newest: newest(5), lastAttempt: null, otherInstalls, now });
    expect(report).toMatchObject({ status: 'ok', warnings: [] });
    const note = 'backups/ also holds 3 backups of an earlier database with the same name (install aaaaaaaa), the newest from 2026-12-01 03:00. '
      + 'Soldeck never deletes them. Delete them when you no longer need them.';
    expect(report.notes).toEqual([note]);
    expect(backupCheckResult(report)).toEqual({
      title: 'Backups', status: 'pass',
      detail: 'newest backup backups/soldeck-soldeck-20261210-070000-daily.dump, 5 hours old (daily automatic backup); automatic backups on (daily, and before each schema upgrade). '
        + note,
    });
    // The only backups there are: a warning.
    const only = backupStatusReport({ enabled: true, newest: null, lastAttempt: null, otherInstalls, now });
    expect(only.status).toBe('warn');
    expect(only.notes).toEqual([]);
    expect(only.warnings.join(' ')).toContain('If that database was lost, restore one of them');
    expect(backupCheckResult(only).status).toBe('warn');
  });

  test('older than 2 days, a failed attempt with its reason, turned off, none at all', () => {
    const stale = backupStatusReport({ enabled: true, newest: newest(73, 'manual'), lastAttempt: null, now });
    expect(stale.warnings).toEqual(['The newest backup is 3 days old. The worker takes one a day while it runs: check that it runs (pnpm start), or run pnpm backup.']);
    const failed = backupStatusReport({
      enabled: true, newest: newest(20), now,
      lastAttempt: { kind: 'daily', at: new Date(now.getTime() - 2 * 3_600_000).toISOString(), ok: false, reason: 'pg_dump was not found.', fix: ['install the PostgreSQL client tools'] },
    });
    expect(failed.warnings).toEqual(['The last automatic daily backup failed (2 hours ago): pg_dump was not found. To fix: install the PostgreSQL client tools.']);
    expect(backupCheckResult(failed)).toMatchObject({ status: 'warn', detail: expect.stringContaining('pg_dump was not found') });
    const off = backupStatusReport({ enabled: false, newest: newest(1), lastAttempt: null, now });
    expect(off.warnings[0]).toMatch(/^Automatic backups are off \(SOLDECK_AUTO_BACKUP=off in \.env\)/);
    const none = backupStatusReport({ enabled: true, newest: null, lastAttempt: null, now });
    expect(none.summary).toBe('no backup of this database yet');
    expect(none.warnings).toEqual(['Without a backup, a lost database cannot be brought back. The worker takes the first a few minutes after it starts; or run pnpm backup now.']);
  });

  test('read from the folder: the newest of any kind for the database Soldeck uses', () => {
    put(backupFileName(DB, at(2026, 12, 9, 1), { kind: 'daily' }));
    put(backupFileName(DB, at(2026, 12, 9, 2), { kind: 'pre-migration', schemaVersion: 58 }));
    put(backupFileName('other', at(2026, 12, 10, 1)));
    writeFileSync(attemptFile(dir, DB), JSON.stringify({ kind: 'daily', at: at(2026, 12, 10, 11).toISOString(), ok: false, reason: 'disk full' }));
    const report = readBackupStatus({ rootDir: root, env: ENV, now });
    expect(report.newest).toMatchObject({ file: 'backups/soldeck-soldeck-20261209-020000-before-upgrade-v58.dump', kind: 'pre-migration', schemaVersion: 58 });
    expect(report.warnings.join(' ')).toContain('disk full');
  });
});

test('the files of this feature are not ignored by git (.gitignore ignores every folder named backups)', () => {
  const files = [
    'apps/web/src/app/api/backup-status/route.ts', 'apps/web/src/components/backup-status.tsx', 'apps/worker/src/automatic-backups.ts',
    'scripts/soldeck/backup-files.ts', 'scripts/soldeck/backup-policy.ts', 'scripts/soldeck/backup-run.ts',
  ];
  const repo = join(__dirname, '..');
  for (const file of files) expect(existsSync(join(repo, file)), file).toBe(true);
  const ignored = spawnSync('git', ['check-ignore', ...files], { cwd: repo, encoding: 'utf8' });
  expect(ignored.stdout.trim()).toBe('');
});
