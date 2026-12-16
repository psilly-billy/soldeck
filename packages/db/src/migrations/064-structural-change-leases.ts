import type { Pool } from 'pg';

/**
 * A lease for the structural worker. Additive only: two nullable columns, no existing row, column or
 * constraint changes.
 *
 * - `structural_changes.worker_lease_token`, `worker_lease_expires_at`: the run that plans, applies
 *   or recovers the change. The worker holds no database transaction while OpenTofu runs: it claims
 *   the change in a short transaction, renews the lease while OpenTofu runs, and records the outcome
 *   only while the lease is still its own (structural-worker.ts). A lease that ran out belongs to a
 *   run that stopped; the next delivery of the job, or the sweep for changes whose job died, takes
 *   the change over. NULL (every existing row) means no run holds it.
 *
 * An older Soldeck refuses to start against this schema (schema-guard.ts).
 */
export const structuralChangeLeasesMigrationSql = `
  ALTER TABLE structural_changes
    ADD COLUMN IF NOT EXISTS worker_lease_token uuid,
    ADD COLUMN IF NOT EXISTS worker_lease_expires_at timestamptz;
`;

export async function migrateStructuralChangeLeases(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532064)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 64');
    if (!applied.rowCount) {
      await client.query(structuralChangeLeasesMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (64)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
