import type { Pool } from 'pg';

export async function migrateMigrationRecoveryCorrelation(pool: Pool): Promise<void> {
  await pool.query(`
    ALTER TABLE deployments ADD COLUMN IF NOT EXISTS migration_correlation_id uuid;
    INSERT INTO soldeck_migrations (version) VALUES (24) ON CONFLICT DO NOTHING;
  `);
}
