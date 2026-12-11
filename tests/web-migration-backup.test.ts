/**
 * The web app backs its database up before it upgrades the schema, as `pnpm start` and the worker do
 * (docs/backup-and-restore.md), so `pnpm dev` is covered too: when the backup fails it does not migrate;
 * when `pnpm start` already decided (SOLDECK_MIGRATION_BACKUP_CHECKED=1) it takes none. Runs the web app's
 * real runtime against a real throw-away database one schema version behind. pg_dump is a fake (it writes
 * the file or fails with the message the real one gives); the schema is read from the real database.
 */
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, inject, test, vi } from 'vitest';
import { createDatabase } from '../packages/db/src/index';
import { DATABASE_SCHEMA_VERSION } from '../packages/db/src/schema-version';
import type { ComposeContainerState } from '../scripts/soldeck/backup-commands';
import { backupBeforeMigration, type BackupDeps } from '../scripts/soldeck/backup-run';
import { backupBeforeWebMigration, MigrationBackupRefused, setWebMigrationBackupForTests } from '../apps/web/src/migration-backup';
import { fakeWindows, PRIVATE } from './fake-icacls';
import { createTestDatabase, type TestDatabase } from './test-database';

let database: TestDatabase;
let folder: string;
const opened: Array<{ boss: { stop(options: { close: boolean }): Promise<void> }; pool: { end(): Promise<void> } }> = [];

/** A database at the schema version before this checkout's: the newest migration's row and table removed. */
async function oneVersionBehind(url: string) {
  const pool = createDatabase(url);
  try {
    await pool.query('DELETE FROM soldeck_migrations WHERE version = $1', [DATABASE_SCHEMA_VERSION]);
    await pool.query('DROP TABLE IF EXISTS environment_records_copies');
  } finally {
    await pool.end();
  }
}

async function schemaVersion(url: string): Promise<number> {
  const pool = createDatabase(url);
  try {
    return (await pool.query<{ v: number }>('SELECT max(version) AS v FROM soldeck_migrations')).rows[0]!.v;
  } finally {
    await pool.end();
  }
}

/** pg_dump on this computer (the database is named by DATABASE_URL, not the bundled one). */
function fakeDump(dump: (out: string) => void, calls: string[]): BackupDeps {
  return {
    findExecutable: name => (name === 'pg_dump' ? '/fake/pg_dump' : null),
    composeContainerState: async (): Promise<ComposeContainerState> => ({ state: 'not_running' } as ComposeContainerState),
    runDump: async (_program, _command, out) => {
      calls.push(out);
      dump(out);
      return '';
    },
    // icacls/whoami as they answer for a folder nobody else can read.
    privacy: fakeWindows({ acl: PRIVATE }).commands,
  };
}

async function openRuntime() {
  vi.resetModules();
  const { getRuntime } = await import('../apps/web/src/runtime');
  const runtime = await getRuntime();
  opened.push(runtime);
  return runtime;
}

beforeEach(async () => {
  const created = await createTestDatabase({ template: inject('soldeckTemplateDatabase') });
  database = created;
  if (!created.migrated) {
    const pool = createDatabase(database.url);
    const { migrate } = await import('../packages/db/src/index');
    await migrate(pool);
    await pool.end();
  }
  await oneVersionBehind(database.url);
  folder = mkdtempSync(join(tmpdir(), 'soldeck-web-backup-'));
  vi.stubEnv('DATABASE_URL', database.url);
  vi.stubEnv('SOLDECK_USE_FAKE_CLOUD', 'true');
  vi.stubEnv('SOLDECK_MIGRATION_BACKUP_CHECKED', '');
  vi.stubEnv('SOLDECK_SKIP_BACKUP', '');
  vi.stubEnv('SOLDECK_AUTO_BACKUP', '');
});

afterEach(async () => {
  for (const runtime of opened.splice(0)) {
    await runtime.boss.stop({ close: true }).catch(() => {});
    await runtime.pool.end().catch(() => {});
  }
  setWebMigrationBackupForTests(null);
  vi.unstubAllEnvs();
  await database.drop();
  rmSync(folder, { recursive: true, force: true });
});

describe('the web app backs up before it upgrades the schema', () => {
  test('a failed backup stops the upgrade: nothing is migrated, the reason and the skip flag are printed, and it is not tried on every request', async () => {
    const calls: string[] = [];
    const deps = fakeDump(() => { throw new Error('pg_dump: error: connection to server failed: FATAL: too many connections'); }, calls);
    setWebMigrationBackupForTests(input => backupBeforeMigration({ ...input, deps, dir: folder }));
    const printed: string[] = [];
    const error = vi.spyOn(console, 'error').mockImplementation(line => { printed.push(String(line)); });
    try {
      await expect(openRuntime()).rejects.toMatchObject({ name: 'MigrationBackupRefused' });
      await expect(openRuntime()).rejects.toMatchObject({ name: 'MigrationBackupRefused' });
    } finally {
      error.mockRestore();
    }
    expect(calls).toHaveLength(1);
    expect(await schemaVersion(database.url)).toBe(DATABASE_SCHEMA_VERSION - 1);
    expect(printed.join('\n')).toContain(`from version ${DATABASE_SCHEMA_VERSION - 1} to ${DATABASE_SCHEMA_VERSION}), and that backup failed.`);
    expect(printed.join('\n')).toContain('SOLDECK_SKIP_BACKUP=1');
    expect(readdirSync(folder).filter(name => name.endsWith('.dump') || name.endsWith('.partial'))).toEqual([]);
  });

  test('a backup that works is taken before the upgrade, named for the version it holds', async () => {
    const calls: string[] = [];
    let versionWhenDumped = 0;
    const deps = fakeDump(out => writeFileSync(out, 'PGDMP fake custom-format dump'), calls);
    setWebMigrationBackupForTests(async input => {
      versionWhenDumped = await schemaVersion(database.url);
      return backupBeforeMigration({ ...input, deps, dir: folder });
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await openRuntime();
    } finally {
      log.mockRestore();
    }
    expect(calls).toHaveLength(1);
    expect(versionWhenDumped).toBe(DATABASE_SCHEMA_VERSION - 1);
    // Named with the database's install id, read from the real database (backup-commands.ts).
    expect(readdirSync(folder).filter(name => new RegExp(`-before-upgrade-v${DATABASE_SCHEMA_VERSION - 1}-install-[0-9a-f]{8}\\.dump$`).test(name))).toHaveLength(1);
    expect(await schemaVersion(database.url)).toBe(DATABASE_SCHEMA_VERSION);
  });

  test('started by pnpm start, which backed up already: no second backup', async () => {
    vi.stubEnv('SOLDECK_MIGRATION_BACKUP_CHECKED', '1');
    const backup = vi.fn();
    setWebMigrationBackupForTests(backup);
    await openRuntime();
    expect(backup).not.toHaveBeenCalled();
    expect(await schemaVersion(database.url)).toBe(DATABASE_SCHEMA_VERSION);
  });

  test('pnpm doctor, for a database one version behind, says that pnpm start backs it up before the upgrade', async () => {
    const { checkDatabase } = await import('../scripts/soldeck/checks');
    const result = await checkDatabase(database.url, process.cwd(), false);
    expect(result).toMatchObject({ status: 'warn' });
    expect(result.detail).toContain(`schema version ${DATABASE_SCHEMA_VERSION - 1}; this checkout expects ${DATABASE_SCHEMA_VERSION}`);
    expect(result.fix).toEqual(['Restart the worker or web app (pnpm start); they apply migrations at startup, and pnpm start backs the database up first (backups/)']);
  });

  test('the explanation names the command the user runs', async () => {
    const failed = async () => ({ outcome: 'failed' as const, fromVersion: 59, error: Object.assign(new Error('Docker did not answer'), { name: 'BackupFailed', fix: [] }) });
    const lines: string[] = [];
    await expect(backupBeforeWebMigration({ env: { NODE_ENV: 'development' }, rootDir: folder, backup: failed as never, error: line => lines.push(line) }))
      .rejects.toBeInstanceOf(MigrationBackupRefused);
    expect(lines.join('\n')).toContain('Then run pnpm dev again.');
  });
});
