import type { Pool } from 'pg';
import { INSTALL_CONFLICT_GUARDED_TABLES, INSTALL_CONFLICT_SQLSTATE } from './047-install-id';
import { INSTALL_CONFLICT_OVERRIDE_SETTING } from './050-install-conflict-override';

/**
 * Round 17: the work a user started after accepting the `copied_database` warning remembers it, so
 * the worker (and the OpenTofu runner's marker check) does not refuse later what the user confirmed.
 * Additive only: one new column, `confirmed_overrides text[] NOT NULL DEFAULT '{}'`, on each table
 * that starts work on an environment, and a new body for the guard trigger's function (no table
 * or trigger changes). When the transaction confirmed the warning for `NEW.environment_id` (see
 * migration 050), the trigger lets the row in and records `copied_database` on it.
 */
export const confirmedOverridesMigrationSql = `
  ${INSTALL_CONFLICT_GUARDED_TABLES.map(table =>
    `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS confirmed_overrides text[] NOT NULL DEFAULT '{}';`).join('\n  ')}

  CREATE OR REPLACE FUNCTION soldeck_refuse_install_conflict() RETURNS trigger LANGUAGE plpgsql AS $fn$
  DECLARE
    found record;
    confirmed text := coalesce(current_setting('${INSTALL_CONFLICT_OVERRIDE_SETTING}', true), '');
  BEGIN
    IF NEW.environment_id IS NULL THEN
      RETURN NEW;
    END IF;
    IF confirmed <> '' AND NEW.environment_id::text = ANY (string_to_array(confirmed, ',')) THEN
      IF NOT ('copied_database' = ANY (NEW.confirmed_overrides)) THEN
        NEW.confirmed_overrides := array_append(NEW.confirmed_overrides, 'copied_database');
      END IF;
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

export async function migrateConfirmedOverrides(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532051)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 51');
    if (!applied.rowCount) {
      await client.query(confirmedOverridesMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (51)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
