import type { Pool } from 'pg';

/**
 * What an apply that did not finish tried to set. Additive only: one new column on
 * `managed_resources`, an empty list on every existing row.
 *
 * `attempted_specs` is the list of specs this resource had in each apply since its environment's last
 * successful apply that failed, ended with an unknown outcome (and was then resumed, abandoned or left
 * waiting), or whose job stopped. Such an apply may have written some of its settings to Google Cloud
 * before it stopped, while `applied_spec` still holds the last successful one. The planner counts the
 * variables, database flags and lifecycle rules of these specs as Soldeck's, like those of
 * `applied_spec`: a setting Soldeck may have written is never kept afterwards as if it had been set
 * outside Soldeck. The next successful apply of the environment plans every resource with these
 * settings counted as Soldeck's, so it empties the list of every resource of the environment.
 *
 * An older Soldeck refuses to start against this schema (schema-guard.ts).
 */
export const attemptedSpecsMigrationSql = `
  ALTER TABLE managed_resources ADD COLUMN IF NOT EXISTS attempted_specs jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(attempted_specs) = 'array');
`;

export async function migrateAttemptedSpecs(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532062)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 62');
    if (!applied.rowCount) {
      await client.query(attemptedSpecsMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (62)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
