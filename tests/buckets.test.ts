import { describe, expect, it, test, vi } from 'vitest';
import { FakeBucketsAdapter } from '../packages/gcp/src/fakes/gcp-buckets';
import { BucketError } from '../packages/core/src/buckets';
import { observeBucket } from '../packages/db/src/buckets';
import { locationTypeLabel, publicAccessPreventionLabel, storageClassLabel } from '../apps/web/src/lib/bucket-labels';
import { bucketMetadata, objectVersion, projectId } from './bucket-fixtures';

const metadata = bucketMetadata();
const name = metadata.identity.bucketName;

test('samples one version page and preserves byte totals above the safe integer range', async () => {
  const port = new FakeBucketsAdapter();
  const items = Array.from({ length: 101 }, (_, index) => objectVersion(String(index)));
  items[2].timeDeleted = '2025-01-02T00:00:00.000Z';
  port.seedBucket(metadata, items);
  const observation = await observeBucket(port, projectId, name);
  expect(observation).toMatchObject({ identity: metadata.identity, objects: {
    hasObjects: true, hasNoncurrentVersions: true, sampledObjectCount: 100,
    sampledBytes: (BigInt(items[0].size) * 100n).toString(), truncated: true, status: 'sampled', errorCode: null,
  } });
  expect(port.calls.filter(call => call.method === 'listObjectVersions')).toEqual([
    expect.objectContaining({ input: { maxResults: 100, pageToken: undefined } }),
  ]);
});

test('distinguishes known empty, truncated, and unavailable object listings', async () => {
  const port = new FakeBucketsAdapter();
  port.seedBucket(metadata);
  const list = vi.spyOn(port, 'listObjectVersions');
  expect((await observeBucket(port, projectId, name)).objects)
    .toMatchObject({ hasObjects: false, hasNoncurrentVersions: false, status: 'complete' });
  list.mockResolvedValueOnce({ items: [], nextPageToken: 'next' });
  expect((await observeBucket(port, projectId, name)).objects)
    .toMatchObject({ hasObjects: null, hasNoncurrentVersions: null, truncated: true });
  list.mockResolvedValueOnce({ items: [objectVersion()], nextPageToken: 'next' });
  expect((await observeBucket(port, projectId, name)).objects)
    .toMatchObject({ hasObjects: true, hasNoncurrentVersions: null, truncated: true });
  list.mockRejectedValueOnce(new BucketError('provider_permission_denied', 'Denied.', 403));
  expect(await observeBucket(port, projectId, name)).toMatchObject({ identity: metadata.identity, objects: {
    hasObjects: null, hasNoncurrentVersions: null, sampledObjectCount: 0, sampledBytes: '0',
    truncated: false, status: 'unavailable', errorCode: 'provider_permission_denied',
  } });
});

describe('bucket overview labels', () => {
  it('turns raw enums into plain words', () => {
    expect(storageClassLabel('STANDARD')).toBe('Standard');
    expect(storageClassLabel('NEARLINE')).toMatch(/^Nearline/);
    expect(storageClassLabel(null)).toBe('Unknown');
    expect(storageClassLabel('SOMETHING_NEW')).toBe('Something new');
    expect(publicAccessPreventionLabel('enforced')).toBe('On: nothing in this bucket can be public');
    expect(publicAccessPreventionLabel('inherited')).toBe('Follows the project setting');
    expect(publicAccessPreventionLabel(undefined)).toBe('Follows the project setting');
    expect(locationTypeLabel('multi-region')).toBe('multiple regions');
    expect(locationTypeLabel(null)).toBeNull();
  });
});

