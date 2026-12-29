import type { Pool } from 'pg';

/**
 * What the signed-in account may do with budgets on a project's billing account, read with the
 * billing figures and kept beside them (`billing_cost_snapshots.budget_access`, packages/db/src/billing.ts).
 *
 * Additive only: one nullable column. No row is rewritten; NULL reads as "not known yet" until the
 * next billing read fills it in.
 */
export const billingBudgetAccessMigrationSql = `
  ALTER TABLE billing_cost_snapshots ADD COLUMN IF NOT EXISTS budget_access jsonb;
`;

export async function migrateBillingBudgetAccess(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532068)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 68');
    if (!applied.rowCount) {
      await client.query(billingBudgetAccessMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (68)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
