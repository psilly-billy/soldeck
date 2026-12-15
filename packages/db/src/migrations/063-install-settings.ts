import type { Pool } from 'pg';

/**
 * Settings of this whole install. Additive only: one new singleton table, no existing column, row or
 * constraint changes.
 *
 * - `soldeck_install_settings.cost_confirmation_usd`: Soldeck asks "Are you sure?" before a change
 *   whose estimated fixed charges rise by more than this many US dollars a month (Settings, default
 *   100). No row means the default, so a database restored from before this table reads the default.
 *
 * An older Soldeck refuses to start against this schema (schema-guard.ts).
 */
export const installSettingsMigrationSql = `
  CREATE TABLE IF NOT EXISTS soldeck_install_settings (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    cost_confirmation_usd integer NOT NULL DEFAULT 100
      CHECK (cost_confirmation_usd >= 0 AND cost_confirmation_usd <= 100000),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
`;

export async function migrateInstallSettings(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532063)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 63');
    if (!applied.rowCount) {
      await client.query(installSettingsMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (63)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
