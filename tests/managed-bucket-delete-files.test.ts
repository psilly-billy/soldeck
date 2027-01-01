import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { managedExtrasRoute } from '../apps/web/src/managed-extras-api';
import { BucketError } from '../packages/core/src/buckets';
import { FakeSecretValueAdapter } from '../packages/core/src/fakes/managed-extras';
import { applications } from '../packages/db/src/applications';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { managedExtras } from '../packages/db/src/managed-extras';
import { managedResources } from '../packages/db/src/managed-resources';
import { OverrideRequiredError } from '../packages/core/src/overrides';
import { approvalOf } from './change-approval';
import { FakeBucketsAdapter } from '../packages/gcp/src/fakes/gcp-buckets';
import { bucketMetadata, objectVersion } from './bucket-fixtures';
import { createHarness } from './harness';

const ORG = DEFAULT_ORGANIZATION_ID;
const PROJECT = 'soldeck-bucket-files';

function removeRequest(resourceId: string, body: object) {
  return new Request('http://localhost?resourceId=' + resourceId, {
    method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

const context = (id: string) => ({ params: Promise.resolve({ id }) });

describe('deleting a managed bucket asks how many files go with it', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  let cloudTargetId: string;
  // Cloud Storage as the signed-in account sees it: a bucket it was not seeded with answers 404.
  const bucketsPort = new FakeBucketsAdapter();
  const route = () => managedExtrasRoute('bucket', async () =>
    managedExtras(harness.pool, harness.boss, ORG, new FakeSecretValueAdapter(), bucketsPort));

  /** An Environment with one bucket Google Cloud has (applied), as the structural worker leaves it. */
  async function appliedBucket(bucketName: string) {
    const app = applications(harness.pool, ORG);
    const application = await app.createApplication({ name: `Bucket files ${randomUUID().slice(0, 6)}` });
    const { rows: [environment] } = await harness.pool.query<{ id: string }>(`INSERT INTO environments
      (organization_id, application_id, cloud_target_id, name, protection_tier, review_changes)
      VALUES ($1, $2, $3, $4, 'standard', false) RETURNING id`, [ORG, application.id, cloudTargetId, bucketName]);
    const { rows: [resource] } = await harness.pool.query<{ id: string }>(`INSERT INTO managed_resources
      (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, 'bucket', $3, $4, $4, 'healthy') RETURNING id`, [ORG, environment!.id, bucketName, { name: bucketName, storageClass: 'STANDARD' }]);
    return { environmentId: environment!.id, resourceId: resource!.id };
  }

  const seed = (bucketName: string, objects: ReturnType<typeof objectVersion>[]) => bucketsPort.seedBucket(
    { ...bucketMetadata(bucketName), identity: { ...bucketMetadata(bucketName).identity, projectId: PROJECT } }, objects);

  const changes = async (environmentId: string) => Number((await harness.pool.query<{ count: string }>(
    'SELECT count(*) FROM structural_changes WHERE environment_id = $1', [environmentId])).rows[0]!.count);

  beforeAll(async () => {
    harness = await createHarness();
    cloudTargetId = (await harness.targets.register({ projectId: PROJECT, displayName: 'Bucket files', defaultRegion: 'us-central1' })).id;
  });

  afterAll(async () => {
    await harness?.close();
  });

  it('names the number counted in Google Cloud now, and queues nothing until it is confirmed', async () => {
    const { environmentId, resourceId } = await appliedBucket('user-uploads');
    // Three object versions, one of them noncurrent (timeDeleted set), as a versioned listing returns them.
    seed('user-uploads', [
      objectVersion('a.png', '1700000000000001'), objectVersion('b.png', '1700000000000002'),
      { ...objectVersion('a.png', '1690000000000001'), timeDeleted: '2026-01-01T00:00:00Z' },
    ]);

    const asked = await route().DELETE(removeRequest(resourceId, { bucketNameConfirmation: 'user-uploads' }), context(environmentId));
    expect(asked.status).toBe(409);
    expect(await asked.json()).toMatchObject({ code: 'confirmation_required', warnings: [{ code: 'not_empty',
      message: 'Bucket user-uploads holds 3 files, older versions included. Deleting the bucket deletes them too, and Soldeck cannot bring them back.' }] });
    expect(await changes(environmentId)).toBe(0);
    expect(bucketsPort.calls.at(-1)).toMatchObject({ method: 'listObjectVersions', bucketName: 'user-uploads' });

    // A listing Google refuses is asked as "could not list", never taken for an empty bucket.
    bucketsPort.failures.set('listObjectVersions', [new BucketError('provider_permission_denied', 'Your Google account does not have storage.objects.list.', 403)]);
    const unlisted = await route().DELETE(removeRequest(resourceId, { bucketNameConfirmation: 'user-uploads' }), context(environmentId));
    expect(unlisted.status).toBe(409);
    expect(await unlisted.json()).toMatchObject({ warnings: [{ code: 'not_empty', message:
      'Soldeck could not list the files in bucket user-uploads (Your Google account does not have storage.objects.list), '
      + 'so it cannot say how many there are; every file in it is deleted too.' }] });
    expect(await changes(environmentId)).toBe(0);

    // Confirmed: the removal is queued, and the accepted warning is in its audit entry.
    const removed = await route().DELETE(removeRequest(resourceId, {
      bucketNameConfirmation: 'user-uploads', confirmOverrides: ['not_empty'],
    }), context(environmentId));
    expect(removed.status).toBe(202);
    expect(await changes(environmentId)).toBe(1);
    const { rows: [audit] } = await harness.pool.query<{ details: Record<string, unknown> }>(
      `SELECT details FROM audit_log WHERE environment_id = $1 AND action = 'structural_plan_requested' ORDER BY id DESC LIMIT 1`, [environmentId]);
    expect(audit?.details).toMatchObject({ action: 'destroy', acceptedOverrides: ['not_empty'] });
  });

  it('counts the files of a bucket never recorded as applied too: a change that failed may have made it in Google Cloud', async () => {
    const { environmentId, resourceId } = await appliedBucket('half-made');
    // The change that created it failed on another resource: Soldeck never recorded the bucket as applied.
    await harness.pool.query(`UPDATE managed_resources SET applied_spec = NULL, status = 'failed' WHERE id = $1`, [resourceId]);
    seed('half-made', [objectVersion('upload.csv', '1700000000000009')]);
    const asked = await route().DELETE(removeRequest(resourceId, { bucketNameConfirmation: 'half-made' }), context(environmentId));
    expect(asked.status).toBe(409);
    expect(await asked.json()).toMatchObject({ warnings: [{ code: 'not_empty', message: expect.stringContaining('Bucket half-made holds 1 file') }] });
    expect(await changes(environmentId)).toBe(0);

    // One Google does not have (the failed change never made it) asks nothing.
    const never = await appliedBucket('never-made');
    await harness.pool.query(`UPDATE managed_resources SET applied_spec = NULL, status = 'failed' WHERE id = $1`, [never.resourceId]);
    expect((await route().DELETE(removeRequest(never.resourceId, { bucketNameConfirmation: 'never-made' }), context(never.environmentId))).status).toBe(202);
  });

  it('deletes an empty bucket, or one Google no longer has, without asking about files', async () => {
    const empty = await appliedBucket('empty-bucket');
    // Google answers an empty listing with no `items` at all.
    seed('empty-bucket', []);
    expect((await route().DELETE(removeRequest(empty.resourceId, { bucketNameConfirmation: 'empty-bucket' }), context(empty.environmentId))).status).toBe(202);

    const gone = await appliedBucket('gone-bucket');
    expect((await route().DELETE(removeRequest(gone.resourceId, { bucketNameConfirmation: 'gone-bucket' }), context(gone.environmentId))).status).toBe(202);
  });
  it('counts the files again when the deletion is approved, and asks again when there are more', async () => {
    const { environmentId, resourceId } = await appliedBucket('growing-bucket');
    seed('growing-bucket', [objectVersion('one.csv', '1700000000000011')]);
    const removed = await route().DELETE(removeRequest(resourceId, {
      bucketNameConfirmation: 'growing-bucket', confirmOverrides: ['not_empty'],
    }), context(environmentId));
    expect(removed.status).toBe(202);
    const { rows: [{ id: changeId }] } = await harness.pool.query<{ id: string }>(
      'SELECT id FROM structural_changes WHERE environment_id = $1', [environmentId]);
    // The worker previewed it: the change waits for approval.
    await harness.pool.query(`UPDATE structural_changes SET status = 'awaiting_confirmation', confirmation_token = gen_random_uuid(),
      plan_ref = gen_random_uuid() WHERE id = $1`, [changeId]);
    const store = managedResources(harness.pool, harness.boss, ORG, { bucketsPort });

    // Two more files arrived since the deletion was asked: the approval asks again, with the new count.
    seed('growing-bucket', [objectVersion('one.csv', '1700000000000011'), objectVersion('two.csv', '1700000000000012'),
      objectVersion('three.csv', '1700000000000013')]);
    const asked = await store.confirmChange(changeId, await approvalOf(store, changeId)).catch((error: unknown) => error);
    expect(asked).toBeInstanceOf(OverrideRequiredError);
    expect((asked as OverrideRequiredError).toBody().warnings).toEqual([{ code: 'not_empty', message:
      'Bucket growing-bucket holds 3 files, older versions included. Deleting the bucket deletes them too, and Soldeck cannot bring them back. '
      + 'That is more than when you asked to delete it.' }]);
    expect((await store.getChange(changeId)).status).toBe('awaiting_confirmation');

    // Confirmed again: approved, and the new count is in the audit entry.
    expect((await store.confirmChange(changeId, await approvalOf(store, changeId), new Set(['not_empty']))).status).toBe('applying');
    const { rows: [audit] } = await harness.pool.query<{ details: Record<string, unknown> }>(
      `SELECT details FROM audit_log WHERE environment_id = $1 AND action = 'structural_change_confirmed' ORDER BY id DESC LIMIT 1`, [environmentId]);
    expect(audit?.details).toMatchObject({ acceptedOverrides: ['not_empty'],
      bucketFiles: { bucketName: 'growing-bucket', objectCount: 3, moreObjects: false } });
  });

  it('asks nothing about files for a bucket Soldeck never made whose name another project holds', async () => {
    const { environmentId, resourceId } = await appliedBucket('taken-elsewhere');
    // What a create refused for a taken name leaves: a failed record that was never applied.
    await harness.pool.query(`UPDATE managed_resources SET applied_spec = NULL, status = 'failed' WHERE id = $1`, [resourceId]);
    // Google shows this account nothing of a bucket in another project, and the project's own list does not have it.
    const denied = () => new BucketError('provider_permission_denied', "Your Google account doesn't have access to the bucket.", 403);
    bucketsPort.failures.set('readBucket', [denied()]);
    expect((await route().DELETE(removeRequest(resourceId, { bucketNameConfirmation: 'taken-elsewhere' }), context(environmentId))).status).toBe(202);
    const { rows: [{ id: changeId }] } = await harness.pool.query<{ id: string }>(
      'SELECT id FROM structural_changes WHERE environment_id = $1', [environmentId]);
    await harness.pool.query(`UPDATE structural_changes SET status = 'awaiting_confirmation', confirmation_token = gen_random_uuid(),
      plan_ref = gen_random_uuid() WHERE id = $1`, [changeId]);
    const store = managedResources(harness.pool, harness.boss, ORG, { bucketsPort });

    // The approval cannot list the files either. It removes Soldeck's record only, so it is not asked about them.
    bucketsPort.failures.set('listObjectVersions', [denied()]);
    expect((await store.confirmChange(changeId, await approvalOf(store, changeId))).status).toBe('applying');
  });

  it('approves a bucket deletion without asking again when it holds no more files than when it was asked', async () => {
    const { environmentId, resourceId } = await appliedBucket('steady-bucket');
    seed('steady-bucket', [objectVersion('one.csv', '1700000000000021'), objectVersion('two.csv', '1700000000000022')]);
    expect((await route().DELETE(removeRequest(resourceId, {
      bucketNameConfirmation: 'steady-bucket', confirmOverrides: ['not_empty'],
    }), context(environmentId))).status).toBe(202);
    const { rows: [{ id: changeId }] } = await harness.pool.query<{ id: string }>(
      'SELECT id FROM structural_changes WHERE environment_id = $1', [environmentId]);
    await harness.pool.query(`UPDATE structural_changes SET status = 'awaiting_confirmation', confirmation_token = gen_random_uuid(),
      plan_ref = gen_random_uuid() WHERE id = $1`, [changeId]);
    // One file was deleted meanwhile: fewer, so nothing new to ask.
    seed('steady-bucket', [objectVersion('one.csv', '1700000000000021')]);
    const store = managedResources(harness.pool, harness.boss, ORG, { bucketsPort });
    expect((await store.confirmChange(changeId, await approvalOf(store, changeId))).status).toBe('applying');
  });
});
