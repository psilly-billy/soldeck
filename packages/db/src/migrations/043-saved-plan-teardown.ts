import type { Pool } from 'pg';

export const savedPlanTeardownMigrationSql = `
  ALTER TABLE environment_teardowns
    ADD COLUMN plan_ref uuid,
    ADD COLUMN plan_digest text,
    ADD COLUMN confirmed_plan_digest text,
    ADD COLUMN recovery_reason text,
    DROP CONSTRAINT environment_teardowns_status_check,
    ADD CHECK (status IN ('planning', 'awaiting_confirmation', 'destroying', 'auditing',
      'destroyed', 'failed', 'recovery_required'));
  DROP INDEX environment_teardown_active_environment;
  CREATE UNIQUE INDEX environment_teardown_active_environment
    ON environment_teardowns (organization_id, environment_id)
    WHERE status IN ('planning', 'awaiting_confirmation', 'destroying', 'auditing', 'recovery_required');

  UPDATE environment_teardowns
  SET status = 'recovery_required',
      recovery_reason = 'This teardown predates saved plans. Create a fresh plan to continue.',
      confirmation_token = NULL, confirmed_at = NULL
  WHERE status IN ('awaiting_confirmation', 'destroying');
`;

export async function migrateSavedPlanTeardown(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532043)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 43');
    if (!applied.rowCount) {
      await client.query(savedPlanTeardownMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (43)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
