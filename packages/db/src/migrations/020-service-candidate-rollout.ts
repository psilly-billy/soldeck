import type { Pool } from 'pg';

export async function migrateServiceCandidateRollout(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532020)');
    await client.query(`
      ALTER TABLE deployments
        ADD COLUMN IF NOT EXISTS rollout_mode text NOT NULL DEFAULT 'automatic'
          CHECK (rollout_mode IN ('automatic', 'candidate')),
        ADD COLUMN IF NOT EXISTS promotion_generation integer,
        ADD COLUMN IF NOT EXISTS service_rollout jsonb;
      INSERT INTO soldeck_migrations (version) VALUES (20) ON CONFLICT DO NOTHING;
    `);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
