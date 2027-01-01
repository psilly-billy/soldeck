import { expect, test, vi } from 'vitest';
import { GcpBucketsAdapter } from '../packages/gcp/src/gcp-buckets';
import { FakeBucketsAdapter } from '../packages/gcp/src/fakes/gcp-buckets';
import { bucketMetadata, objectVersion, projectId } from './bucket-fixtures';

const tokens = { getAccessToken: vi.fn(async () => 'test-token') };
const metadata = bucketMetadata();

test('reads owned bucket metadata and makes bounded, paginated version-list requests', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({
      name: metadata.identity.bucketName, projectNumber: metadata.identity.projectNumber,
      location: 'US', locationType: 'multi-region', storageClass: 'STANDARD', metageneration: '1',
      timeCreated: metadata.timeCreated, updated: metadata.updated,
      lifecycle: { rule: [{ action: { type: 'Delete' }, condition: { age: 30 } }] },
    }))
    .mockResolvedValueOnce(Response.json({ projectNumber: metadata.identity.projectNumber }))
    .mockResolvedValueOnce(Response.json({ nextPageToken: 'next', items: [objectVersion()] }));
  const port = new GcpBucketsAdapter(tokens, fetcher);
  const name = metadata.identity.bucketName;
  expect(await port.readBucket({ projectId, bucketName: name })).toMatchObject({
    identity: metadata.identity, lifecycle: { rules: [{ summary: 'Delete age=30' }] },
  });
  expect(fetcher.mock.calls[0][0]).toBe(`https://storage.googleapis.com/storage/v1/b/${name}`);
  expect(await port.listObjectVersions({ projectId, bucketName: name }, { maxResults: 100, pageToken: 'page+/=' }))
    .toMatchObject({ nextPageToken: 'next', items: [objectVersion()] });
  const url = new URL(String(fetcher.mock.calls[2][0]));
  expect(url.pathname).toBe(`/storage/v1/b/${name}/o`);
  expect(Object.fromEntries(url.searchParams)).toEqual({
    pageToken: 'page+/=', versions: 'true', maxResults: '100',
    fields: 'nextPageToken,items(name,generation,metageneration,size,timeDeleted,temporaryHold,eventBasedHold,retentionExpirationTime)',
  });
});

test('pins object generation and metageneration, preserving stable provider errors', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ error: { errors: [{ reason: 'retentionPolicyNotMet' }] } }, { status: 403 }))
    .mockResolvedValueOnce(new Response(null, { status: 412 }));
  const port = new GcpBucketsAdapter(tokens, fetcher);
  const name = metadata.identity.bucketName;
  const object = objectVersion('folder/dir?name #.');
  await expect(port.deleteObjectVersion({ projectId, bucketName: name }, object)).resolves.toBeUndefined();
  const url = new URL(String(fetcher.mock.calls[0][0]));
  expect(url.pathname).toBe(`/storage/v1/b/${name}/o/folder%2Fdir%3Fname%20%23.`);
  expect(Object.fromEntries(url.searchParams)).toEqual({
    generation: object.generation, ifGenerationMatch: object.generation, ifMetagenerationMatch: object.metageneration,
  });
  await expect(port.deleteObjectVersion({ projectId, bucketName: name }, object)).rejects.toMatchObject({ code: 'retention_blocked' });
  await expect(port.deleteBucket({ projectId, bucketName: name }, '17')).rejects.toMatchObject({ code: 'metageneration_changed' });
  expect(fetcher.mock.calls[2][0]).toBe(`https://storage.googleapis.com/storage/v1/b/${name}?ifMetagenerationMatch=17`);
});

test('fake enforces exact-generation preconditions and models replacement and response loss', async () => {
  const port = new FakeBucketsAdapter();
  const name = metadata.identity.bucketName;
  const held = { ...objectVersion(), temporaryHold: true };
  port.seedBucket(metadata, [held]);
  await expect(port.deleteObjectVersion({ projectId, bucketName: name }, { ...held, metageneration: '1' })).rejects.toMatchObject({ code: 'metageneration_changed' });
  await expect(port.deleteObjectVersion({ projectId, bucketName: name }, held)).rejects.toMatchObject({ code: 'object_hold' });
  await expect(port.deleteObjectVersion({ projectId, bucketName: name }, { ...held, generation: '1' })).resolves.toBeUndefined();
  port.seedBucket({ ...metadata, metageneration: '2' });
  await expect(port.deleteBucket({ projectId, bucketName: name }, '1')).rejects.toMatchObject({ code: 'metageneration_changed' });
  port.loseDeleteResponse = true;
  await expect(port.deleteBucket({ projectId, bucketName: name }, '2')).rejects.toMatchObject({ code: 'provider_unavailable' });
  await expect(port.readBucket({ projectId, bucketName: name })).rejects.toMatchObject({ code: 'bucket_missing' });
});


test("passes Google's reason through when Cloud Storage refuses the signed-in account", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ error: { code: 403, status: 'PERMISSION_DENIED',
    message: 'you@example.com does not have storage.buckets.delete access to the Google Cloud Storage bucket.' } }, { status: 403 }));
  const port = new GcpBucketsAdapter(tokens, fetcher);
  await expect(port.deleteBucket({ projectId, bucketName: metadata.identity.bucketName }, '17')).rejects.toMatchObject({
    code: 'provider_permission_denied', status: 403, message: expect.stringContaining('storage.buckets.delete'),
  });
});

test("asks the project's own list whether it holds a bucket name, and matches the exact name only", async () => {
  const name = metadata.identity.bucketName;
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ items: [{ name }] }))
    // A longer name with the same start is another bucket.
    .mockResolvedValueOnce(Response.json({ items: [{ name: name + '-backup' }] }))
    .mockResolvedValueOnce(Response.json({}));
  const port = new GcpBucketsAdapter(tokens, fetcher);
  await expect(port.projectHasBucket({ projectId, bucketName: name })).resolves.toBe(true);
  await expect(port.projectHasBucket({ projectId, bucketName: name })).resolves.toBe(false);
  await expect(port.projectHasBucket({ projectId, bucketName: name })).resolves.toBe(false);
  const url = new URL(String(fetcher.mock.calls[0]![0]));
  expect(url.origin + url.pathname).toBe('https://storage.googleapis.com/storage/v1/b');
  expect(Object.fromEntries(url.searchParams)).toEqual({ project: projectId, prefix: name, maxResults: '1', fields: 'items(name)' });

  const fake = new FakeBucketsAdapter();
  fake.seedBucket(metadata);
  await expect(fake.projectHasBucket({ projectId, bucketName: name })).resolves.toBe(true);
  await expect(fake.projectHasBucket({ projectId: 'another-project', bucketName: name })).resolves.toBe(false);
  await expect(fake.projectHasBucket({ projectId, bucketName: 'missing' })).resolves.toBe(false);
});
