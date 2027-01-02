import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { confirmEnvironmentTeardown, requestEnvironmentTeardown } from '../apps/web/src/audit-teardown-api';
import { BucketError } from '../packages/core/src/buckets';
import { applications } from '../packages/db/src/applications';
import { cloudAuditsAndTeardown, ensureAuditTeardownQueues } from '../packages/db/src/audit-teardown';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { FakeBucketsAdapter } from '../packages/gcp/src/fakes/gcp-buckets';
import { bucketMetadata, objectVersion } from './bucket-fixtures';
import { createHarness } from './harness';

const ORG = DEFAULT_ORGANIZATION_ID;
const PROJECT = 'soldeck-teardown-buckets';

function post(body: unknown) {
  return new Request('http://127.0.0.1/api/x', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

describe('a teardown that deletes buckets asks how many files go with them', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  let cloudTargetId: string;
  // Cloud Storage as the signed-in account sees it: buckets it was not seeded with answer 404.
  const bucketsPort = new FakeBucketsAdapter();
  const service = async () => cloudAuditsAndTeardown(harness.pool, harness.boss, ORG, { bucketsPort });

  async function environmentWithBuckets(name: string, buckets: readonly string[]) {
    const app = applications(harness.pool, ORG);
    const application = await app.createApplication({ name: `Buckets ${randomUUID().slice(0, 6)}` });
    const { rows: [environment] } = await harness.pool.query<{ id: string }>(`INSERT INTO environments
      (organization_id, application_id, cloud_target_id, name, protection_tier, review_changes)
      VALUES ($1, $2, $3, $4, 'standard', false) RETURNING id`, [ORG, application.id, cloudTargetId, name]);
    // Applied buckets, as the structural worker leaves them once Google Cloud has them.
    for (const bucket of buckets) {
      await harness.pool.query(`INSERT INTO managed_resources
        (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
        VALUES ($1, $2, 'bucket', $3, $4, $4, 'healthy')`, [ORG, environment!.id, bucket, { name: bucket, storageClass: 'STANDARD' }]);
    }
    return environment!.id;
  }

  const seed = (bucketName: string, files: number) => bucketsPort.seedBucket(
    { ...bucketMetadata(bucketName), identity: { ...bucketMetadata(bucketName).identity, projectId: PROJECT } },
    Array.from({ length: files }, (_, n) => objectVersion(`photos/${n}.jpg`, String(1700000000000000 + n))));

  const teardowns = async (environmentId: string) => (await harness.pool.query<{ id: string; status: string }>(
    'SELECT id, status FROM environment_teardowns WHERE environment_id = $1', [environmentId])).rows;

  beforeAll(async () => {
    harness = await createHarness();
    await ensureAuditTeardownQueues(harness.boss);
    cloudTargetId = (await harness.targets.register({ projectId: PROJECT, displayName: 'Teardown buckets', defaultRegion: 'us-central1' })).id;
  });

  afterAll(async () => {
    await harness?.close();
  });

  it('names the files counted in Google Cloud and starts nothing without the confirmation', async () => {
    const environmentId = await environmentWithBuckets('files', ['tb-uploads', 'tb-logs', 'tb-empty']);
    seed('tb-uploads', 124);
    seed('tb-logs', 1);
    seed('tb-empty', 0);

    const asked = await requestEnvironmentTeardown(environmentId, service, post({ confirmOverrides: ['permanent_delete'] }));
    expect(asked.status).toBe(409);
    const body = await asked.json() as { code: string; warnings: { code: string; message: string }[] };
    expect(body).toMatchObject({ code: 'confirmation_required', warnings: [{
      code: 'not_empty',
      message: 'Tearing down files deletes bucket tb-logs with the 1 file in it and bucket tb-uploads with the 124 files in it, '
        + 'older versions of files included. Soldeck cannot bring them back.',
    }] });
    expect(await teardowns(environmentId)).toEqual([]);

    const started = await requestEnvironmentTeardown(environmentId, service, post({ confirmOverrides: ['permanent_delete', 'not_empty'] }));
    expect(started.status).toBe(202);
    expect(await teardowns(environmentId)).toHaveLength(1);
    const { rows: [audit] } = await harness.pool.query<{ details: Record<string, unknown> }>(
      `SELECT details FROM audit_log WHERE environment_id = $1 AND action = 'environment_teardown_requested'`, [environmentId]);
    expect(audit?.details).toMatchObject({
      acceptedOverrides: ['permanent_delete', 'not_empty'],
      buckets: expect.arrayContaining([{ bucketName: 'tb-uploads', objectCount: 124, moreObjects: false }]),
    });
  });

  it('asks about a bucket whose files could not be listed, and nothing about empty or vanished ones', async () => {
    const quiet = await environmentWithBuckets('quiet', ['tb-quiet-empty', 'tb-quiet-gone']);
    seed('tb-quiet-empty', 0);
    expect((await requestEnvironmentTeardown(quiet, service, post({ confirmOverrides: ['permanent_delete'] }))).status).toBe(202);

    const unlisted = await environmentWithBuckets('unlisted', ['tb-private']);
    seed('tb-private', 0);
    bucketsPort.failures.set('listObjectVersions', [new BucketError('provider_permission_denied', 'Cloud Storage refused this for your Google account.', 403)]);
    const asked = await requestEnvironmentTeardown(unlisted, service, post({ confirmOverrides: ['permanent_delete'] }));
    expect(asked.status).toBe(409);
    expect(((await asked.json()) as { warnings: { message: string }[] }).warnings[0]!.message).toBe(
      'Soldeck could not list the files in bucket tb-private (Cloud Storage refused this for your Google account), '
      + 'so it cannot say how many there are; every file in it is deleted too.');
  });

  it('asks nothing about a bucket the project does not hold, whose name is another project\'s', async () => {
    const environmentId = await environmentWithBuckets('taken', ['tb-taken']);
    // Another project's bucket: listing its files is refused, and this project's list does not have it.
    bucketsPort.seedBucket({ ...bucketMetadata('tb-taken'), identity: { ...bucketMetadata('tb-taken').identity, projectId: 'someone-else' } });
    bucketsPort.failures.set('listObjectVersions', [new BucketError('provider_permission_denied', 'Cloud Storage refused this for your Google account.', 403)]);
    expect((await requestEnvironmentTeardown(environmentId, service, post({ confirmOverrides: ['permanent_delete'] }))).status).toBe(202);
  });

  it('counts again when a teardown that waited is confirmed, and asks with the new number', async () => {
    const environmentId = await environmentWithBuckets('waited', ['tb-waited']);
    seed('tb-waited', 0);
    // Empty when asked for: nothing about files is asked.
    expect((await requestEnvironmentTeardown(environmentId, service, post({ confirmOverrides: ['permanent_delete'] }))).status).toBe(202);
    const [teardown] = await teardowns(environmentId);
    // The destroy preview is ready and waits for approval (what the teardown worker records).
    await harness.pool.query(`UPDATE environment_teardowns SET status = 'awaiting_confirmation', plan_ref = $2,
      plan_digest = 'digest-1', destroy_preview = 'Saved destroy plan', confirmation_token = gen_random_uuid() WHERE id = $1`,
    [teardown!.id, randomUUID()]);
    // Files were uploaded while it waited.
    seed('tb-waited', 7);

    const asked = await confirmEnvironmentTeardown(teardown!.id, post({ confirmationText: 'waited', planDigest: 'digest-1' }), service);
    expect(asked.status).toBe(409);
    expect(((await asked.json()) as { warnings: { code: string; message: string }[] }).warnings).toEqual([{ code: 'not_empty',
      message: 'Tearing down waited deletes bucket tb-waited with the 7 files in it, older versions of files included. Soldeck cannot bring them back.' }]);
    expect((await teardowns(environmentId))[0]!.status).toBe('awaiting_confirmation');

    const confirmed = await confirmEnvironmentTeardown(teardown!.id,
      post({ confirmationText: 'waited', planDigest: 'digest-1', confirmOverrides: ['not_empty'] }), service);
    expect(confirmed.status).toBe(202);
    expect((await teardowns(environmentId))[0]!.status).toBe('destroying');
  });

  it('when Soldeck could count nothing before the confirmation, says so, and does not call the buckets new', async () => {
    const environmentId = await environmentWithBuckets('uncounted', ['tb-uncounted']);
    seed('tb-uncounted', 0);
    expect((await requestEnvironmentTeardown(environmentId, service, post({ confirmOverrides: ['permanent_delete'] }))).status).toBe(202);
    const [teardown] = await teardowns(environmentId);
    await harness.pool.query(`UPDATE environment_teardowns SET status = 'awaiting_confirmation', plan_ref = $2,
      plan_digest = 'digest-1', destroy_preview = 'Saved destroy plan', confirmation_token = gen_random_uuid() WHERE id = $1`,
    [teardown!.id, randomUUID()]);
    // The look before the confirmation finds nothing to count (the teardown changed, or the project was
    // disconnected, while Soldeck looked); the confirmation itself then sees it waiting.
    const query = harness.pool.query.bind(harness.pool);
    const spy = vi.spyOn(harness.pool, 'query').mockImplementation(((text: unknown, values?: unknown) =>
      typeof text === 'string' && text.includes('SELECT environment_id AS "environmentId" FROM environment_teardowns')
        ? Promise.resolve({ rows: [], rowCount: 0 }) : query(text as string, values as unknown[])) as never);
    try {
      const asked = await confirmEnvironmentTeardown(teardown!.id, post({ confirmationText: 'uncounted', planDigest: 'digest-1' }), service);
      expect(asked.status).toBe(409);
      const message = ((await asked.json()) as { warnings: { message: string }[] }).warnings[0]!.message;
      expect(message).toContain('Soldeck could not list the files in bucket tb-uncounted (Soldeck could not reach the project to count the files just now)');
      expect(message).not.toContain('added after');
    } finally {
      spy.mockRestore();
    }
  });
});
