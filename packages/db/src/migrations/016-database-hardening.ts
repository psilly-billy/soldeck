import type { Pool } from 'pg';

export async function migrateDatabaseHardening(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532016)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 16');
    if (!applied.rowCount) {
      await client.query(`
        DO $$
        DECLARE
          constraint_rec record;
        BEGIN
          FOR constraint_rec IN
            SELECT conname FROM pg_constraint
            WHERE conrelid = 'structural_changes'::regclass
              AND contype = 'c'
              AND pg_get_constraintdef(oid) LIKE '%awaiting_confirmation%'
          LOOP
            EXECUTE format('ALTER TABLE structural_changes DROP CONSTRAINT %I', constraint_rec.conname);
          END LOOP;
        END $$;

        ALTER TABLE structural_changes
          ADD CONSTRAINT structural_changes_status_check
            CHECK (status IN ('draft', 'planning', 'awaiting_confirmation', 'applying', 'succeeded', 'failed', 'recovery_required')),
          ADD COLUMN IF NOT EXISTS recovery_reason text,
          ADD COLUMN IF NOT EXISTS recovery_plan_ref text,
          ADD COLUMN IF NOT EXISTS held_for_admin_mutation_id uuid;

        DROP INDEX IF EXISTS structural_change_active_environment;
        CREATE UNIQUE INDEX structural_change_active_environment
          ON structural_changes (organization_id, environment_id)
          WHERE status IN ('planning', 'awaiting_confirmation', 'applying', 'recovery_required');

        DO $$
        DECLARE
          constraint_rec record;
        BEGIN
          FOR constraint_rec IN
            SELECT conname FROM pg_constraint
            WHERE conrelid = 'database_admin_mutations'::regclass
              AND contype = 'c'
              AND pg_get_constraintdef(oid) LIKE '%submission_unknown%'
          LOOP
            EXECUTE format('ALTER TABLE database_admin_mutations DROP CONSTRAINT %I', constraint_rec.conname);
          END LOOP;
        END $$;

        ALTER TABLE database_admin_mutations
          ADD CONSTRAINT database_admin_mutations_stage_check
            CHECK (stage IN (
              'reserved', 'validating', 'staging_secret', 'secret_staged',
              'preparing_cutover', 'awaiting_cutover_approval', 'cutover_approved',
              'submitting', 'polling', 'sql_succeeded',
              'publishing_secret', 'secret_published', 'rollout_pending', 'rolling_out',
              'awaiting_manual_cutover', 'complete', 'submission_unknown', 'recovery_required'
            )),
          ADD COLUMN IF NOT EXISTS cutover_strategy text
            CHECK (cutover_strategy IS NULL OR cutover_strategy IN ('managed_maintenance', 'manual_maintenance')),
          ADD COLUMN IF NOT EXISTS maintenance_acknowledged boolean NOT NULL DEFAULT false,
          ADD COLUMN IF NOT EXISTS cutover_plan_change_id uuid,
          ADD COLUMN IF NOT EXISTS cutover_plan_digest text,
          ADD COLUMN IF NOT EXISTS cutover_consumers jsonb,
          ADD COLUMN IF NOT EXISTS cutover_approved_by text,
          ADD COLUMN IF NOT EXISTS cutover_approved_at timestamptz,
          ADD COLUMN IF NOT EXISTS cutover_approval_digest text,
          ADD COLUMN IF NOT EXISTS recovery_evidence jsonb,
          ADD COLUMN IF NOT EXISTS failure_reason text;

        UPDATE database_admin_mutations
          SET status = 'recovery_required',
              stage = 'recovery_required',
              recovery_code = 'CUTOVER_APPROVAL_REQUIRED',
              reconcile_after = NULL,
              updated_at = clock_timestamp()
          WHERE kind = 'rotate_password'
            AND status = 'running'
            AND cutover_approved_at IS NULL
            AND stage IN ('reserved', 'validating', 'staging_secret', 'secret_staged');

        INSERT INTO soldeck_migrations (version) VALUES (16);
      `);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
