import { describe, expect, it } from 'vitest';
import { countTeardownBucketFiles, describeTeardown, plannedBucketDeletions } from '../apps/worker/src/teardown-preview';
import { buildDestroyPreview } from '../packages/core/src/audit-teardown';
import { countBucketObjects } from '../packages/gcp/src/gcp-bucket-object-count';
import { FakeBucketsAdapter } from '../packages/gcp/src/fakes/gcp-buckets';
import { bucketMetadata, objectVersion } from './bucket-fixtures';

const serviceId = 'd122e729-51a8-44ed-ab93-725928694114';
const jobId = '0b8d6c55-2f53-4a4e-9a51-5c0f3c1d9e01';
const databaseId = '7e0c2f4a-9d0b-4c6e-8f1a-2b3c4d5e6f70';
const bucketId = '5a4b3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d';
const secretId = '9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a';

/** One deletion as `tofu show -json` lists it: address, type, block name, `for_each` key and the values before. */
function deletion(type: string, name: string, index: string | number | undefined, before: Record<string, unknown>) {
  const key = index === undefined ? '' : typeof index === 'number' ? `[${index}]` : `["${index}"]`;
  return { address: `${type}.${name}${key}`, type, name, ...(index === undefined ? {} : { index }), mode: 'managed',
    change: { actions: ['delete'], before } };
}

const deletions = [
  deletion('google_cloud_run_v2_service', 'services', serviceId, { name: 'projects/p/locations/us-central1/services/web' }),
  deletion('google_cloud_run_v2_job', 'jobs', jobId, { name: 'nightly-report' }),
  deletion('google_sql_database_instance', 'databases', databaseId, { name: 'orders-db', deletion_protection: false }),
  deletion('google_sql_database_instance', 'read_replicas', `${databaseId}/replica-1`, { name: 'orders-db-replica-1' }),
  deletion('google_secret_manager_secret', 'secrets', secretId, { secret_id: 'api-key', name: 'projects/123/secrets/api-key' }),
  deletion('google_storage_bucket', 'buckets', bucketId, { name: 'uploads-bucket', force_destroy: true }),
  deletion('google_service_account', 'runtime', `service/${serviceId}`, { email: `soldeck-rt-abc@p.iam.gserviceaccount.com` }),
  deletion('google_service_account', 'runtime', `job/${jobId}`, { email: `soldeck-rt-def@p.iam.gserviceaccount.com` }),
  deletion('google_service_account', 'scheduler', jobId, { email: `soldeck-sch-def@p.iam.gserviceaccount.com` }),
  deletion('google_cloud_run_v2_service_iam_member', 'public_invoker', serviceId, { member: 'allUsers' }),
  deletion('google_secret_manager_secret_iam_member', 'runtime', `${secretId}/service/${serviceId}`, { member: 'serviceAccount:x' }),
  deletion('google_storage_bucket_iam_member', 'runtime', `${bucketId}/job/${jobId}`, { member: 'serviceAccount:y' }),
  deletion('google_cloud_run_v2_job_iam_member', 'scheduler', jobId, { member: 'serviceAccount:z' }),
  deletion('google_cloud_scheduler_job', 'jobs', jobId, { name: 'nightly-report-schedule' }),
  deletion('google_compute_network', 'private', 0, { name: 'soldeck-private' }),
  deletion('google_compute_subnetwork', 'private', 0, { name: 'soldeck-private' }),
  deletion('google_compute_global_address', 'private_services', 0, { name: 'soldeck-psa' }),
  deletion('google_service_networking_connection', 'private_services', 0, {}),
];
const view = { format_version: '1.2', planned_values: {}, resource_changes: deletions };
const managedResources = [
  { id: serviceId, resourceType: 'service' as const, name: 'web', spec: {} },
  { id: jobId, resourceType: 'job' as const, name: 'nightly-report', spec: {} },
];

describe('the teardown preview', () => {
  it('names each resource the user made, groups the supporting pieces and says what happens to bucket files', () => {
    const preview = describeTeardown({
      environmentName: 'production', deletions, view, managedResources,
      bucketFiles: new Map([['uploads-bucket', { count: 124, more: false }]]), runtimeBindingCount: 2, removesSqlSignIn: true,
    });
    expect(preview.split('\n')).toEqual([
      'Saved destroy plan for Environment "production"',
      'Deletes from Google Cloud what Soldeck created in production:',
      '- Delete Database orders-db',
      '- Delete Database read replica orders-db-replica-1',
      '- Delete Bucket uploads-bucket and the 124 files in it, older versions included',
      '- Delete Service web',
      '- Delete Job nightly-report',
      '- Delete Secret api-key',
      '- And 12 supporting pieces Soldeck made for them: 3 access grants, 3 service accounts, 1 private address range, '
        + '1 private network, 1 private service connection, 1 private subnet, 1 public access setting, 1 schedule',
      '- And remove the Cloud SQL access its service accounts had (2 project roles)',
      '- And remove any Cloud SQL sign-in its service accounts still have',
      'Nothing else in the project is touched.',
    ]);
    // Nothing of the engine: no addresses, internal ids, resource types or settings.
    expect(preview).not.toMatch(/google_|force_destroy|serviceAccount:|[0-9a-f]{8}-[0-9a-f]{4}-/);
  });

  it('says "every file" for a bucket it could not count, "at least" for a large one, and "no files" for an empty one', () => {
    const buckets = ['a', 'b', 'c'].map(name => deletion('google_storage_bucket', 'buckets', `${name}-id`, { name, force_destroy: true }));
    const preview = describeTeardown({
      environmentName: 'staging', deletions: buckets, view: { ...view, resource_changes: buckets }, managedResources: [],
      bucketFiles: new Map([['b', { count: 10_000, more: true }], ['c', { count: 0, more: false }]]), runtimeBindingCount: 0, removesSqlSignIn: false,
    });
    expect(preview).toContain('- Delete Bucket a and every file in it, older versions included');
    expect(preview).toContain('- Delete Bucket b and at least 10,000 files in it, older versions included');
    expect(preview).toContain('- Delete Bucket c (it holds no files)');
    expect(plannedBucketDeletions(buckets)).toEqual(['a', 'b', 'c']);
  });

  it('reads the same in the fake cloud mode, without counts it does not have', () => {
    const preview = buildDestroyPreview('dev', [
      { resourceType: 'service', name: 'web' }, { resourceType: 'bucket', name: 'uploads' },
    ]);
    expect(preview).toContain('- Delete Bucket uploads and every file in it, older versions included');
    expect(preview).toContain('- Delete Service web');
    expect(preview).not.toMatch(/force_destroy|status:/);
  });
});

/** Cloud Storage's own answers to `GET /storage/v1/b/{bucket}/o?versions=true&fields=...`. */
function storageFetch(pages: Record<string, { status?: number; body: unknown }>) {
  const urls: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    urls.push(url.toString());
    const bucket = decodeURIComponent(url.pathname.split('/')[4] ?? '');
    const page = pages[`${bucket}:${url.searchParams.get('pageToken') ?? ''}`] ?? pages[bucket];
    if (!page) throw new Error(`Unexpected request ${url}`);
    return new Response(JSON.stringify(page.body), { status: page.status ?? 200, headers: { 'content-type': 'application/json; charset=UTF-8' } });
  }) as typeof fetch;
  return { fetcher, urls };
}

const item = (name: string, generation: string) => ({ name, generation, metageneration: '1', size: '2048' });

describe('counting a bucket\'s files', () => {
  it('pages through Google\'s listing, older versions included, and stops at the limit with "at least"', async () => {
    const { fetcher, urls } = storageFetch({
      // An empty bucket: Google answers with neither `items` nor `nextPageToken`.
      'empty:': { body: {} },
      'big:': { body: { nextPageToken: 'CgdhLnBuZw==', items: [item('a.png', '1700000000000001'), item('a.png', '1690000000000001')] } },
      'big:CgdhLnBuZw==': { body: { nextPageToken: 'CgdiLnBuZw==', items: [item('b.png', '1700000000000002')] } },
      'big:CgdiLnBuZw==': { body: { items: [item('c.png', '1700000000000003')] } },
      // The bucket is gone, and the account may not list this one: Google's error bodies.
      'gone:': { status: 404, body: { error: { code: 404, message: 'The specified bucket does not exist.',
        errors: [{ message: 'The specified bucket does not exist.', domain: 'global', reason: 'notFound' }] } } },
      'private:': { status: 403, body: { error: { code: 403,
        message: "someone@example.com does not have storage.objects.list access to the Google Cloud Storage bucket. Permission 'storage.objects.list' denied on resource (or it may not exist).",
        errors: [{ message: 'denied', domain: 'global', reason: 'forbidden' }] } } },
    });
    const counted = await countTeardownBucketFiles('project-1', 'token', ['empty', 'big', 'gone', 'private'], { fetcher });
    // Only buckets that were counted have a number; the preview says "every file" for the rest.
    expect([...counted]).toEqual([['empty', { status: 'counted', count: 0, more: false }], ['big', { status: 'counted', count: 4, more: false }]]);
    expect(urls.every(url => new URL(url).searchParams.get('versions') === 'true')).toBe(true);

    const port = new FakeBucketsAdapter();
    port.seedBucket(bucketMetadata('many'), Array.from({ length: 25 }, (_, n) => objectVersion(`f${n}`, String(1700000000000000 + n))));
    expect(await countBucketObjects(port, { projectId: 'p', bucketName: 'many' }, { limit: 10 })).toEqual({ status: 'counted', count: 10, more: true });
    expect(await countBucketObjects(port, { projectId: 'p', bucketName: 'many' })).toEqual({ status: 'counted', count: 25, more: false });
    expect(await countBucketObjects(port, { projectId: 'p', bucketName: 'none' })).toEqual({ status: 'missing' });
  });
});
