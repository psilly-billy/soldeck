import type { Pool } from 'pg';

/**
 * Pub/Sub topics are a kind of Managed Resource (`topic`, packages/core/src/topics.ts).
 *
 * Additive only: one more value in the CHECK constraint of `managed_resources.resource_type`. Every
 * value allowed before is still allowed, no row is rewritten, and no table, column or index is added
 * or removed. Topics are never discovered, so `external_resources` and `drift_review_items` keep
 * their kinds. An older Soldeck refuses to start against this schema (schema-guard.ts).
 */
export const managedTopicsMigrationSql = `
  ALTER TABLE managed_resources
    DROP CONSTRAINT IF EXISTS managed_resources_resource_type_check,
    ADD CONSTRAINT managed_resources_resource_type_check
      CHECK (resource_type IN ('service', 'job', 'database', 'secret', 'bucket', 'topic'));
`;

export async function migrateManagedTopics(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532067)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 67');
    if (!applied.rowCount) {
      await client.query(managedTopicsMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (67)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
