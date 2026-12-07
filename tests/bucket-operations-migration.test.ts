import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { DATABASE_SCHEMA_VERSION, DEFAULT_ORGANIZATION_ID } from '../packages/db/src';
import { migrateBucketOperations } from '../packages/db/src/migrations/036-bucket-operations';
import { bucketDeleteRequest, projectId } from './bucket-fixtures';
import { createHarness } from './harness';

test('migration 036 preserves operation types and enforces physical and request uniqueness', async () => {
  const { pool, targets, close } = await createHarness();
  try {
    await migrateBucketOperations(pool);
    expect(DATABASE_SCHEMA_VERSION).toBe(55);
    expect((await pool.query('SELECT version FROM soldeck_migrations WHERE version = 36')).rowCount).toBe(1);
    const target = await targets.register({ projectId, displayName: 'Buckets', defaultRegion: 'us-central1' });
    const insert = (name: string, type: string, parameters: object, status = 'queued') => pool.query(
      `INSERT INTO operations (organization_id, resource_id, resource_name, operation_type, ownership, cloud_target_id, status, parameters)
       VALUES ($1, $2, $3, $4, 'external', $5, $6, $7)`,
      [DEFAULT_ORGANIZATION_ID, randomUUID(), name, type, target.id, status, parameters]);
    const input = { ...bucketDeleteRequest(), projectId };
    const name = input.expectedIdentity.bucketName;
    await expect(insert(name, 'bucket_delete', {})).rejects.toMatchObject({ constraint: 'bucket_operation_parameters_check' });
    await expect(insert(name, 'bucket_delete', { ...input, expectedMetageneration: 1 }))
      .rejects.toMatchObject({ constraint: 'bucket_operation_parameters_check' });
    await expect(insert(name, 'job_run', {})).resolves.toMatchObject({ rowCount: 1 });
    await expect(insert(name, 'bucket_delete', input)).resolves.toMatchObject({ rowCount: 1 });
    await expect(insert(name, 'bucket_empty_and_delete', { ...input, requestId: randomUUID(), emptyBeforeDelete: true }))
      .rejects.toMatchObject({ constraint: 'operations_active_bucket_unique' });
    await expect(insert(name, 'bucket_delete', input, 'failed'))
      .rejects.toMatchObject({ constraint: 'operations_bucket_request_unique' });
    await expect(insert(name, 'bucket_delete', { ...input, requestId: randomUUID() }, 'succeeded'))
      .resolves.toMatchObject({ rowCount: 1 });
  } finally {
    await close();
  }
}, 30_000);

