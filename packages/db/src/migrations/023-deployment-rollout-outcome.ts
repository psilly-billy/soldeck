import type { Pool } from 'pg';

export async function migrateDeploymentRolloutOutcome(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532023)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 23');
    if (!applied.rowCount) {
      await client.query(`
        ALTER TABLE deployments
          ADD COLUMN IF NOT EXISTS rollout_outcome text CHECK (rollout_outcome IN ('staged', 'promoted')),
          ADD COLUMN IF NOT EXISTS rollout_reason text;
        UPDATE deployments d SET rollout_outcome = CASE a.details->>'promoted' WHEN 'true' THEN 'promoted' ELSE 'staged' END
          FROM audit_log a, managed_resources mr
          WHERE d.status = 'succeeded' AND d.rollout_outcome IS NULL AND mr.resource_type = 'service'
            AND (mr.organization_id, mr.environment_id, mr.id) = (d.organization_id, d.environment_id, d.managed_resource_id)
            AND a.organization_id = d.organization_id AND a.environment_id = d.environment_id
            AND a.action = 'deployment_completed' AND a.details->>'deploymentId' = d.id::text
            AND jsonb_typeof(a.details->'promoted') = 'boolean';
        INSERT INTO soldeck_migrations (version) VALUES (23);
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
