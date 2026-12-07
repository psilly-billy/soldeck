import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { migrateBillingCost } from '../packages/db/src/migrations/037-billing-cost';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src';
import { createHarness } from './harness';

test('migration 037 runs once under concurrent startup and enforces tenant and identifier constraints', async () => {
  const { pool, targets, close } = await createHarness();
  try {
    const target = await targets.register({ projectId: 'migration-project', displayName: 'Migration', defaultRegion: 'us-central1' });
    await pool.query(`
      DROP TABLE billing_cost_snapshots, billing_export_configs;
      DELETE FROM soldeck_migrations WHERE version = 37;
    `);
    await Promise.all([migrateBillingCost(pool), migrateBillingCost(pool)]);
    expect((await pool.query('SELECT version FROM soldeck_migrations WHERE version = 37')).rows).toEqual([{ version: 37 }]);

    const insert = `
      INSERT INTO billing_export_configs
        (organization_id, cloud_target_id, billing_project_id, dataset_id, table_name, revision, updated_at, updated_by)
      VALUES ($1, $2, $3, $4, $5, gen_random_uuid(), now(), 'test')`;
    const valid = [DEFAULT_ORGANIZATION_ID, target.id, 'billing-project', 'cost_export', 'export_table'];
    for (const invalid of [
      [valid[0], valid[1], 'bad', valid[3], valid[4]],
      [valid[0], valid[1], valid[2], 'bad.dataset', valid[4]],
      [valid[0], valid[1], valid[2], valid[3], 'A'.repeat(1025)],
    ]) await expect(pool.query(insert, invalid)).rejects.toMatchObject({ code: '23514' });
    await expect(pool.query(insert, [randomUUID(), ...valid.slice(1)])).rejects.toMatchObject({ code: '23503' });
    await pool.query(insert, valid);
    await expect(pool.query(insert, valid)).rejects.toMatchObject({ code: '23505' });
    const snapshot = 'INSERT INTO billing_cost_snapshots (organization_id, cloud_target_id) VALUES ($1, $2)';
    await expect(pool.query(snapshot, [randomUUID(), target.id])).rejects.toMatchObject({ code: '23503' });
    await expect(pool.query(snapshot, valid.slice(0, 2))).resolves.toMatchObject({ rowCount: 1 });
  } finally { await close(); }
}, 30000);
