import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { DEFAULT_ORGANIZATION_ID as org } from '../packages/db/src';
import { backfillLegacyStateBuckets, findTargetStateRow } from '../packages/db/src/state-location';
import { createHarness } from './harness';

/** A fresh install started with SOLDECK_STATE_BUCKET set: nothing to backfill, and later projects get their own bucket. */
let harness: Awaited<ReturnType<typeof createHarness>>;
beforeAll(async () => { harness = await createHarness(); }, 30_000);
afterAll(async () => { await harness?.close(); }, 20_000);

it('marks the backfill done on the first start even when no project is connected yet', async () => {
  await expect(backfillLegacyStateBuckets(harness.pool, 'shared-bucket')).resolves.toBe(0);
  const { rows } = await harness.pool.query(`SELECT organization_id AS "organizationId", details FROM audit_log
    WHERE action = 'state_bucket_legacy_backfill'`);
  expect(rows).toEqual([{ organizationId: org, details: expect.objectContaining({ bucket: 'shared-bucket', projects: 0 }) }]);

  const projectId = `fresh-${randomUUID().slice(0, 6)}`;
  const target = await harness.targets.register({ projectId, displayName: projectId, defaultRegion: 'europe-west1' });
  await expect(backfillLegacyStateBuckets(harness.pool, 'shared-bucket')).resolves.toBe(0);
  expect(await findTargetStateRow(harness.pool, org, target.id)).toMatchObject({ bucket: null, source: null });
  expect((await harness.pool.query(`SELECT 1 FROM audit_log WHERE action = 'state_bucket_legacy_backfill'`)).rowCount).toBe(1);
});
