import type { Pool } from 'pg';
import { INSTALL_CONFLICT_SQLSTATE } from './047-install-id';

/**
 * Round 17: work on an environment that came from a copied database is an overridable warning
 * (`copied_database`), not a lock. Replaces the guard trigger's function only (no table changes):
 * it still refuses, unless the same transaction confirmed the warning for that environment by
 * setting `soldeck.install_conflict_override` (transaction-local, via
 * `allowInstallConflictInTransaction` in packages/db/src/install-identity.ts) to a comma-separated
 * list of environment ids that contains `NEW.environment_id`.
 */
export const INSTALL_CONFLICT_OVERRIDE_SETTING = 'soldeck.install_conflict_override';

export const installConflictOverrideMigrationSql = `
  CREATE OR REPLACE FUNCTION soldeck_refuse_install_conflict() RETURNS trigger LANGUAGE plpgsql AS $fn$
  DECLARE
    found record;
    confirmed text := coalesce(current_setting('${INSTALL_CONFLICT_OVERRIDE_SETTING}', true), '');
  BEGIN
    IF NEW.environment_id IS NULL THEN
      RETURN NEW;
    END IF;
    IF confirmed <> '' AND NEW.environment_id::text = ANY (string_to_array(confirmed, ',')) THEN
      RETURN NEW;
    END IF;
    SELECT * INTO found FROM soldeck_environment_install_conflict(NEW.organization_id, NEW.environment_id);
    IF found.kind IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = '${INSTALL_CONFLICT_SQLSTATE}', MESSAGE = 'install_conflict',
        DETAIL = found.kind || ':' || found.other_install_id;
    END IF;
    RETURN NEW;
  END
  $fn$;
`;

export async function migrateInstallConflictOverride(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532050)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 50');
    if (!applied.rowCount) {
      await client.query(installConflictOverrideMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (50)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
