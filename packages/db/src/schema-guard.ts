import type { PoolClient } from 'pg';
import { DATABASE_SCHEMA_VERSION } from './schema-version';

/**
 * The two databases `migrate()` refuses before changing anything (see docs/upgrading.md):
 * - `newer`: the database was migrated by a newer Soldeck. Older code would run on a schema it does
 *   not know, without the newer safety checks, so it stops instead.
 * - `foreign`: the database has tables but no Soldeck history at all. It belongs to something else
 *   (or to a Soldeck from before migrations were recorded); Soldeck does not add its tables to it.
 */
export class UnsupportedDatabaseError extends Error {
  readonly code = 'unsupported_database';
  constructor(readonly kind: 'newer' | 'foreign', readonly databaseVersion: number | null, message: string) {
    super(message);
    this.name = 'UnsupportedDatabaseError';
  }
}

export function newerDatabaseMessage(databaseVersion: number, codeVersion = DATABASE_SCHEMA_VERSION): string {
  return `This database was last used by a newer version of Soldeck (database schema version ${databaseVersion}; ` +
    `this version of Soldeck knows versions up to ${codeVersion}). An older Soldeck cannot run on a newer database. ` +
    'Update this copy of Soldeck to the latest release (docs/upgrading.md), or restore the backup you took before upgrading ' +
    'and run the version that made it. See docs/upgrading.md.';
}

export function foreignDatabaseMessage(tableCount: number): string {
  return `This database already has ${tableCount} table${tableCount === 1 ? '' : 's'} but was never set up by Soldeck, ` +
    'so Soldeck will not add its own tables to it. Point DATABASE_URL at an empty database (or remove DATABASE_URL ' +
    'to use the bundled one), or restore a Soldeck backup into it. See docs/upgrading.md.';
}

/**
 * Runs inside migrate()'s first transaction, before anything is created. Refuses a database migrated
 * by a newer Soldeck, and a non-empty database with no Soldeck history. An empty database, or any
 * Soldeck database at or below this version, passes.
 */
export async function assertDatabaseSupported(client: PoolClient, codeVersion = DATABASE_SCHEMA_VERSION): Promise<void> {
  const { rows: [state] } = await client.query<{ tracked: boolean; tables: number }>(`SELECT
      to_regclass('soldeck_migrations') IS NOT NULL AS tracked,
      (SELECT count(*)::int FROM pg_catalog.pg_tables WHERE schemaname = current_schema()) AS tables`);
  if (!state.tracked) {
    if (state.tables > 0) throw new UnsupportedDatabaseError('foreign', null, foreignDatabaseMessage(state.tables));
    return;
  }
  const { rows: [row] } = await client.query<{ version: number | null }>('SELECT max(version) AS version FROM soldeck_migrations');
  const version = row?.version ?? null;
  if (version !== null && version > codeVersion) {
    throw new UnsupportedDatabaseError('newer', version, newerDatabaseMessage(version, codeVersion));
  }
}
