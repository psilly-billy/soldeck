import type { Pool, PoolClient } from 'pg';
import type { ActorContext } from '../../core/src/actor';
import { isUuid, type ProtectionTier } from '../../core/src/applications';
import {
  BucketError, bucketConsoleUrls, type BucketDetail, type BucketEnvironment, type BucketObjectSummary,
  type BucketObservation, type BucketOrigin, type BucketsPort,
} from '../../core/src/buckets';
import {
  HOLDS_SOLDECK_STATE_REFUSAL, SOLDECK_STATE_OBJECT_PREFIXES, SOLDECK_SYSTEM_RESOURCE_CODE, classifySystemResource,
  systemResourceConfigFromEnv, systemResourceWarning, type SystemResource, type SystemResourceConfig,
} from '../../core/src/system-resources';
import { hasSoldeckOwnershipLabels } from '../../core/src/external-resources';
import type { OverridableWarning } from '../../core/src/overrides';
import { foreignInstallSql } from './physical-ownership';
import { activeBucketStatusesSql, bucketOperationTypesSql } from './migrations/036-bucket-operations';
import { hiddenTargetsOf } from './project-reach';
import { hasActiveStateMoveForProject, systemResourceConfig } from './state-location';

export const bucketLockKey = (bucketName: string) => `physical-bucket/${bucketName}`;

// Serialize inventory persistence and target registration with a bucket deletion's project-wide checks.
export async function lockBucketProject(client: PoolClient, projectId: string) {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`bucket-project/${projectId}`]);
}

export async function observeBucket(port: BucketsPort, projectId: string, bucketName: string): Promise<BucketObservation> {
  const signal = AbortSignal.timeout(25_000);
  const metadata = await port.readBucket({ projectId, bucketName }, signal);
  const observedAt = new Date().toISOString();
  let objects: BucketObjectSummary;
  try {
    const { items, nextPageToken } = await port.listObjectVersions({ projectId, bucketName }, { maxResults: 100, signal });
    const truncated = Boolean(nextPageToken);
    objects = {
      hasObjects: items.length ? true : truncated ? null : false,
      hasNoncurrentVersions: items.some(item => Boolean(item.timeDeleted)) ? true : truncated ? null : false,
      sampledObjectCount: items.length,
      sampledBytes: items.reduce((sum, item) => sum + BigInt(item.size), 0n).toString(),
      truncated,
      status: truncated ? 'sampled' : 'complete',
      errorCode: null,
    };
  } catch (error) {
    objects = {
      hasObjects: null, hasNoncurrentVersions: null, sampledObjectCount: 0, sampledBytes: '0',
      truncated: false, status: 'unavailable', errorCode: error instanceof BucketError ? error.code : 'provider_unavailable',
    };
  }
  return { ...metadata, observedAt, objects };
}

export interface BucketRecord {
  id: string;
  bucketName: string;
  status: string;
  provisioned: boolean;
  disconnected: boolean;
  targetId: string;
  projectId: string;
  displayName: string;
  environmentId: string | null;
  environmentName: string | null;
  protectionTier: ProtectionTier | null;
  applicationName: string | null;
  /** Discovered bucket labels (external buckets only). */
  labels: Record<string, unknown> | null;
  /** Discovery found Soldeck state objects in it (external buckets only; a hint, never the guard). */
  holdsSoldeckState?: boolean;
  /** Managed by another Soldeck install (external buckets only). */
  foreignInstall?: boolean;
}

/** Soldeck's own bucket (state, GitHub source, `soldeck-system` label), or null. */
export function systemBucket(bucket: Pick<BucketRecord, 'projectId' | 'bucketName' | 'labels' | 'holdsSoldeckState'>,
  config: SystemResourceConfig = systemResourceConfigFromEnv()): SystemResource | null {
  return classifySystemResource({
    projectId: bucket.projectId, kind: 'bucket', name: bucket.bucketName, labels: bucket.labels,
    holdsSoldeckState: bucket.holdsSoldeckState === true,
  }, config);
}

/** Action phrase of every bucket warning question. */
const DELETE_BUCKET_ACTION = 'delete or empty this bucket';

/** The `state_bucket` / `system_resource` warning for deleting or emptying one of Soldeck's own buckets, or null. */
export function systemBucketWarning(bucket: Pick<BucketRecord, 'projectId' | 'bucketName' | 'labels' | 'holdsSoldeckState'>,
  config?: SystemResourceConfig): OverridableWarning | null {
  const system = systemBucket(bucket, config);
  return system ? systemResourceWarning(system, DELETE_BUCKET_ACTION, bucket.projectId) : null;
}

/** `in_use` warning text for a bucket another Soldeck install manages. */
export const FOREIGN_INSTALL_BUCKET_WARNING =
  'Another Soldeck install manages this bucket. Deleting it here can break what that install runs.';

/** The `in_use` warning for a bucket another Soldeck install manages (stored flag or live `managed-by=soldeck` labels), or null. */
export function foreignInstallBucketWarning(bucket: Pick<BucketRecord, 'labels' | 'foreignInstall'>): OverridableWarning | null {
  return bucket.foreignInstall || hasSoldeckOwnershipLabels(bucket.labels)
    ? { code: 'in_use', message: FOREIGN_INSTALL_BUCKET_WARNING } : null;
}

/** `in_use` warning text for an external bucket an Environment also manages. */
export const MANAGED_BUCKET_ALIAS_WARNING =
  'An Environment manages this bucket. Deleting it here leaves that Environment out of date until its next change.';

/** `state_bucket` warning text when Soldeck could not check a bucket for its records. */
export const SOLDECK_STATE_CHECK_FAILED_MESSAGE =
  'Soldeck could not check whether this bucket holds its records of what it manages. If it does, deleting it loses them.';

/**
 * Pure: the `protected_environment` warning for a project whose Environments include Protected
 * ones (any organization), or null. The older typed confirmation (the exact name of every one of
 * them, all in this organization) counts as accepting it.
 */
export function protectedAliasesWarning(
  aliases: ReadonlyArray<{ id: string; organizationId: string; name: string; protectionTier: ProtectionTier | null }>,
  organizationId: string,
  confirmations: ReadonlyArray<{ environmentId: string; confirmationText: string }> = [],
): OverridableWarning | null {
  const own = organizationId.toLowerCase();
  const protectedAliases = aliases.filter(environment => environment.protectionTier === 'protected');
  if (!protectedAliases.length) return null;
  const byId = new Map(confirmations.map(item => [item.environmentId, item.confirmationText]));
  if (confirmations.length === protectedAliases.length && byId.size === confirmations.length &&
      protectedAliases.every(environment => environment.organizationId === own && byId.get(environment.id) === environment.name)) {
    return null;
  }
  const names = protectedAliases.filter(environment => environment.organizationId === own).map(environment => environment.name);
  const others = protectedAliases.length - names.length;
  const listed = [...names, ...(others ? [`${others} in another organization`] : [])].join(', ');
  return {
    code: 'protected_environment',
    message: `This project runs Protected ${protectedAliases.length === 1 ? 'Environment' : 'Environments'} (${listed}). This change can affect ${protectedAliases.length === 1 ? 'it' : 'them'}.`,
  };
}

/**
 * The content check for Soldeck state in any bucket, whatever its name, labels or Soldeck's own
 * config say (for example another install's unlabelled legacy state bucket). Lists each Soldeck
 * prefix, noncurrent versions included. Returns a `state_bucket` warning when anything is there or
 * when the check failed or was inconclusive (round 17: a warning, not a refusal), null when the
 * bucket has none or is gone.
 */
export async function soldeckStateWarning(port: BucketsPort, target: { projectId: string; bucketName: string },
  signal?: AbortSignal): Promise<OverridableWarning | null> {
  for (const prefix of SOLDECK_STATE_OBJECT_PREFIXES) {
    let found: boolean | null = null;
    try {
      let pageToken: string | undefined;
      // An empty page with a token is rare (GCS may stop early); follow a few, then give up.
      for (let page = 0; page < 3 && found === null; page += 1) {
        const listed = await port.listObjectVersions({ projectId: target.projectId, bucketName: target.bucketName },
          { maxResults: 1, prefix, pageToken, signal });
        if (listed.items.some(item => item.name.startsWith(prefix))) found = true;
        else if (!listed.nextPageToken) found = false;
        else pageToken = listed.nextPageToken;
      }
    } catch (error) {
      if (error instanceof BucketError && error.code === 'bucket_missing') return null;
      return { code: 'state_bucket', message: SOLDECK_STATE_CHECK_FAILED_MESSAGE };
    }
    if (found === true) return { code: 'state_bucket', message: HOLDS_SOLDECK_STATE_REFUSAL };
    if (found === null) return { code: 'state_bucket', message: SOLDECK_STATE_CHECK_FAILED_MESSAGE };
  }
  return null;
}

/** Whether an object name is under a Soldeck state prefix. */
export function isSoldeckStateObject(name: string) {
  return SOLDECK_STATE_OBJECT_PREFIXES.some(prefix => name.startsWith(prefix));
}

type Queryable = Pool | PoolClient;

/**
 * `hiddenCloudTargetIds`: the projects whoever asks cannot reach (`hiddenTargetsOf(actor)`,
 * project-reach.ts). A bucket of one is not found, like an id that names nothing. Required, so no
 * caller can forget it; `null` only where nobody is signed in (a worker).
 */
export async function findBucket(db: Queryable, organizationId: string, origin: BucketOrigin, id: string,
  hiddenCloudTargetIds: readonly string[] | null): Promise<BucketRecord> {
  if (!isUuid(id) || (origin !== 'managed' && origin !== 'external')) {
    throw new BucketError('not_found', 'Bucket was not found.', 404);
  }
  const { rows: [bucket] } = await db.query<BucketRecord>(origin === 'external'
    ? `SELECT er.id, er.native_name AS "bucketName", er.status, true AS provisioned,
          ct.disconnected_at IS NOT NULL AS disconnected, ct.id AS "targetId", ct.project_id AS "projectId",
          ct.display_name AS "displayName", NULL AS "environmentId", NULL AS "environmentName",
          NULL AS "protectionTier", NULL AS "applicationName", er.metadata->'labels' AS labels,
          er.metadata->'holdsSoldeckState' = 'true'::jsonb AS "holdsSoldeckState",
          ${foreignInstallSql('er')} AS "foreignInstall"
       FROM external_resources er JOIN cloud_targets ct
         ON (ct.organization_id, ct.id) = (er.organization_id, er.cloud_target_id)
       WHERE er.organization_id = $1 AND er.id = $2 AND er.resource_type = 'bucket' AND NOT (ct.id = ANY($3::uuid[]))`
    : `SELECT mr.id, mr.name AS "bucketName", mr.status, mr.applied_spec IS NOT NULL AS provisioned,
          ct.disconnected_at IS NOT NULL AS disconnected, ct.id AS "targetId", ct.project_id AS "projectId",
          ct.display_name AS "displayName", e.id AS "environmentId", e.name AS "environmentName",
          e.protection_tier AS "protectionTier", a.name AS "applicationName", NULL::jsonb AS labels
       FROM managed_resources mr JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
       JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
       JOIN applications a ON (a.organization_id, a.id) = (e.organization_id, e.application_id)
       WHERE mr.organization_id = $1 AND mr.id = $2 AND mr.resource_type = 'bucket' AND mr.released_at IS NULL
         AND (mr.status <> 'healthy' OR mr.applied_spec IS NOT NULL) AND NOT (ct.id = ANY($3::uuid[]))`,
  [organizationId, id, [...(hiddenCloudTargetIds ?? [])]]);
  if (!bucket) throw new BucketError('not_found', 'Bucket was not found.', 404);
  return bucket;
}

export async function bucketProjectEnvironments(db: Queryable, projectId: string, lock = false) {
  const { rows } = await db.query<BucketEnvironment & { organizationId: string }>(`
    SELECT e.id, e.organization_id AS "organizationId", e.name, e.protection_tier AS "protectionTier"
    FROM environments e JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
    WHERE ct.project_id = $1
    ORDER BY e.organization_id, e.id ${lock ? 'FOR UPDATE OF e' : ''}
  `, [projectId]);
  return rows;
}

export async function hasActiveBucketOperation(db: Queryable, bucketName: string) {
  const active = await db.query(`SELECT 1 FROM operations
    WHERE operation_type IN ${bucketOperationTypesSql} AND status IN ${activeBucketStatusesSql}
      AND resource_name = $1 LIMIT 1`, [bucketName]);
  return Boolean(active.rowCount);
}

export async function hasActiveBucketOperationForEnvironment(db: Queryable, organizationId: string, environmentId: string) {
  const active = await db.query(`SELECT 1 FROM environments e
    JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
    JOIN operations o ON o.parameters->>'projectId' = ct.project_id
    WHERE e.organization_id = $1 AND e.id = $2
      AND o.operation_type IN ${bucketOperationTypesSql} AND o.status IN ${activeBucketStatusesSql}
    LIMIT 1`, [organizationId, environmentId]);
  return Boolean(active.rowCount);
}

export async function hasManagedBucketAlias(db: Queryable, projectId: string, bucketName: string) {
  const alias = await db.query(`SELECT 1 FROM managed_resources mr
    JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
    JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
    WHERE ct.project_id = $1 AND mr.resource_type = 'bucket' AND mr.name = $2
      AND mr.released_at IS NULL AND (mr.status <> 'healthy' OR mr.applied_spec IS NOT NULL)
    LIMIT 1`, [projectId, bucketName]);
  return Boolean(alias.rowCount);
}

export async function hasConflictingBucketChanges(db: Queryable, projectId: string) {
  const conflict = await db.query(`
    SELECT 1 FROM environments e JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
    WHERE ct.project_id = $1 AND (
      EXISTS (SELECT 1 FROM structural_changes sc
        WHERE (sc.organization_id, sc.environment_id) = (e.organization_id, e.id)
          AND sc.status IN ('planning', 'awaiting_confirmation', 'applying', 'recovery_required'))
      OR EXISTS (SELECT 1 FROM environment_teardowns et
        WHERE (et.organization_id, et.environment_id) = (e.organization_id, e.id)
          AND et.status IN ('planning', 'awaiting_confirmation', 'destroying', 'auditing', 'recovery_required'))
    ) LIMIT 1`, [projectId]);
  return Boolean(conflict.rowCount) || await hasActiveStateMoveForProject(db, projectId);
}

export function buckets(pool: Pool, actor: ActorContext, port: BucketsPort,
  configured?: SystemResourceConfig) {
  return {
    async detail(origin: BucketOrigin, id: string): Promise<BucketDetail> {
      const systemConfig = configured ?? await systemResourceConfig(pool, { hiddenCloudTargetIds: hiddenTargetsOf(actor) });
      const bucket = await findBucket(pool, actor.organizationId, origin, id, hiddenTargetsOf(actor));
      const environment = bucket.environmentId ? {
        id: bucket.environmentId, name: bucket.environmentName!, protectionTier: bucket.protectionTier!, applicationName: bucket.applicationName!,
      } : null;
      const aliases = origin === 'external' ? await bucketProjectEnvironments(pool, bucket.projectId) : [];
      const protectedEnvironments = origin === 'managed'
        ? environment?.protectionTier === 'protected' ? [{ id: environment.id, name: environment.name }] : []
        : aliases.filter(alias => alias.organizationId === actor.organizationId && alias.protectionTier === 'protected')
          .map(({ id, name }) => ({ id, name }));
      const system = systemBucket(bucket, systemConfig);
      // Hard blockers only (round 17): a disconnected project or another change already running.
      let blocker: [string, string] | null = null;
      if (bucket.disconnected) blocker = ['target_disconnected', 'Connect the project first.'];
      else if (await hasActiveBucketOperation(pool, bucket.bucketName)) {
        blocker = ['resource_busy', 'A deletion is already active for this bucket.'];
      } else if (await hasConflictingBucketChanges(pool, bucket.projectId)) {
        blocker = ['resource_busy', 'A structural change or teardown is active in the project.'];
      }
      // What deleting will ask to confirm. The object-content checks run on the delete request itself.
      const warnings = [
        systemBucketWarning(bucket, systemConfig),
        origin === 'external' ? foreignInstallBucketWarning(bucket) : null,
        origin === 'external' && await hasManagedBucketAlias(pool, bucket.projectId, bucket.bucketName)
          ? { code: 'in_use', message: MANAGED_BUCKET_ALIAS_WARNING } satisfies OverridableWarning : null,
        origin === 'external' ? protectedAliasesWarning(aliases, actor.organizationId) : null,
      ].filter((warning): warning is OverridableWarning => Boolean(warning));
      // Information for the UI: which Soldeck-specific warning comes first (never a refusal).
      const notice: [string, string] | null = system ? [SOLDECK_SYSTEM_RESOURCE_CODE, system.reason] : null;
      return {
        origin, resourceId: bucket.id, bucketName: bucket.bucketName, lastKnownStatus: bucket.status,
        provisioned: bucket.provisioned, disconnected: bucket.disconnected,
        target: { id: bucket.targetId, projectId: bucket.projectId, displayName: bucket.displayName },
        environment, protectedEnvironments, system,
        capability: {
          canDelete: blocker === null, code: (blocker ?? notice)?.[0] ?? null, reason: (blocker ?? notice)?.[1] ?? null,
          warnings,
          mode: origin === 'managed' ? 'opentofu' : 'external_operation',
          requiresExternalWriteConfirmation: origin === 'external',
        },
        consoleUrls: bucketConsoleUrls(bucket.projectId, bucket.bucketName),
      };
    },
    async observe(origin: BucketOrigin, id: string) {
      const bucket = await findBucket(pool, actor.organizationId, origin, id, hiddenTargetsOf(actor));
      if (bucket.disconnected) throw new BucketError('target_disconnected', 'Connect the project first.');
      if (!bucket.provisioned) throw new BucketError('not_provisioned', 'This bucket has not been provisioned.');
      return observeBucket(port, bucket.projectId, bucket.bucketName);
    },
  };
}

