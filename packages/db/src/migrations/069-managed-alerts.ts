import type { Pool } from 'pg';

/**
 * Alerts are a kind of Managed Resource (`alert`, packages/core/src/alerts.ts).
 *
 * Additive only: one more value in the CHECK constraint of `managed_resources.resource_type`. Every
 * value allowed before is still allowed, no row is rewritten, and no table, column or index is added
 * or removed. Alerts are never discovered, so `external_resources` and `drift_review_items` keep
 * their kinds. An older Soldeck refuses to start against this schema (schema-guard.ts).
 */
export const managedAlertsMigrationSql = `
  ALTER TABLE managed_resources
    DROP CONSTRAINT IF EXISTS managed_resources_resource_type_check,
    ADD CONSTRAINT managed_resources_resource_type_check
      CHECK (resource_type IN ('service', 'job', 'database', 'secret', 'bucket', 'topic', 'alert'));
`;

export async function migrateManagedAlerts(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532069)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 69');
    if (!applied.rowCount) {
      await client.query(managedAlertsMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (69)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
