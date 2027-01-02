/**
 * The `not_empty` warning for deleting a bucket Soldeck created, alone or with its whole
 * Environment. OpenTofu deletes a managed bucket together with every file in it, so the server
 * counts the files in Google Cloud when the deletion is asked for and names the number; without the
 * user's confirmation of that warning nothing is deleted. An empty bucket (or one Google no longer
 * has) asks nothing.
 */
import { bucketFilesPhrase, type BucketsPort } from '../../core/src/buckets';
import type { OverridableWarning } from '../../core/src/overrides';
import { countBucketObjects, type BucketObjectCount } from '../../gcp/src/gcp-bucket-object-count';

export interface CountedBucket {
  bucketName: string;
  objects: BucketObjectCount;
}

/**
 * Counts the files of each bucket, all at once. A bucket whose files cannot be listed and that the
 * project does not hold counts as missing: the name belongs to a bucket somewhere else in Google
 * Cloud (a create Google refused), so deleting Soldeck's record deletes no file of this project.
 */
export async function countBuckets(port: Pick<BucketsPort, 'listObjectVersions'> & Partial<Pick<BucketsPort, 'projectHasBucket'>>,
  projectId: string, bucketNames: readonly string[], signal?: AbortSignal): Promise<CountedBucket[]> {
  return Promise.all(bucketNames.map(async bucketName => {
    const objects = await countBucketObjects(port, { projectId, bucketName }, { signal });
    if (objects.status === 'unavailable' && port.projectHasBucket
      && await port.projectHasBucket({ projectId, bucketName }, signal).then(has => !has, () => false)) {
      return { bucketName, objects: { status: 'missing' as const } };
    }
    return { bucketName, objects };
  }));
}

/** What the deletion does to one bucket's files, or null when it holds none. */
function contentsClause(bucket: CountedBucket): { counted: string; unlisted?: never } | { unlisted: string; counted?: never } | null {
  const { objects } = bucket;
  if (objects.status === 'missing') return null;
  if (objects.status === 'unavailable') {
    return { unlisted: `Soldeck could not list the files in bucket ${bucket.bucketName} (${objects.reason.replace(/\.$/, '')}), `
      + 'so it cannot say how many there are; every file in it is deleted too.' };
  }
  if (objects.count === 0) return null;
  return { counted: `bucket ${bucket.bucketName} with ${objects.more ? '' : 'the '}${bucketFilesPhrase(objects)} in it` };
}

function joined(parts: readonly string[]) {
  return parts.length <= 1 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/** The warning for deleting one bucket, or null when it holds no files. */
export function bucketDeleteWarning(bucket: CountedBucket): OverridableWarning | null {
  const { objects } = bucket;
  if (objects.status === 'missing' || (objects.status === 'counted' && objects.count === 0)) return null;
  if (objects.status === 'unavailable') return { code: 'not_empty', message: contentsClause(bucket)!.unlisted! };
  return {
    code: 'not_empty',
    message: `Bucket ${bucket.bucketName} holds ${bucketFilesPhrase(objects)}, older versions included. `
      + 'Deleting the bucket deletes them too, and Soldeck cannot bring them back.',
  };
}

/** One warning for every bucket a teardown deletes, or null when none holds files. */
export function teardownBucketsWarning(environmentName: string, buckets: readonly CountedBucket[]): OverridableWarning | null {
  const clauses = buckets.map(contentsClause).filter(clause => clause !== null);
  if (!clauses.length) return null;
  const counted = clauses.flatMap(clause => clause.counted !== undefined ? [clause.counted] : []);
  const unlisted = clauses.flatMap(clause => clause.unlisted !== undefined ? [clause.unlisted] : []);
  const sentences = [
    ...(counted.length ? [`Tearing down ${environmentName} deletes ${joined(counted)}, older versions of files included. `
      + 'Soldeck cannot bring them back.'] : []),
    ...unlisted,
  ];
  return { code: 'not_empty', message: sentences.join(' ') };
}

/** One bucket's files as an audit entry records them (`bucketCountsForAudit`). */
export type AuditedBucketFiles = { bucketName: string; objectCount?: number; moreObjects?: boolean; status?: string };

/**
 * True when a bucket holds more files now than when its deletion was asked (`asked`, from that
 * request's audit entry; null when it recorded none). An empty or missing bucket is never more; one
 * whose files cannot be listed now is, unless they could not be listed then either.
 */
export function moreFilesThanAsked(asked: AuditedBucketFiles | null, now: CountedBucket): boolean {
  const { objects } = now;
  if (objects.status === 'missing' || (objects.status === 'counted' && objects.count === 0)) return false;
  if (objects.status === 'unavailable') return asked?.status !== 'unavailable';
  if (!asked || typeof asked.objectCount !== 'number') return true;
  return objects.count > asked.objectCount || (objects.more && asked.moreObjects !== true);
}

/** For the audit entry: what was counted, without any file names. */
export function bucketCountsForAudit(buckets: readonly CountedBucket[]): AuditedBucketFiles[] {
  return buckets.map(({ bucketName, objects }) => ({
    bucketName,
    ...(objects.status === 'counted' ? { objectCount: objects.count, moreObjects: objects.more } : { status: objects.status }),
  }));
}
