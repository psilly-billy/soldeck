/**
 * How many files a bucket holds, read from Cloud Storage at the moment a deletion is asked for, so
 * the "are you sure?" can name the number. Older versions of files count too: deleting the bucket
 * deletes them as well. A very large bucket is not listed to the end: the answer is then "at least N".
 */
import { BucketError, type BucketsPort, type BucketTarget } from '../../core/src/buckets';

export type BucketObjectCount =
  /** `more`: listing stopped at the limit, so the bucket holds at least `count` files. */
  | { status: 'counted'; count: number; more: boolean }
  /** Google has no such bucket (any more): there is nothing in it to delete. */
  | { status: 'missing' }
  /** The listing failed: `reason` is Google's answer in plain words. */
  | { status: 'unavailable'; reason: string };

/** The most Cloud Storage returns in one page of a listing. */
const PAGE_SIZE = 1000;
/** Ten pages: a bucket with more files is "at least 10,000", and the request stays quick. */
export const BUCKET_COUNT_LIMIT = 10_000;
/** The whole count may take this long before it is given up as "could not be listed". */
const COUNT_TIMEOUT_MS = 20_000;

export async function countBucketObjects(port: Pick<BucketsPort, 'listObjectVersions'>, target: BucketTarget,
  options: { limit?: number; signal?: AbortSignal } = {}): Promise<BucketObjectCount> {
  const limit = options.limit ?? BUCKET_COUNT_LIMIT;
  const timeout = AbortSignal.timeout(COUNT_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let count = 0;
  let pageToken: string | undefined;
  try {
    for (;;) {
      const page = await port.listObjectVersions(target, {
        maxResults: Math.min(PAGE_SIZE, limit - count), ...(pageToken ? { pageToken } : {}), signal,
      });
      count += page.items.length;
      // Google may answer a page with no items and a token: only a missing token ends the listing.
      if (!page.nextPageToken) return { status: 'counted', count, more: false };
      if (count >= limit) return { status: 'counted', count, more: true };
      pageToken = page.nextPageToken;
    }
  } catch (error) {
    if (error instanceof BucketError && error.code === 'bucket_missing') return { status: 'missing' };
    if (options.signal?.aborted) throw error;
    return {
      status: 'unavailable',
      reason: timeout.aborted ? 'Listing its files took too long.'
        : error instanceof BucketError ? error.message : 'Cloud Storage could not be reached.',
    };
  }
}
