import { expect, test } from 'vitest';
import { migrateIamCapabilities } from '../packages/db/src/migrations/038-iam-capabilities';
import { createHarness } from './harness';

test('IAM migration reapplies transactionally and records one ledger row', async () => {
  const harness = await createHarness();
  try {
    await harness.pool.query(`
      DROP TABLE target_capability_checks, iam_mutation_requests;
      DELETE FROM soldeck_migrations WHERE version=38;
    `);
    await Promise.all([migrateIamCapabilities(harness.pool), migrateIamCapabilities(harness.pool)]);
    expect((await harness.pool.query('SELECT version FROM soldeck_migrations WHERE version=38')).rows)
      .toEqual([{ version: 38 }]);
    await harness.pool.query('SELECT execution_principal, refresh_expires_at, invalidated_at FROM target_capability_checks');
    await harness.pool.query('SELECT payload_hash, protected_confirmations, correlation_id FROM iam_mutation_requests');
  } finally {
    await harness.close();
  }
}, 30_000);
