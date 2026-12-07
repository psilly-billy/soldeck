import type { Pool } from 'pg';

export async function migrateGitWebhookDelivery(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532025)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 25');
    if (!applied.rowCount) {
      await client.query(`
        ALTER TABLE deployment_sources ADD COLUMN IF NOT EXISTS last_webhook_delivery jsonb;
        WITH latest AS (
          SELECT DISTINCT ON (d.organization_id, d.environment_id, d.managed_resource_id)
            d.organization_id, d.environment_id, d.managed_resource_id, d.webhook_delivery, d.id, d.commit_sha, d.created_at
          FROM deployments d JOIN deployment_sources s USING (organization_id, environment_id, managed_resource_id)
          WHERE d.webhook_delivery IS NOT NULL AND d.source_config->>'repo' = s.config->>'repo'
            AND d.source_config->>'branch' = s.config->>'branch'
          ORDER BY d.organization_id, d.environment_id, d.managed_resource_id, d.created_at DESC, d.id DESC
        )
        UPDATE deployment_sources s SET last_webhook_delivery = jsonb_build_object('id', latest.webhook_delivery,
          'deploymentId', latest.id, 'commitSha', latest.commit_sha, 'receivedAt', latest.created_at, 'outcome', 'queued')
        FROM latest WHERE (s.organization_id, s.environment_id, s.managed_resource_id) =
          (latest.organization_id, latest.environment_id, latest.managed_resource_id);
        INSERT INTO soldeck_migrations (version) VALUES (25);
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
