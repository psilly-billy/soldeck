// The buckets adapter for the fake cloud mode (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. It never calls Google.
// Only the places that choose between the fake and the real adapter import it (eslint.config.mjs).
import { BucketError, type BucketObjectVersion, type BucketsPort } from '../../../core/src/buckets';
import type { BucketTarget, ListOptions, Metadata } from '../gcp-buckets';

export class FakeBucketsAdapter implements BucketsPort {
  readonly calls: Array<{ method: keyof BucketsPort; projectId: string; bucketName: string; input?: unknown }> = [];
  readonly failures = new Map<keyof BucketsPort, BucketError[]>();
  loseDeleteResponse = false;
  private readonly buckets = new Map<string, { metadata: Metadata; objects: BucketObjectVersion[] }>();

  seedBucket(metadata: Metadata, objects: BucketObjectVersion[] = []) {
    this.buckets.set(metadata.identity.bucketName, structuredClone({ metadata, objects }));
  }

  private lookup(method: keyof BucketsPort, projectId: string, bucketName: string, input?: unknown, signal?: AbortSignal) {
    this.calls.push({ method, projectId, bucketName, input });
    signal?.throwIfAborted();
    const failure = this.failures.get(method)?.shift();
    if (failure) throw failure;
    const bucket = this.buckets.get(bucketName);
    if (!bucket) throw new BucketError('bucket_missing', 'Bucket was not found.', 404);
    return bucket;
  }

  async readBucket({ projectId, bucketName }: BucketTarget, signal?: AbortSignal) {
    return structuredClone(this.lookup('readBucket', projectId, bucketName, undefined, signal).metadata);
  }

  /** A seeded bucket counts as the project's own when its identity names that project. */
  async projectHasBucket({ projectId, bucketName }: BucketTarget, signal?: AbortSignal) {
    this.calls.push({ method: 'projectHasBucket', projectId, bucketName });
    signal?.throwIfAborted();
    const failure = this.failures.get('projectHasBucket')?.shift();
    if (failure) throw failure;
    return this.buckets.get(bucketName)?.metadata.identity.projectId === projectId;
  }

  async listObjectVersions({ projectId, bucketName }: BucketTarget, { maxResults, pageToken, prefix, signal }: ListOptions) {
    const { objects: all } = this.lookup('listObjectVersions', projectId, bucketName,
      prefix === undefined ? { maxResults, pageToken } : { maxResults, pageToken, prefix }, signal);
    const objects = prefix === undefined ? all : all.filter(item => item.name.startsWith(prefix));
    const start = Number(pageToken ?? 0);
    const end = start + maxResults;
    return { items: structuredClone(objects.slice(start, end)), nextPageToken: end < objects.length ? String(end) : null };
  }

  async deleteObjectVersion({ projectId, bucketName }: BucketTarget, object: BucketObjectVersion, signal?: AbortSignal) {
    let bucket;
    try {
      bucket = this.lookup('deleteObjectVersion', projectId, bucketName, object, signal);
    } catch (error) {
      if (error instanceof BucketError && error.code === 'bucket_missing') return;
      throw error;
    }
    const index = bucket.objects.findIndex(item => item.name === object.name && item.generation === object.generation);
    if (index < 0) return;
    const current = bucket.objects[index];
    if (current.metageneration !== object.metageneration) throw new BucketError('metageneration_changed', 'Object metadata changed.', 412);
    if (current.temporaryHold || current.eventBasedHold) throw new BucketError('object_hold', 'Object is held.');
    if (Date.parse(current.retentionExpirationTime ?? '') > Date.now()) throw new BucketError('retention_blocked', 'Object is retained.');
    bucket.objects.splice(index, 1);
  }

  async deleteBucket({ projectId, bucketName }: BucketTarget, expectedMetageneration: string, signal?: AbortSignal) {
    const bucket = this.lookup('deleteBucket', projectId, bucketName, expectedMetageneration, signal);
    if (bucket.metadata.metageneration !== expectedMetageneration) throw new BucketError('metageneration_changed', 'Bucket metadata changed.', 412);
    if (bucket.metadata.retentionPolicy?.isLocked) throw new BucketError('retention_locked', 'Bucket retention is locked.');
    if (bucket.objects.length) throw new BucketError('bucket_not_empty', 'Bucket is not empty.');
    this.buckets.delete(bucketName);
    if (this.loseDeleteResponse) {
      this.loseDeleteResponse = false;
      throw new BucketError('provider_unavailable', 'The delete response was lost.', 503);
    }
  }
}
