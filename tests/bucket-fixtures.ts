import { randomUUID } from 'node:crypto';
import type { ActorContext } from '../packages/core/src/actor';
import type { BucketObjectVersion, BucketsPort, ExternalBucketDeleteRequest } from '../packages/core/src/buckets';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src';

export const bucketAdmin: ActorContext = { actor: 'bucket-admin', organizationId: DEFAULT_ORGANIZATION_ID };
export const projectId = 'soldeck-test-buckets';

export function bucketMetadata(bucketName = 'soldeck-test-artifacts'): Awaited<ReturnType<BucketsPort['readBucket']>> {
  const timeCreated = '2025-01-01T00:00:00.123Z';
  return {
    identity: { projectId, projectNumber: '123456789012', bucketName, timeCreated },
    timeCreated, updated: timeCreated, metageneration: '1', location: 'US', locationType: 'multi-region',
    storageClass: 'STANDARD', uniformBucketLevelAccess: { enabled: true, lockedTime: null }, publicAccessPrevention: 'enforced', versioning: { enabled: true },
    softDeletePolicy: null, retentionPolicy: null, autoclass: null, lifecycle: { ruleCount: 0, rules: [] }, labels: {},
  };
}

export function bucketDeleteRequest(bucketName?: string): ExternalBucketDeleteRequest {
  const { identity, metageneration } = bucketMetadata(bucketName);
  return {
    requestId: randomUUID(), expectedIdentity: identity, expectedMetageneration: metageneration,
    externalWriteConfirmed: true, emptyBeforeDelete: false, bucketNameConfirmation: identity.bucketName,
    protectedEnvironmentConfirmations: [],
  };
}

export function objectVersion(name = 'folder/data.csv', generation = '4294967296000001'): BucketObjectVersion {
  return { name, generation, metageneration: '2', size: '9007199254740993',
    timeDeleted: null, temporaryHold: false, eventBasedHold: false, retentionExpirationTime: null };
}

