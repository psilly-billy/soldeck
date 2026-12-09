import type { Pool } from 'pg';

/**
 * A waiting change can be discarded, and a Protected Environment keeps reviewing when it is lowered.
 *
 * - `structural_changes.status` and `environment_teardowns.status` accept `discarded`: someone
 *   chose not to apply a change (or teardown) that waited for approval. Nothing reached Google Cloud,
 *   the Environment is free again, and the row stays as a record of the decision.
 * - `environments.review_changes` is set for every Protected Environment. A Protected Environment
 *   always reviews its changes, whatever the column says; Environments made Protected before the
 *   column existed had it false, so lowering one to Standard would have stopped reviewing without
 *   asking. Lowering now keeps reviewing on unless the request turns it off (which asks first).
 *
 * Additive: one more allowed status and a data fix that changes no behaviour of a Protected
 * Environment. Stop any older Soldeck process using this database before upgrading: it does not
 * know the new status. Safe to run again.
 */
export const discardWaitingChangesMigrationSql = `
  DO $$
  DECLARE
    constraint_rec record;
  BEGIN
    FOR constraint_rec IN
      SELECT conrelid::regclass AS child, conname FROM pg_constraint
      WHERE contype = 'c' AND conrelid IN ('structural_changes'::regclass, 'environment_teardowns'::regclass)
        AND pg_get_constraintdef(oid) LIKE '%status%'
        AND pg_get_constraintdef(oid) LIKE '%awaiting_confirmation%'
    LOOP
      EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', constraint_rec.child, constraint_rec.conname);
    END LOOP;
  END $$;
  ALTER TABLE structural_changes ADD CONSTRAINT structural_changes_status_check
    CHECK (status IN ('draft', 'planning', 'awaiting_confirmation', 'applying', 'succeeded', 'failed',
      'recovery_required', 'discarded'));
  ALTER TABLE environment_teardowns ADD CONSTRAINT environment_teardowns_status_check
    CHECK (status IN ('planning', 'awaiting_confirmation', 'destroying', 'auditing', 'destroyed', 'failed',
      'recovery_required', 'discarded'));
  UPDATE environments SET review_changes = true WHERE protection_tier = 'protected' AND NOT review_changes;
`;

export async function migrateDiscardWaitingChanges(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532058)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 58');
    if (!applied.rowCount) {
      await client.query(discardWaitingChangesMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (58)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
