import { installInstanceScope } from './environment-records';
import { soldeckArtifactRepository } from '../../core/src/system-resources';
import { installConflictFromDatabaseError } from '../../core/src/install-identity';
import { randomUUID } from 'node:crypto';
import { hasActiveBucketOperationForEnvironment } from './buckets';
import { queuedBehindChanges, waitBrieflyForLocks, type ChangeQueueScope } from './change-queue';
import { hiddenTargetsOf, refuseHidden as refuseHiddenFrom } from './project-reach';
import { knownEnvironmentIds } from './physical-ownership';
import { assertOwnershipEnvironmentAvailable } from './ownership-reservations';
import {
  copiedDatabaseCheck, getInstallIdentity, recordInstallConflict, unconfirmedInstallConflict,
} from './install-identity';
import { isInstallConflictError } from '../../core/src/install-identity';
import type { ActorContext } from '../../core/src/actor';
import { requireOverrides, type OverridableWarning } from '../../core/src/overrides';
import { hasActiveServiceTrafficOperation, reconcileOrphanedRollbacks } from './deployments';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import { ensureQueueOptions, JOB_HEARTBEAT_SECONDS, LONG_JOB_EXPIRE_SECONDS } from './queue-limits';
import { backgroundHiddenTargets, runBackgroundSweep } from './background-work';
import { CloudTargetNotFound } from '../../core/src/index';
import { changesWaitForReview, isUuid, type Environment } from '../../core/src/applications';
import type { ManageableResourceType } from '../../core/src/external-resources';
import {
  DatabaseDeleteRequestError, parseDatabaseDeletionBackup, parseStoredDeletionChoice,
  type DatabaseDeletionBackup, type DatabaseDeletionChoice,
} from '../../core/src/database-deletion';
import {
  EnvironmentLockedError,
  InvalidConfirmationError,
  ManagedResourceNotFound,
  PREVIEWED_AGAIN_NOTE,
  PreviewOutdatedError,
  StalePreviewError,
} from '../../core/src/managed-resources';
import {
  CloudAuditNotFound,
  TeardownInvalidStateError,
  TeardownInvalidPlanConfirmationError,
  TeardownNotFound,
  buildTeardownStateObjectsTarget,
  formatArtifactRegistryDigestRef,
  parseArtifactRegistryDigestRef,
  type CloudAuditExternalResourceInput,
  type CloudAuditItem,
  type CloudAuditManagedResourceInput,
  type CloudAuditPort,
  type CloudAuditReport,
  type EnvironmentDestroyPort,
  type EnvironmentDestroyResourceInput,
  type EnvironmentTeardownRun,
  type TeardownImageArtifact,
  type TeardownRecoveryRequest,
  type TeardownSourceArchiveArtifact,
} from '../../core/src/audit-teardown';

export const CLOUD_TARGET_AUDIT_QUEUE = 'cloud-target-audit';
export const ENVIRONMENT_TEARDOWN_QUEUE = 'environment-teardown';

interface CloudAuditJob {
  organizationId: string;
  auditId: string;
  /** Only on a job the lost-work check sent: its recoveries in a row (`LOST_WORK_RECOVERY_LIMIT`). */
  recoveries?: number;
}

interface TeardownJob {
  organizationId: string;
  teardownId: string;
  reconcilePlanRef?: string;
  /** Only on a job the lost-work check sent: its recoveries in a row (`LOST_WORK_RECOVERY_LIMIT`). */
  recoveries?: number;
}

interface TargetEnvironment extends Environment {
  projectId: string;
  region: string;
  disconnected: boolean;
}

type DestroyedResource = Pick<EnvironmentDestroyResourceInput, 'id' | 'resourceType' | 'name'>;
type PersistedImageArtifactEntry = TeardownImageArtifact & { kind: 'teardown_image_artifact' };
type PersistedSourceArchiveEntry = TeardownSourceArchiveArtifact & { kind: 'teardown_source_archive_artifact' };
type PersistedAuditResourceEntry =
  | DestroyedResource
  | PersistedImageArtifactEntry
  | PersistedSourceArchiveEntry;

/** Shared with the image build and the system-resource rule (`SOLDECK_ARTIFACT_REPOSITORY`). */
const SOLDECK_ARTIFACT_REPOSITORY = soldeckArtifactRepository();
const GENERATION_PATTERN = /^[1-9]\d*$/;

function isPersistedImageArtifact(entry: PersistedAuditResourceEntry): entry is PersistedImageArtifactEntry {
  return 'kind' in entry && entry.kind === 'teardown_image_artifact';
}

function isPersistedSourceArchive(entry: PersistedAuditResourceEntry): entry is PersistedSourceArchiveEntry {
  return 'kind' in entry && entry.kind === 'teardown_source_archive_artifact';
}

function splitPersistedAuditResources(entries: readonly PersistedAuditResourceEntry[] | null): {
  destroyedResources: DestroyedResource[];
  imageArtifacts: TeardownImageArtifact[];
  sourceArchiveArtifacts: TeardownSourceArchiveArtifact[];
} {
  const destroyedResources: DestroyedResource[] = [];
  const imageArtifacts: TeardownImageArtifact[] = [];
  const sourceArchiveArtifacts: TeardownSourceArchiveArtifact[] = [];

  for (const entry of entries ?? []) {
    if (isPersistedImageArtifact(entry)) {
      const { kind: _kind, ...artifact } = entry;
      imageArtifacts.push(artifact);
    } else if (isPersistedSourceArchive(entry)) {
      const { kind: _kind, ...artifact } = entry;
      sourceArchiveArtifacts.push(artifact);
    } else {
      destroyedResources.push(entry);
    }
  }

  return { destroyedResources, imageArtifacts, sourceArchiveArtifacts };
}

function mergeImageArtifacts(
  existing: readonly TeardownImageArtifact[],
  collected: readonly TeardownImageArtifact[],
): TeardownImageArtifact[] {
  const map = new Map<string, TeardownImageArtifact>();
  for (const item of [...existing, ...collected]) {
    const key = `${item.projectId}/${item.region}/${item.repository}/${item.packageName}:${item.tag}`;
    const prior = map.get(key);
    map.set(key, prior ? { ...prior, ...item, digest: item.digest ?? prior.digest } : item);
  }
  return [...map.values()];
}

function mergeSourceArchiveArtifacts(
  existing: readonly TeardownSourceArchiveArtifact[],
  collected: readonly TeardownSourceArchiveArtifact[],
): TeardownSourceArchiveArtifact[] {
  const map = new Map<string, TeardownSourceArchiveArtifact>();
  for (const item of [...existing, ...collected]) {
    const key = `${item.bucket}/${item.object}#${item.generation ?? ''}`;
    if (!map.has(key)) map.set(key, item);
  }
  return [...map.values()];
}

async function collectEnvironmentDeploymentArtifacts(
  client: PoolClient,
  organizationId: string,
  environment: Pick<TargetEnvironment, 'id' | 'projectId' | 'region'>,
): Promise<{
  imageArtifacts: TeardownImageArtifact[];
  sourceArchiveArtifacts: TeardownSourceArchiveArtifact[];
}> {
  const { rows } = await client.query<{
    deploymentId: string;
    sourceType: string | null;
    image: string | null;
    stagedBuildSource: unknown;
    resourceType: 'service' | 'job';
    resourceName: string;
  }>(
    `SELECT
       d.id AS "deploymentId",
       d.source_config->>'sourceType' AS "sourceType",
       d.image,
       d.staged_build_source AS "stagedBuildSource",
       mr.resource_type AS "resourceType",
       mr.name AS "resourceName"
     FROM deployments d
     JOIN managed_resources mr
       ON (mr.organization_id, mr.environment_id, mr.id) = (d.organization_id, d.environment_id, d.managed_resource_id)
     WHERE d.organization_id = $1
       AND d.environment_id = $2
       AND mr.adoption IS NULL
       AND mr.resource_type IN ('service', 'job')
     ORDER BY d.created_at, d.id`,
    [organizationId, environment.id],
  );

  const imageArtifacts: TeardownImageArtifact[] = [];
  const sourceArchiveArtifacts: TeardownSourceArchiveArtifact[] = [];

  for (const row of rows) {
    if (row.sourceType === 'git_cloud_build') {
      const parsed = typeof row.image === 'string' ? parseArtifactRegistryDigestRef(row.image) : null;
      const matchesTarget =
        parsed !== null &&
        parsed.projectId === environment.projectId &&
        parsed.repository === SOLDECK_ARTIFACT_REPOSITORY &&
        parsed.packageName === row.resourceName;
      imageArtifacts.push({
        deploymentId: row.deploymentId,
        resourceType: row.resourceType,
        projectId: environment.projectId,
        region: matchesTarget ? parsed.region : environment.region,
        repository: SOLDECK_ARTIFACT_REPOSITORY,
        packageName: row.resourceName,
        tag: row.deploymentId,
        ...(matchesTarget ? { digest: parsed.digest } : {}),
      });
    }

    if (row.stagedBuildSource && typeof row.stagedBuildSource === 'object' && !Array.isArray(row.stagedBuildSource)) {
      const staged = row.stagedBuildSource as Record<string, unknown>;
      const bucket = typeof staged.bucket === 'string' && staged.bucket.trim() ? staged.bucket.trim() : null;
      const object = typeof staged.object === 'string' && staged.object.trim() ? staged.object.trim() : null;
      const generation = typeof staged.generation === 'string' && GENERATION_PATTERN.test(staged.generation)
        ? staged.generation
        : undefined;
      if (bucket && object) {
        sourceArchiveArtifacts.push({
          deploymentId: row.deploymentId,
          bucket,
          object,
          ...(generation ? { generation } : {}),
        });
      }
    }
  }

  return {
    imageArtifacts: mergeImageArtifacts([], imageArtifacts),
    sourceArchiveArtifacts: mergeSourceArchiveArtifacts([], sourceArchiveArtifacts),
  };
}

function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

async function findOtherEnvironmentImageDigests(
  pool: Pool,
  organizationId: string,
  environmentId: string,
  projectIds: readonly string[],
): Promise<string[]> {
  const uniqueProjects = [...new Set(projectIds)];
  if (uniqueProjects.length === 0) return [];
  const projectSet = new Set(uniqueProjects);
  const patterns = uniqueProjects.map(
    projectId => `%-docker.pkg.dev/${escapeSqlLike(projectId)}/${SOLDECK_ARTIFACT_REPOSITORY}/%@sha256:%`,
  );

  const { rows } = await pool.query<{ image: string | null; sourceImage: string | null }>(
    `SELECT DISTINCT
       d.image,
       d.source_config->>'image' AS "sourceImage"
     FROM deployments d
     WHERE NOT (d.organization_id = $1 AND d.environment_id = $2)
       AND (
         (d.image IS NOT NULL AND d.image LIKE ANY($3::text[]))
         OR (d.source_config->>'image' IS NOT NULL AND d.source_config->>'image' LIKE ANY($3::text[]))
       )`,
    [organizationId, environmentId, patterns],
  );

  const refs = new Set<string>();
  for (const row of rows) {
    for (const candidate of [row.image, row.sourceImage]) {
      if (!candidate) continue;
      const parsed = parseArtifactRegistryDigestRef(candidate);
      if (parsed && projectSet.has(parsed.projectId) && parsed.repository === SOLDECK_ARTIFACT_REPOSITORY) {
        refs.add(formatArtifactRegistryDigestRef(parsed));
      }
    }
  }
  return [...refs];
}

interface TeardownRow extends EnvironmentTeardownRun {
  confirmationToken: string | null;
}

const auditColumns = `
  id,
  organization_id AS "organizationId",
  cloud_target_id AS "cloudTargetId",
  status,
  items,
  billable_count AS "billableCount",
  orphan_count AS "orphanCount",
  error_message AS "errorMessage",
  created_at::text AS "createdAt",
  completed_at::text AS "completedAt"
`;

const teardownColumns = `
  id,
  organization_id AS "organizationId",
  environment_id AS "environmentId",
  status,
  destroy_preview AS "destroyPreview",
  plan_ref AS "planRef",
  plan_digest AS "planDigest",
  confirmed_plan_digest AS "confirmedPlanDigest",
  recovery_reason AS "recoveryReason",
  post_audit_items AS "postAuditItems",
  remaining_billable_count AS "remainingBillableCount",
  error_message AS "errorMessage",
  created_at::text AS "createdAt",
  completed_at::text AS "completedAt"
`;

/**
 * Recorded on a teardown that deleting its whole Application started. The user approved it there
 * (the typed application name after the list of everything deleted), so an Environment that reviews
 * its changes does not wait again. A Protected one also needs `protected_environment`.
 */
export const APPLICATION_DELETION_APPROVAL = 'application_deletion';

const activeStructuralStatuses = "('planning', 'awaiting_confirmation', 'applying', 'recovery_required')";
const activeTeardownStatuses = "('planning', 'awaiting_confirmation', 'destroying', 'auditing', 'recovery_required')";
const activeDeploymentStatuses = "('queued', 'building', 'migrating', 'rolling_out')";

/** Note on a cost-audit item another Soldeck install manages (instead of "potential orphan"). */
export const FOREIGN_INSTALL_AUDIT_NOTE =
  'Managed by another Soldeck install: labeled managed-by=soldeck for an environment this install does not have.';

/**
 * The audit adapter calls every untracked `managed-by=soldeck` resource a potential orphan. One
 * whose `soldeck-env` this install never had (or has no `soldeck-env`) belongs to another Soldeck
 * install: say so, and don't count it as drift or orphan here.
 */
export async function relabelForeignInstallItems(
  db: Pool | PoolClient, items: CloudAuditItem[], managed: readonly Pick<CloudAuditManagedResourceInput, 'resourceType' | 'name'>[],
): Promise<CloudAuditItem[]> {
  const tracked = new Set(managed.map(resource => `${resource.resourceType}:${resource.name}`));
  const untracked = (item: CloudAuditItem) => item.ownership === 'managed' && !item.artifactKind &&
    !tracked.has(`${item.resourceType}:${item.nativeName}`);
  const candidates = items.filter(untracked);
  if (!candidates.length) return items;
  const ours = await knownEnvironmentIds(db, candidates.flatMap(item => item.environmentId ? [item.environmentId] : []));
  return items.map(item => untracked(item) && !(item.environmentId && ours.has(item.environmentId.toLowerCase()))
    ? { ...item, ownership: 'external' as const, driftOrOrphan: false, notes: FOREIGN_INSTALL_AUDIT_NOTE }
    : item);
}

/**
 * `queue`: a transaction started by a request. It answers `waiting_for_change` for that scope
 * instead of blocking on a row a running change holds (change-queue.ts). Never set by the workers.
 */
async function transaction<T>(pool: Pool, run: (client: PoolClient) => Promise<T>, queue?: ChangeQueueScope): Promise<T> {
  if (queue) {
    return queuedBehindChanges(pool, queue, () => transaction(pool, async client => {
      await waitBrieflyForLocks(client);
      return run(client);
    }));
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    if ((error as { constraint?: string }).constraint === 'environment_teardown_active_environment') {
      throw new EnvironmentLockedError('This Environment already has an active teardown Operation.');
    }
    throw error;
  } finally {
    client.release();
  }
}

async function findCloudTarget(
  db: Pool | PoolClient,
  organizationId: string,
  cloudTargetId: string,
  lock: '' | 'FOR UPDATE' = '',
) {
  if (!isUuid(cloudTargetId)) throw new CloudTargetNotFound('Project not found.');
  const { rows: [target] } = await db.query<{
    id: string;
    organizationId: string;
    projectId: string;
    defaultRegion: string;
  }>(
    `SELECT id, organization_id AS "organizationId", project_id AS "projectId", default_region AS "defaultRegion"
     FROM cloud_targets
     WHERE organization_id = $1 AND id = $2 AND disconnected_at IS NULL ${lock}`,
    [organizationId, cloudTargetId],
  );
  if (!target) throw new CloudTargetNotFound('Project not found.');
  return target;
}

async function findEnvironment(
  db: Pool | PoolClient,
  organizationId: string,
  environmentId: string,
  lock: '' | 'FOR UPDATE OF e' | 'FOR SHARE OF e, ct' = '',
): Promise<TargetEnvironment> {
  if (!isUuid(environmentId)) throw new ManagedResourceNotFound('Environment not found.');
  const { rows: [environment] } = await db.query<TargetEnvironment>(
    `SELECT
       e.id,
       e.name,
       e.organization_id AS "organizationId",
       e.application_id AS "applicationId",
       e.cloud_target_id AS "cloudTargetId",
       e.protection_tier AS "protectionTier",
       e.review_changes AS "reviewChanges",
       ct.project_id AS "projectId",
       ct.default_region AS region,
       ct.disconnected_at IS NOT NULL AS disconnected
     FROM environments e
     JOIN cloud_targets ct
       ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
     WHERE e.organization_id = $1 AND e.id = $2 ${lock}`,
    [organizationId, environmentId],
  );
  if (!environment) throw new ManagedResourceNotFound('Environment not found.');
  return environment;
}

async function assertNoDatabaseOperations(db: Pool | PoolClient, organizationId: string, environmentId: string) {
  const active = await db.query(`SELECT 1 FROM operations WHERE organization_id=$1
    AND status IN ('awaiting_confirmation','queued','running') AND left(operation_type, 3) = 'db_'
    AND (environment_id=$2 OR parameters->>'sourceEnvironmentId'=$2::text) LIMIT 1`, [organizationId, environmentId]);
  if (active.rowCount) throw new EnvironmentLockedError('Cannot tear down an Environment while a database operation is active.');
  const admin = await db.query(`SELECT 1 FROM database_admin_mutations dam
    WHERE dam.reservation_released_at IS NULL AND (
      (dam.organization_id = $1 AND dam.environment_id = $2)
      OR EXISTS (
        SELECT 1 FROM managed_resources mr
        JOIN environments e ON (e.organization_id,e.id) = (mr.organization_id,mr.environment_id)
        JOIN cloud_targets ct ON (ct.organization_id,ct.id) = (e.organization_id,e.cloud_target_id)
        WHERE mr.organization_id = $1 AND mr.environment_id = $2 AND mr.resource_type = 'database'
          AND ct.project_id = dam.project_id AND mr.name = dam.instance_name
      )
    ) LIMIT 1`, [organizationId, environmentId]);
  if (admin.rowCount) throw new EnvironmentLockedError('Cannot tear down an Environment while a database administration mutation is active.');

}

/** The warnings the user accepted for this teardown (migration 051). */
async function teardownConfirmedOverrides(db: Pool | PoolClient, organizationId: string, teardownId: string): Promise<string[]> {
  const { rows: [row] } = await db.query<{ confirmedOverrides: string[] }>(`SELECT confirmed_overrides AS "confirmedOverrides"
    FROM environment_teardowns WHERE organization_id = $1 AND id = $2`, [organizationId, teardownId]);
  return row?.confirmedOverrides ?? [];
}

/**
 * The teardown's safety checks. "Are you sure?" warnings: an environment from a copied
 * database (`copied_database`) and services added from Google Cloud, which a teardown leaves
 * running (`in_use`). With `confirmed` (a request) they are asked once, together with what the
 * teardown already recorded, and the accepted codes are returned for the caller to record. Without
 * it (the worker) a warning the teardown did not record refuses. Everything else is a lock.
 */
async function assertEnvironmentAvailableForTeardown(
  db: Pool | PoolClient,
  organizationId: string,
  environmentId: string,
  ignoreTeardownId: string | undefined,
  confirmed?: ReadonlySet<string>,
): Promise<string[]> {
  await assertOwnershipEnvironmentAvailable(db, organizationId, environmentId, null);
  const recorded = ignoreTeardownId ? await teardownConfirmedOverrides(db, organizationId, ignoreTeardownId) : [];
  const copied = await copiedDatabaseCheck(db, organizationId, [environmentId]);
  const { rows: adopted } = await db.query<{ name: string }>(`SELECT name FROM managed_resources
    WHERE organization_id = $1 AND environment_id = $2 AND adoption IS NOT NULL AND released_at IS NULL ORDER BY name`,
  [organizationId, environmentId]);
  const adoptedWarning: OverridableWarning | null = adopted.length ? {
    code: 'in_use',
    message: `${adopted.map(row => row.name).join(', ')} ${adopted.length === 1 ? 'was' : 'were'} added to this Environment from Google Cloud. `
      + 'Tearing it down leaves ' + (adopted.length === 1 ? 'it' : 'them') + ' running, still in this Environment until released.',
  } : null;
  let accepted: string[] = [];
  if (confirmed) {
    accepted = requireOverrides(new Set([...confirmed, ...recorded]), [copied.warning, adoptedWarning]).map(warning => warning.code);
    if (copied.warning) await copied.allow();
  } else {
    if (copied.conflict && !recorded.includes('copied_database')) throw new EnvironmentLockedError(copied.conflict.reason);
    if (adoptedWarning && !recorded.includes('in_use')) throw new EnvironmentLockedError('Release adopted services first.');
  }
  if (await hasActiveServiceTrafficOperation(db, organizationId, environmentId)) {
    throw new EnvironmentLockedError('Cannot tear down an Environment while a Service traffic Operation is active.');
  }
  await assertNoDatabaseOperations(db, organizationId, environmentId);
  if (await hasActiveBucketOperationForEnvironment(db, organizationId, environmentId)) {
    throw new EnvironmentLockedError('Cannot tear down an Environment while a bucket deletion is active in the project.');
  }
  const activeStructural = await db.query(
    `SELECT 1 FROM structural_changes
     WHERE organization_id = $1 AND environment_id = $2 AND status IN ${activeStructuralStatuses}`,
    [organizationId, environmentId],
  );
  if (activeStructural.rowCount) {
    throw new EnvironmentLockedError('Cannot tear down an Environment while a structural change is active or awaiting recovery.');
  }

  await reconcileOrphanedRollbacks(db, organizationId, environmentId);
  const activeDeployments = await db.query(
    `SELECT 1 FROM deployments
     WHERE organization_id = $1 AND environment_id = $2 AND status IN ${activeDeploymentStatuses}
     LIMIT 1`,
    [organizationId, environmentId],
  );
  if (activeDeployments.rowCount) {
    throw new EnvironmentLockedError('Cannot tear down an Environment while a deployment is active.');
  }

  const activeTeardown = await db.query(
    `SELECT 1 FROM environment_teardowns
     WHERE organization_id = $1 AND environment_id = $2 AND status IN ${activeTeardownStatuses}
       AND ($3::uuid IS NULL OR id <> $3::uuid)`,
    [organizationId, environmentId, ignoreTeardownId ?? null],
  );
  if (activeTeardown.rowCount) {
    throw new EnvironmentLockedError('This Environment already has an active teardown Operation.');
  }
  return accepted;
}

/** Adds warnings accepted while confirming or recovering a teardown to the ones it recorded. */
async function recordTeardownOverrides(client: PoolClient, organizationId: string, teardownId: string, accepted: readonly string[]) {
  if (!accepted.length) return;
  await client.query(`UPDATE environment_teardowns SET confirmed_overrides = ARRAY(
      SELECT DISTINCT unnest(confirmed_overrides || $3::text[]) ORDER BY 1)
    WHERE organization_id = $1 AND id = $2`, [organizationId, teardownId, accepted]);
}

async function appendCloudAuditLog(
  client: PoolClient,
  organizationId: string,
  cloudTargetId: string,
  actor: string,
  action: 'cloud_audit_requested' | 'cloud_audit_completed',
  outcome: string,
  details: object,
): Promise<void> {
  await client.query(
    `INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [organizationId, cloudTargetId, actor, action, outcome, details],
  );
}

async function appendTeardownAuditLog(
  client: PoolClient,
  environment: TargetEnvironment,
  actor: string,
  action:
    | 'environment_teardown_requested'
    | 'environment_teardown_confirmed'
    | 'environment_teardown_planned'
    | 'environment_teardown_discarded'
    | 'environment_teardown_preview_outdated'
    | 'environment_teardown_recovery_requested'
    | 'environment_teardown_recovery_required'
    | 'environment_teardown_completed'
    | 'environment_teardown_failed',
  outcome: string,
  details: object,
): Promise<void> {
  await client.query(
    `INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id, actor, action, outcome, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      environment.organizationId,
      environment.applicationId,
      environment.id,
      environment.cloudTargetId,
      actor,
      action,
      outcome,
      details,
    ],
  );
}

/**
 * A cost scan only reads Google Cloud (each read gives up after 45 seconds), so 30 minutes is far
 * more than one needs. A teardown job runs several OpenTofu commands of up to 90 minutes each plus
 * Cloud SQL deletions, so it gets the long limit, longer than its own `TEARDOWN_TIME_LIMIT_MS`; the
 * heartbeat, not the limit, notices a worker that stopped (queue-limits.ts).
 */
export const CLOUD_TARGET_AUDIT_QUEUE_OPTIONS = { expireInSeconds: 1800, retryDelay: 300 } as const;
export const ENVIRONMENT_TEARDOWN_QUEUE_OPTIONS = {
  expireInSeconds: LONG_JOB_EXPIRE_SECONDS, heartbeatSeconds: JOB_HEARTBEAT_SECONDS, retryDelay: 300,
} as const;

/**
 * How long one teardown job may run before Soldeck stops it. A real teardown needs far less: each
 * OpenTofu command already stops after 90 minutes, a Cloud SQL deletion with its final backup
 * usually takes minutes to half an hour (Soldeck waits up to 45), and one job runs about ten
 * commands. Twelve hours is room for eight commands that each run to their own limit. The queue's
 * limit (`LONG_JOB_EXPIRE_SECONDS`, a day) is longer, so this stop, with its plain reason, always
 * comes first (docs/adr/0004, queue-limits.ts).
 */
export const TEARDOWN_TIME_LIMIT_MS = 12 * 60 * 60_000;

/** The reason a teardown stopped at `TEARDOWN_TIME_LIMIT_MS` shows (the user then chooses what to do). */
export function teardownTimeLimitReason(limitMs = TEARDOWN_TIME_LIMIT_MS): string {
  const minutes = Math.max(1, Math.round(limitMs / 60_000));
  const span = minutes >= 120 ? `${Number((minutes / 60).toFixed(1))} hours` : minutes === 1 ? '1 minute' : `${minutes} minutes`;
  return `Soldeck stopped this teardown because it was still running after ${span}. Part of the environment may ` +
    'already be deleted. Check whether the teardown finished in Google Cloud, or prepare it again.';
}

export interface AuditTeardownWorkerOptions {
  /**
   * Aborted when the worker is stopping (Ctrl+C, the terminal closed). A running teardown stops its
   * OpenTofu command, keeps its status, and carries on when the worker starts again.
   */
  stopping?: AbortSignal;
  /** Tests only: a shorter `TEARDOWN_TIME_LIMIT_MS`. */
  teardownTimeLimitMs?: number;
}

/** The recurring check for teardowns and cost scans whose job ran out of tries (`queueLostAuditTeardownWork`). */
export const AUDIT_TEARDOWN_RECOVERY_QUEUE = 'audit-teardown-recovery';

export async function ensureAuditTeardownQueues(boss: PgBoss): Promise<void> {
  await ensureQueueOptions(boss, CLOUD_TARGET_AUDIT_QUEUE, CLOUD_TARGET_AUDIT_QUEUE_OPTIONS);
  await ensureQueueOptions(boss, ENVIRONMENT_TEARDOWN_QUEUE, ENVIRONMENT_TEARDOWN_QUEUE_OPTIONS);
}

/**
 * Cost scans and teardowns in progress with no job waiting or running: their job was lost (a
 * database restored from a backup, a queue cleared, a job that ran out of tries). A teardown that
 * waits for the user (approval, recovery) is left to the user.
 */
interface LostWork {
  /** Recoveries in a row: the `recoveries` of the newest job of this work (0 when a user or a step queued it). */
  recoveries: number;
  /** A run still holds the work's lease (its job was failed while it is alive, for example after a sleep). */
  leaseHeld: boolean;
  /** pg-boss's record of why the newest job ended, for the Activity entry. */
  lastError: string | null;
}

async function workWithoutJob(client: PoolClient, hiddenCloudTargetIds: readonly string[]) {
  const noLiveJob = (key: string) => `NOT EXISTS (SELECT 1 FROM pgboss.job j WHERE j.name = $1
    AND j.state IN ('created', 'retry', 'active') AND j.data->>'${key}' = x.id::text
    AND j.data->>'organizationId' = x.organization_id::text)`;
  const newestJob = (key: string) => `LEFT JOIN LATERAL (SELECT j.data, j.output FROM pgboss.job j WHERE j.name = $1
    AND j.data->>'${key}' = x.id::text AND j.data->>'organizationId' = x.organization_id::text
    ORDER BY j.created_on DESC LIMIT 1) newest ON true`;
  const lostColumns = `coalesce((newest.data->>'recoveries')::int, 0) AS recoveries,
    coalesce(x.worker_lease_expires_at > clock_timestamp(), false) AS "leaseHeld",
    newest.output->>'message' AS "lastError"`;
  const hidden = [...hiddenCloudTargetIds];
  const { rows: audits } = await client.query<CloudAuditJob & LostWork>(`SELECT x.organization_id AS "organizationId",
      x.id AS "auditId", ${lostColumns}
    FROM cloud_audits x ${newestJob('auditId')}
    WHERE x.status IN ('queued', 'running') AND ${noLiveJob('auditId')}
      AND NOT (x.cloud_target_id = ANY($2::uuid[]))`, [CLOUD_TARGET_AUDIT_QUEUE, hidden]);
  const { rows: teardowns } = await client.query<TeardownJob & LostWork & { environmentId: string; status: string }>(`SELECT
      x.organization_id AS "organizationId", x.id AS "teardownId", x.environment_id AS "environmentId", x.status, ${lostColumns}
    FROM environment_teardowns x JOIN environments e ON (e.organization_id, e.id) = (x.organization_id, x.environment_id)
    ${newestJob('teardownId')}
    WHERE x.status IN ('planning', 'destroying', 'auditing') AND ${noLiveJob('teardownId')}
      AND NOT (e.cloud_target_id = ANY($2::uuid[]))`, [ENVIRONMENT_TEARDOWN_QUEUE, hidden]);
  return { audits, teardowns };
}

/**
 * How many times in a row Soldeck gives a teardown or cost scan a new job after its job ran out of
 * tries. Each job is tried three times (pg-boss's first try and two retries, five minutes apart), so
 * work that fails every time is tried twelve times, about an hour, before Soldeck stops and says so.
 * The count is kept on the jobs themselves (`recoveries` in the job's data), so a restart does not
 * reset it; a job queued by the user (Retry, Prepare again) or by a step that moved on carries no
 * count, which starts it from zero again.
 */
export const LOST_WORK_RECOVERY_LIMIT = 3;
const TRIES_PER_JOB = 3;

export function teardownGaveUpReason(): string {
  return `Soldeck tried this teardown ${TRIES_PER_JOB * (LOST_WORK_RECOVERY_LIMIT + 1)} times and it failed each time, so it ` +
    'stopped trying. Part of the environment may already be deleted. Check whether the teardown finished in Google Cloud, ' +
    'or prepare it again.';
}

export function costScanGaveUpReason(): string {
  return `This cost scan failed ${TRIES_PER_JOB * (LOST_WORK_RECOVERY_LIMIT + 1)} times in a row, so Soldeck stopped trying. ` +
    'Run a new cost scan to try again.';
}

/**
 * Sends one job for each cost scan and teardown in progress that has none: at worker start, and
 * every minute (a job that ran out of tries leaves its work with no job). Checking and sending
 * happen under one lock, so two checks at the same moment never send two jobs for the same work.
 * After `LOST_WORK_RECOVERY_LIMIT` recoveries in a row it stops: a teardown waits for the user
 * ("Recovery required", with a plain reason and an Activity entry), a cost scan is marked failed.
 * Projects the signed-in account cannot reach are left alone, like every sweep.
 */
export async function queueLostAuditTeardownWork(pool: Pool, boss: PgBoss, hiddenCloudTargetIds: readonly string[] = []) {
  await transaction(pool, async client => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['audit-teardown-lost-work']);
    const lost = await workWithoutJob(client, hiddenCloudTargetIds);
    // A run that still holds the lease is alive: its new job waits for it and is not a failure in a row.
    const nextCount = (work: LostWork) => (work.leaseHeld ? work.recoveries : work.recoveries + 1);
    for (const { organizationId, auditId, ...work } of lost.audits) {
      if (!work.leaseHeld && work.recoveries >= LOST_WORK_RECOVERY_LIMIT) {
        await client.query(`UPDATE cloud_audits SET status = 'failed', error_message = $3, completed_at = clock_timestamp(),
            worker_lease_token = NULL, worker_lease_expires_at = NULL
          WHERE organization_id = $1 AND id = $2 AND status IN ('queued', 'running')`,
        [organizationId, auditId, costScanGaveUpReason()]);
        continue;
      }
      if (!await boss.send(CLOUD_TARGET_AUDIT_QUEUE, { organizationId, auditId, recoveries: nextCount(work) }, {
        retryDelay: 300, db: { executeSql: (sql, values) => client.query(sql, values) },
      })) throw new Error('Project cost scan could not be queued.');
    }
    for (const { organizationId, teardownId, environmentId, status, ...work } of lost.teardowns) {
      if (!work.leaseHeld && work.recoveries >= LOST_WORK_RECOVERY_LIMIT) {
        const reason = teardownGaveUpReason();
        const updated = await client.query(`UPDATE environment_teardowns SET status = 'recovery_required',
            error_message = $3, recovery_reason = $3, worker_lease_token = NULL, worker_lease_expires_at = NULL
          WHERE organization_id = $1 AND id = $2 AND status IN ('planning', 'destroying', 'auditing')`,
        [organizationId, teardownId, reason]);
        if (updated.rowCount) {
          const environment = await findEnvironment(client, organizationId, environmentId);
          await appendTeardownAuditLog(client, environment, 'teardown worker', 'environment_teardown_recovery_required',
            'failed', { teardownId, phase: status, errorMessage: reason, attempts: TRIES_PER_JOB * (LOST_WORK_RECOVERY_LIMIT + 1),
              ...(work.lastError ? { lastError: work.lastError } : {}) });
        }
        continue;
      }
      if (!await boss.send(ENVIRONMENT_TEARDOWN_QUEUE, { organizationId, teardownId, recoveries: nextCount(work) }, {
        retryDelay: 300, db: { executeSql: (sql, values) => client.query(sql, values) },
      })) {
        throw new Error('Environment teardown Operation could not be queued.');
      }
    }
  });
}

export function cloudAuditsAndTeardown(pool: Pool, boss: PgBoss, scope: string | ActorContext) {
  const organizationId = typeof scope === 'string' ? scope : scope.organizationId;
  const actorName = typeof scope === 'string' ? 'local operator' : scope.actor;
  /** Requests (a signed-in actor) answer `waiting_for_change`; internal callers wait as before. */
  const requestQueue = (ids: Omit<ChangeQueueScope, 'organizationId' | 'hiddenCloudTargetIds'>): ChangeQueueScope | undefined =>
    typeof scope === 'string' ? undefined : { organizationId, ...ids, hiddenCloudTargetIds: hiddenTargetsOf(scope) };
  /**
   * A row of a project the signed-in account cannot reach is answered exactly like one that does
   * not exist (docs/adr/0006): `missing` is the error the method throws for an id of nothing.
   */
  const refuseHidden = (db: Pool | PoolClient, id: string, missing: () => Error) => refuseHiddenFrom(db, scope, id, missing);
  const projectMissing = () => new CloudTargetNotFound('Project not found.');
  const environmentMissing = () => new ManagedResourceNotFound('Environment not found.');
  const auditMissing = () => new CloudAuditNotFound('Project cost scan report not found.');
  const teardownMissing = () => new TeardownNotFound('Environment teardown Operation not found.');
  return {
    async requestCloudAudit(cloudTargetId: string): Promise<CloudAuditReport> {
      await refuseHidden(pool, cloudTargetId, projectMissing);
      await ensureAuditTeardownQueues(boss);
      return transaction(pool, async client => {
        const target = await findCloudTarget(client, organizationId, cloudTargetId, 'FOR UPDATE');
        const { rows: [report] } = await client.query<CloudAuditReport>(
          `INSERT INTO cloud_audits (organization_id, cloud_target_id, status)
           VALUES ($1, $2, 'queued')
           RETURNING ${auditColumns}`,
          [organizationId, cloudTargetId],
        );
        const payload: CloudAuditJob = { organizationId, auditId: report.id };
        const jobId = await boss.send(CLOUD_TARGET_AUDIT_QUEUE, payload, {
          retryDelay: 300,
          db: { executeSql: (sql, values) => client.query(sql, values) },
        });
        if (!jobId) {
          throw new Error('Project cost scan could not be queued.');
        }
        await appendCloudAuditLog(
          client,
          organizationId,
          cloudTargetId,
          actorName,
          'cloud_audit_requested',
          'queued',
          { auditId: report.id, projectId: target.projectId },
        );
        return report;
      }, requestQueue({ cloudTargetId }));
    },

    async listCloudAudits(cloudTargetId: string): Promise<CloudAuditReport[]> {
      await refuseHidden(pool, cloudTargetId, projectMissing);
      await findCloudTarget(pool, organizationId, cloudTargetId);
      const { rows } = await pool.query<CloudAuditReport>(
        `SELECT ${auditColumns}
         FROM cloud_audits
         WHERE organization_id = $1 AND cloud_target_id = $2
         ORDER BY created_at DESC, id`,
        [organizationId, cloudTargetId],
      );
      return rows;
    },

    async getCloudAudit(auditId: string): Promise<CloudAuditReport> {
      if (!isUuid(auditId)) throw auditMissing();
      await refuseHidden(pool, auditId, auditMissing);
      const { rows: [report] } = await pool.query<CloudAuditReport>(
        `SELECT ${auditColumns}
         FROM cloud_audits
         WHERE organization_id = $1 AND id = $2`,
        [organizationId, auditId],
      );
      if (!report) throw new CloudAuditNotFound('Project cost scan report not found.');
      return report;
    },

    /**
     * Starts a teardown. When the environment has databases, `input.databaseBackup` must say what
     * happens to their data (a final backup kept for N days, or none); it is stored on every
     * database row and the worker refuses to delete a Cloud SQL instance without it.
     *
     * `within` is for a caller that already confirmed a larger deletion (an Application deletion):
     * with `client` the teardown starts inside the caller's transaction, and `recordOverrides` are
     * stored on it with the warnings accepted here (`protected_environment` lets the worker start a
     * protected Environment's teardown without a second confirmation).
     */
    async requestTeardown(environmentId: string, input?: unknown, confirmOverrides?: ReadonlySet<string>,
      within?: { client?: PoolClient; recordOverrides?: readonly string[] }): Promise<EnvironmentTeardownRun> {
      await refuseHidden(within?.client ?? pool, environmentId, environmentMissing);
      await ensureAuditTeardownQueues(boss);
      await findEnvironment(within?.client ?? pool, organizationId, environmentId);
      const start = async (client: PoolClient) => {
        const environment = await findEnvironment(client, organizationId, environmentId, 'FOR UPDATE OF e');
        if (environment.disconnected) {
          throw new TeardownInvalidStateError('Connect the project before tearing down an Environment.');
        }
        const acceptedWarnings = await assertEnvironmentAvailableForTeardown(client, organizationId, environmentId, undefined,
          confirmOverrides ?? new Set());

        const { rows: resources } = await client.query<{
          id: string;
          resourceType: ManageableResourceType;
          name: string;
          status: string;
          deletionProtected: boolean;
        }>(
          `SELECT id, resource_type AS "resourceType", name, status, applied_spec->'deletionProtection' = 'true'::jsonb AS "deletionProtected"
           FROM managed_resources
           WHERE organization_id = $1 AND environment_id = $2 AND adoption IS NULL
             AND NOT (status = 'healthy' AND applied_spec IS NULL)
           ORDER BY resource_type, name, id`,
          [organizationId, environmentId],
        );

        if (resources.some(resource => resource.resourceType === 'database' && resource.deletionProtected)) {
          throw new TeardownInvalidStateError('Apply database settings with deletion protection disabled before tearing down the Environment.');
        }
        const databases = resources.filter(resource => resource.resourceType === 'database');
        let databaseBackup: DatabaseDeletionBackup | undefined;
        // Nothing is torn down by a bare request: the flag must be explicit.
        const permanentDelete: OverridableWarning = {
          code: 'permanent_delete',
          message: `Tearing down deletes everything Soldeck created in ${environment.name} from Google Cloud`
            + `${resources.length ? ` (${resources.length} ${resources.length === 1 ? 'resource' : 'resources'})` : ''}. It cannot be undone.`,
        };
        let acceptedOverrides: string[] = acceptedWarnings;
        if (!databases.length) {
          acceptedOverrides = [...acceptedWarnings, ...requireOverrides(confirmOverrides, [permanentDelete]).map(warning => warning.code)];
        }
        if (databases.length) {
          try {
            databaseBackup = parseDatabaseDeletionBackup((input as { databaseBackup?: unknown } | null | undefined)?.databaseBackup);
          } catch (error) {
            if (!(error instanceof DatabaseDeleteRequestError)) throw error;
            throw new TeardownInvalidStateError(error.code === 'backup_choice_required'
              ? `Tearing down deletes ${databases.map(database => database.name).join(', ')}. ` +
                'Choose what happens to their data: keep a final backup (and for how many days), or delete without a final backup.'
              : error.message);
          }
          // Deleting without a final backup is the user's choice, asked once more as a warning.
          acceptedOverrides = [...acceptedWarnings, ...requireOverrides(confirmOverrides, [permanentDelete, databaseBackup.mode === 'none' && {
            code: 'skip_safety_step',
            message: `Tearing down deletes ${databases.map(database => database.name).join(', ')} without a final backup. `
              + 'Their data and all of their backups are gone for good.',
          }]).map(warning => warning.code)];
          const choice: DatabaseDeletionChoice = { backup: databaseBackup, confirmedBy: actorName, confirmedAt: new Date().toISOString() };
          await client.query(`UPDATE managed_resources SET deletion_choice = $3
            WHERE organization_id = $1 AND environment_id = $2 AND resource_type = 'database' AND id = ANY($4::uuid[])`,
          [organizationId, environmentId, choice, databases.map(database => database.id)]);
        }

        const { rows: [teardown] } = await client.query<EnvironmentTeardownRun>(
          `INSERT INTO environment_teardowns (organization_id, environment_id, status, confirmed_overrides)
           VALUES ($1, $2, 'planning', $3::text[])
           RETURNING ${teardownColumns}`,
          [organizationId, environmentId, [...new Set([...acceptedWarnings, ...(within?.recordOverrides ?? [])])]],
        );
        await enqueueTeardown(client, boss, { organizationId, teardownId: teardown.id });

        await appendTeardownAuditLog(
          client,
          environment,
          actorName,
          'environment_teardown_requested',
          'queued',
          {
            teardownId: teardown.id,
            protectionTier: environment.protectionTier,
            managedResourceCount: resources.length,
            ...(databaseBackup ? { databaseBackup, databases: databases.map(database => database.name) } : {}),
            ...(acceptedOverrides.length ? { acceptedOverrides } : {}),
          },
        );

        return teardown;
      };
      return within?.client ? start(within.client) : transaction(pool, start, requestQueue({ environmentId }));
    },

    async confirmTeardown(teardownId: string, confirmationText: unknown, expectedPlanDigest?: unknown,
      confirmOverrides: ReadonlySet<string> = new Set()): Promise<EnvironmentTeardownRun> {
      if (!isUuid(teardownId)) throw teardownMissing();
      await refuseHidden(pool, teardownId, teardownMissing);
      await ensureAuditTeardownQueues(boss);
      const queue = requestQueue({});
      return transaction(pool, async client => {
        const { rows: [pending] } = await client.query<TeardownRow>(
          `SELECT ${teardownColumns}, confirmation_token AS "confirmationToken"
           FROM environment_teardowns
           WHERE organization_id = $1 AND id = $2
           FOR UPDATE`,
          [organizationId, teardownId],
        );
        if (!pending) {
          throw new TeardownNotFound('Environment teardown Operation not found.');
        }
        if (pending.status !== 'awaiting_confirmation' || !pending.confirmationToken) {
          throw new InvalidConfirmationError('This Environment teardown is no longer awaiting confirmation.');
        }
        if (queue) queue.environmentId = pending.environmentId;

        const environment = await findEnvironment(client, organizationId, pending.environmentId, 'FOR UPDATE OF e');
        const accepted = await assertEnvironmentAvailableForTeardown(client, organizationId, environment.id, pending.id, confirmOverrides);
        if (environment.disconnected) {
          throw new TeardownInvalidStateError('Connect the project before confirming Environment teardown.');
        }
        await recordTeardownOverrides(client, organizationId, pending.id, accepted);

        if (confirmationText !== environment.name) {
          throw new InvalidConfirmationError('Enter the exact Environment name to confirm teardown.');
        }

        if (!pending.planRef || !pending.planDigest || expectedPlanDigest !== pending.planDigest) {
          throw new TeardownInvalidPlanConfirmationError('Confirm the current saved Environment teardown plan digest.');
        }

        const { rows: [confirmed] } = await client.query<EnvironmentTeardownRun>(
          `UPDATE environment_teardowns
           SET status = 'destroying', confirmed_plan_digest = plan_digest,
               confirmed_at = clock_timestamp(), confirmation_token = NULL
           WHERE organization_id = $1 AND id = $2 AND status = 'awaiting_confirmation' AND confirmation_token IS NOT NULL
           RETURNING ${teardownColumns}`,
          [organizationId, teardownId],
        );
        if (!confirmed) {
          throw new InvalidConfirmationError('This Environment teardown is no longer awaiting confirmation.');
        }

        await enqueueTeardown(client, boss, { organizationId, teardownId: confirmed.id });

        await appendTeardownAuditLog(
          client,
          environment,
          actorName,
          'environment_teardown_confirmed',
          'queued',
          {
            teardownId: confirmed.id,
            destroyPreview: confirmed.destroyPreview,
            planDigest: confirmed.confirmedPlanDigest,
          },
        );

        return confirmed;
      }, queue);
    },

    /**
     * Ends a teardown that waits for approval without destroying anything: the environment and its
     * resources stay as they are and are free for other changes. `expectedPlanDigest` is the digest of
     * the destroy preview the page showed, as for confirming.
     */
    async discardTeardown(teardownId: string, expectedPlanDigest?: unknown): Promise<EnvironmentTeardownRun> {
      if (!isUuid(teardownId)) throw teardownMissing();
      await refuseHidden(pool, teardownId, teardownMissing);
      const queue = requestQueue({});
      return transaction(pool, async client => {
        const { rows: [pending] } = await client.query<TeardownRow>(
          `SELECT ${teardownColumns}, confirmation_token AS "confirmationToken"
           FROM environment_teardowns WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
          [organizationId, teardownId],
        );
        if (!pending) throw new TeardownNotFound('Environment teardown Operation not found.');
        if (pending.status !== 'awaiting_confirmation' || !pending.confirmationToken) {
          throw new StalePreviewError(pending.status === 'discarded'
            ? 'This teardown was discarded. Nothing was destroyed.'
            : 'This teardown is no longer waiting for approval. Refresh the page to see where it is.');
        }
        if (!pending.planDigest || expectedPlanDigest !== pending.planDigest) {
          throw new TeardownInvalidPlanConfirmationError(
            'The destroy preview changed since this page showed it. Refresh the page and review the new preview.');
        }
        if (queue) queue.environmentId = pending.environmentId;
        const environment = await findEnvironment(client, organizationId, pending.environmentId, 'FOR UPDATE OF e');
        const overrides = await teardownConfirmedOverrides(client, organizationId, pending.id);
        if (overrides.includes(APPLICATION_DELETION_APPROVAL)) {
          throw new TeardownInvalidStateError('Deleting the application started this teardown. Cancel what remains of the application deletion instead.');
        }
        const { rows: [discarded] } = await client.query<EnvironmentTeardownRun>(
          `UPDATE environment_teardowns
           SET status = 'discarded', confirmation_token = NULL, completed_at = clock_timestamp(),
               worker_lease_token = NULL, worker_lease_expires_at = NULL
           WHERE organization_id = $1 AND id = $2 RETURNING ${teardownColumns}`,
          [organizationId, teardownId],
        );
        // The backup choice for the environment's databases was made for this teardown only.
        await client.query(`UPDATE managed_resources SET deletion_choice = NULL
          WHERE organization_id = $1 AND environment_id = $2 AND resource_type = 'database'`, [organizationId, environment.id]);
        await appendTeardownAuditLog(client, environment, actorName, 'environment_teardown_discarded', 'discarded', {
          teardownId, planDigest: pending.planDigest, destroyPreview: pending.destroyPreview,
        });
        return discarded;
      }, queue);
    },

    async reconcileEnvironmentTeardown(teardownId: string, input: TeardownRecoveryRequest): Promise<EnvironmentTeardownRun> {
      if (!isUuid(teardownId)) throw new TeardownNotFound('Environment teardown Operation not found.');
      if (input?.action !== 'replan' && input?.action !== 'reverify_and_resume') {
        throw new TeardownInvalidStateError('Select a valid teardown recovery action.');
      }
      await refuseHidden(pool, teardownId, teardownMissing);
      await ensureAuditTeardownQueues(boss);
      const queue = requestQueue({});
      return transaction(pool, async client => {
        const { rows: [pending] } = await client.query<EnvironmentTeardownRun & { workerActive: boolean }>(
          `SELECT ${teardownColumns}, coalesce(worker_lease_expires_at > clock_timestamp(), false) AS "workerActive"
           FROM environment_teardowns WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
          [organizationId, teardownId],
        );
        if (!pending) throw new TeardownNotFound('Environment teardown Operation not found.');
        if (pending.status !== 'recovery_required' || pending.workerActive) {
          throw new EnvironmentLockedError('This Environment teardown is unavailable for recovery.');
        }
        const { workerActive: _workerActive, ...teardown } = pending;
        if (queue) queue.environmentId = teardown.environmentId;
        const environment = await findEnvironment(client, organizationId, teardown.environmentId, 'FOR UPDATE OF e');
        if (environment.disconnected) {
          throw new TeardownInvalidStateError('Connect the project before recovering Environment teardown.');
        }
        if (environment.protectionTier === 'protected' && input.confirmationText !== environment.name) {
          throw new InvalidConfirmationError('Enter the exact Environment name to recover teardown.');
        }
        const accepted = await assertEnvironmentAvailableForTeardown(client, organizationId, environment.id, teardownId,
          input.confirmOverrides ?? new Set());
        await recordTeardownOverrides(client, organizationId, teardownId, accepted);
        let result = teardown;
        if (input.action === 'replan') {
          const { rows } = await client.query<EnvironmentTeardownRun>(
            `UPDATE environment_teardowns SET status = 'planning', plan_ref = NULL, plan_digest = NULL,
               confirmed_plan_digest = NULL, confirmed_at = NULL, confirmation_token = NULL,
               recovery_reason = NULL, error_message = NULL, destroy_preview = NULL,
               worker_lease_token = NULL, worker_lease_expires_at = NULL
             WHERE organization_id = $1 AND id = $2 RETURNING ${teardownColumns}`,
            [organizationId, teardownId],
          );
          result = rows[0];
          await enqueueTeardown(client, boss, { organizationId, teardownId });
        } else {
          if (!teardown.planRef || !teardown.planDigest || teardown.confirmedPlanDigest !== teardown.planDigest) {
            throw new TeardownInvalidStateError('This teardown has no confirmed saved plan. Create a fresh plan.');
          }
          await enqueueTeardown(client, boss, { organizationId, teardownId, reconcilePlanRef: teardown.planRef });
        }
        await appendTeardownAuditLog(client, environment, actorName, 'environment_teardown_recovery_requested',
          'queued', { teardownId, action: input.action, planDigest: teardown.planDigest });
        return result;
      }, queue);
    },

    async listTeardowns(environmentId: string): Promise<EnvironmentTeardownRun[]> {
      await refuseHidden(pool, environmentId, environmentMissing);
      await findEnvironment(pool, organizationId, environmentId);
      const { rows } = await pool.query<EnvironmentTeardownRun>(
        `SELECT ${teardownColumns}
         FROM environment_teardowns
         WHERE organization_id = $1 AND environment_id = $2
         ORDER BY created_at DESC, id`,
        [organizationId, environmentId],
      );
      return rows;
    },

    async getTeardown(teardownId: string): Promise<EnvironmentTeardownRun> {
      if (!isUuid(teardownId)) throw teardownMissing();
      await refuseHidden(pool, teardownId, teardownMissing);
      const { rows: [teardown] } = await pool.query<EnvironmentTeardownRun>(
        `SELECT ${teardownColumns}
         FROM environment_teardowns
         WHERE organization_id = $1 AND id = $2`,
        [organizationId, teardownId],
      );
      if (!teardown) throw new TeardownNotFound('Environment teardown Operation not found.');
      return teardown;
    },
  };
}

function errorMessageOf(error: unknown, fallback: string): string {
  // The install-conflict guard trigger's raw error reads "install_conflict": record the refusal sentence instead.
  const refusal = installConflictFromDatabaseError(error);
  if (refusal) return refusal.message;
  return error instanceof Error && error.message ? error.message : fallback;
}

async function enqueueTeardown(client: PoolClient, boss: PgBoss, payload: TeardownJob) {
  const jobId = await boss.send(ENVIRONMENT_TEARDOWN_QUEUE, payload, {
    retryDelay: 300,
    db: { executeSql: (sql, values) => client.query(sql, values) },
  });
  if (!jobId) throw new Error('Environment teardown Operation could not be queued.');
}

const teardownJobEligible = (parameter: string) => `(
  (${parameter}::uuid IS NULL AND status IN ('planning', 'destroying', 'auditing'))
  OR (${parameter}::uuid IS NOT NULL AND plan_ref = ${parameter} AND status IN ('recovery_required', 'auditing'))
)`;

// A queue retry can arrive before the previous worker's lease expires.
async function retryAfterLease(
  client: PoolClient, boss: PgBoss, queue: typeof CLOUD_TARGET_AUDIT_QUEUE | typeof ENVIRONMENT_TEARDOWN_QUEUE,
  data: CloudAuditJob | TeardownJob,
) {
  const audit = 'auditId' in data;
  const { rows: [lease] } = await client.query<{ expiresAt: Date | null }>(
    `SELECT worker_lease_expires_at AS "expiresAt" FROM ${audit ? 'cloud_audits' : 'environment_teardowns'}
     WHERE organization_id = $1 AND id = $2 AND ${audit ? "status = 'running'" : teardownJobEligible('$3')}`,
    audit ? [data.organizationId, data.auditId] : [data.organizationId, data.teardownId, data.reconcilePlanRef ?? null],
  );
  if (!lease) return;
  const startAfter = new Date(Math.max(Date.now(), lease.expiresAt?.getTime() ?? 0) + 1_000);
  const retry = await boss.send(queue, data, {
    startAfter,
    retryDelay: 300,
    db: { executeSql: (sql, values) => client.query(sql, values) },
  });
  if (!retry) throw new Error('Worker lease retry could not be queued.');
}

export async function runAuditTeardownWorker(
  pool: Pool,
  boss: PgBoss,
  auditPort: CloudAuditPort,
  destroyPort: EnvironmentDestroyPort,
  options: AuditTeardownWorkerOptions = {},
) {
  await ensureAuditTeardownQueues(boss);
  const { stopping } = options;
  const timeLimitMs = options.teardownTimeLimitMs ?? TEARDOWN_TIME_LIMIT_MS;

  const auditWorkerId = await boss.work<CloudAuditJob>(
    CLOUD_TARGET_AUDIT_QUEUE,
    { pollingIntervalSeconds: 1 },
    async ([job]) => {
      const { organizationId, auditId } = job.data;
      const token = randomUUID();

      const claimStartedAt = performance.now();
      const claimed = await transaction(pool, async client => {
        const { rows: [report] } = await client.query<CloudAuditReport>(
          `UPDATE cloud_audits
           SET status = 'running', worker_lease_token = $3,
               worker_lease_expires_at = clock_timestamp() + interval '5 minutes'
           WHERE organization_id = $1 AND id = $2 AND (status = 'queued' OR
             (status = 'running' AND (worker_lease_expires_at IS NULL OR worker_lease_expires_at <= clock_timestamp())))
           RETURNING ${auditColumns}`,
          [organizationId, auditId, token],
        );
        if (!report) {
          await retryAfterLease(client, boss, CLOUD_TARGET_AUDIT_QUEUE, { organizationId, auditId });
          return null;
        }

        const { rows: [target] } = await client.query<{
          id: string;
          projectId: string;
          defaultRegion: string;
          disconnected: boolean;
        }>(
          `SELECT id, project_id AS "projectId", default_region AS "defaultRegion",
                  disconnected_at IS NOT NULL AS disconnected
           FROM cloud_targets
           WHERE organization_id = $1 AND id = $2`,
          [organizationId, report.cloudTargetId],
        );
        if (!target) return null;

        const { rows: managedRows } = await client.query<CloudAuditManagedResourceInput>(
          `SELECT
             mr.id,
             mr.environment_id AS "environmentId",
             mr.resource_type AS "resourceType",
             mr.name,
             mr.status
           FROM managed_resources mr
           JOIN environments e
             ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
           WHERE mr.organization_id = $1 AND e.cloud_target_id = $2
             AND NOT (mr.applied_spec IS NULL AND mr.status IN ('healthy', 'failed'))
           ORDER BY mr.resource_type, mr.name, mr.id`,
          [organizationId, target.id],
        );

        const { rows: externalRows } = await client.query<CloudAuditExternalResourceInput>(
          `SELECT
             id,
             resource_type AS "resourceType",
             native_name AS "nativeName",
             region,
             status
           FROM external_resources
           WHERE organization_id = $1 AND cloud_target_id = $2
           ORDER BY resource_type, native_name, id`,
          [organizationId, target.id],
        );

        return { report, target, managedRows, externalRows };
      });

      if (!claimed) return;
      const { report, target, managedRows, externalRows } = claimed;

      if (target.disconnected) {
        const errorMessage = 'The project is disconnected.';
        await transaction(pool, async client => {
          const updated = await client.query(
            `UPDATE cloud_audits
             SET status = 'failed', error_message = $3, completed_at = clock_timestamp(),
                 worker_lease_token = NULL, worker_lease_expires_at = NULL
             WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $4
               AND worker_lease_expires_at > clock_timestamp()`,
            [organizationId, report.id, errorMessage, token],
          );
          if (!updated.rowCount) throw new Error('Cloud audit worker lease lost.');
          await appendCloudAuditLog(
            client,
            organizationId,
            target.id,
            'audit worker',
            'cloud_audit_completed',
            'failed',
            { auditId: report.id, projectId: target.projectId, errorMessage },
          );
        });
        return;
      }

      const controller = new AbortController();
      const { signal } = controller;
      const leaseLost = () => controller.abort(new Error('Cloud audit worker lease lost.'));
      let leaseDeadline = setTimeout(leaseLost, Math.max(0, 295_000 - (performance.now() - claimStartedAt)));
      let renewing = false;
      const heartbeat = setInterval(() => void (async () => {
        if (renewing || signal.aborted) return;
        renewing = true;
        const startedAt = performance.now();
        try {
          const renewed = await pool.query(
            `UPDATE cloud_audits SET worker_lease_expires_at = clock_timestamp() + interval '5 minutes'
             WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $3
               AND worker_lease_expires_at > clock_timestamp() AND status = 'running'`,
            [organizationId, report.id, token],
          );
          if (!renewed.rowCount) {
            leaseLost();
          } else if (!signal.aborted) {
            clearTimeout(leaseDeadline);
            leaseDeadline = setTimeout(leaseLost, Math.max(0, 295_000 - (performance.now() - startedAt)));
          }
        } catch (error) {
          controller.abort(error);
        } finally {
          renewing = false;
        }
      })(), 30_000);

      let items: CloudAuditItem[];
      try {
        signal.throwIfAborted();
        try {
          items = await auditPort.auditCloudTarget({
            organizationId,
            cloudTargetId: target.id,
            projectId: target.projectId,
            defaultRegion: target.defaultRegion,
            managedResources: managedRows,
            externalResources: externalRows,
            signal,
          });
          signal.throwIfAborted();
          items = await relabelForeignInstallItems(pool, items, managedRows);
        } catch (error) {
          if (signal.aborted) throw signal.reason ?? error;
          const errorMessage = errorMessageOf(error, 'Project cost scan failed.');
          await transaction(pool, async client => {
            const updated = await client.query(
              `UPDATE cloud_audits
               SET status = 'failed', error_message = $3, completed_at = clock_timestamp(),
                   worker_lease_token = NULL, worker_lease_expires_at = NULL
               WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $4
                 AND worker_lease_expires_at > clock_timestamp()`,
              [organizationId, report.id, errorMessage, token],
            );
            if (!updated.rowCount) throw new Error('Cloud audit worker lease lost.');
            await appendCloudAuditLog(
              client,
              organizationId,
              target.id,
              'audit worker',
              'cloud_audit_completed',
              'failed',
              { auditId: report.id, projectId: target.projectId, errorMessage },
            );
          });
          return;
        }

        const billableCount = items.filter(item => item.billable).length;
        const orphanCount = items.filter(item => item.driftOrOrphan).length;

        await transaction(pool, async client => {
          const updated = await client.query(
            `UPDATE cloud_audits
             SET status = 'succeeded',
                 items = $3::jsonb,
                 billable_count = $4,
                 orphan_count = $5,
                 error_message = NULL,
                 completed_at = clock_timestamp(),
                 worker_lease_token = NULL, worker_lease_expires_at = NULL
             WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $6
               AND worker_lease_expires_at > clock_timestamp()`,
            [organizationId, report.id, JSON.stringify(items), billableCount, orphanCount, token],
          );
          if (!updated.rowCount) throw new Error('Cloud audit worker lease lost.');
          await appendCloudAuditLog(
            client,
            organizationId,
            target.id,
            'audit worker',
            'cloud_audit_completed',
            'succeeded',
            {
              auditId: report.id,
              projectId: target.projectId,
              itemCount: items.length,
              billableCount,
              orphanCount,
            },
          );
        });
      } finally {
        clearTimeout(leaseDeadline);
        clearInterval(heartbeat);
      }
    },
  );

  const teardownWorkerId = await boss.work<TeardownJob>(
    ENVIRONMENT_TEARDOWN_QUEUE,
    { pollingIntervalSeconds: 1 },
    async ([job]) => {
      const { organizationId, teardownId, reconcilePlanRef } = job.data;
      // What a job this run sends on carries: never the recovery count (a run that got this far moved on).
      const ownJob: TeardownJob = { organizationId, teardownId, ...(reconcilePlanRef ? { reconcilePlanRef } : {}) };
      // A job picked up while the worker stops is left for the next start (pg-boss tries it again).
      if (stopping?.aborted) throw new Error('Soldeck is stopping. The teardown carries on when it starts again.');
      const token = randomUUID();

      const claimStartedAt = performance.now();
      const loaded = await transaction(pool, async client => {
        const { rows: [teardown] } = await client.query<TeardownRow & {
          auditResources: PersistedAuditResourceEntry[] | null;
        }>(
          `UPDATE environment_teardowns
           SET worker_lease_token = $3, worker_lease_expires_at = clock_timestamp() + interval '5 minutes'
           WHERE organization_id = $1 AND id = $2 AND ${teardownJobEligible('$4')}
             AND (worker_lease_expires_at IS NULL OR worker_lease_expires_at <= clock_timestamp())
           RETURNING ${teardownColumns}, audit_resources AS "auditResources"`,
          [organizationId, teardownId, token, reconcilePlanRef ?? null],
        );
        if (!teardown) {
          await retryAfterLease(client, boss, ENVIRONMENT_TEARDOWN_QUEUE, ownJob);
          return null;
        }

        const environment = await findEnvironment(client, organizationId, teardown.environmentId, 'FOR SHARE OF e, ct');

        let blocked: string | undefined;
        // Worker-side gate, in every phase (auditing deletes state objects): an environment from a
        // copy of another install's database is never torn down here, unless the user accepted the
        // warning for this teardown.
        const confirmedOverrides = await teardownConfirmedOverrides(client, organizationId, teardown.id);
        const conflict = await unconfirmedInstallConflict(client, organizationId, environment.id, confirmedOverrides);
        if (conflict) {
          blocked = conflict.reason;
        } else if (environment.disconnected) {
          blocked = 'The project is disconnected.';
        } else if (teardown.status !== 'auditing') {
          try {
            await assertEnvironmentAvailableForTeardown(client, organizationId, environment.id, teardown.id);
          } catch (error) {
            blocked = errorMessageOf(error, 'Environment is locked by another operation.');
          }
        }
        if (blocked) {
          await client.query(
            `UPDATE environment_teardowns
             SET status = 'recovery_required', error_message = $3, recovery_reason = $3,
                 worker_lease_token = NULL, worker_lease_expires_at = NULL
             WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $4`,
            [organizationId, teardownId, blocked, token],
          );
          await appendTeardownAuditLog(client, environment, 'teardown worker', 'environment_teardown_recovery_required',
            'failed', { teardownId, errorMessage: blocked });
          return null;
        }

        const { rows: managedRows } = teardown.status === 'auditing' && teardown.auditResources
          ? { rows: [] }
          : await client.query<EnvironmentDestroyResourceInput & { deletionChoice?: unknown }>(
            `SELECT id, resource_type AS "resourceType", name, CASE WHEN resource_type = 'database'
             THEN coalesce(applied_spec, spec - 'deletionProtection') ELSE spec END AS spec,
             deletion_choice AS "deletionChoice"
           FROM managed_resources
           WHERE organization_id = $1 AND environment_id = $2 AND adoption IS NULL
             AND NOT (status = 'healthy' AND applied_spec IS NULL)
             ORDER BY resource_type, name, id`,
            [organizationId, environment.id],
          );

        const install = await getInstallIdentity(client);
        const instance = await installInstanceScope(client);
        return { teardown, environment, managedRows, install, instance, confirmedOverrides };
      });

      if (!loaded) return;
      const { teardown: loadedTeardown, environment, managedRows, install, instance, confirmedOverrides } = loaded;

      const persisted = splitPersistedAuditResources(loadedTeardown.auditResources);
      const auditResources = [...new Map([
        ...persisted.destroyedResources,
        ...managedRows.map(({ id, resourceType, name }) => ({ id, resourceType, name })),
      ].map(resource => [resource.id, resource])).values()];
      let imageArtifacts = persisted.imageArtifacts;
      let sourceArchiveArtifacts = persisted.sourceArchiveArtifacts;
      // The teardown stops when its own lease is lost, at its own time limit, or when the worker stops.
      // Not on pg-boss's job signal: pg-boss aborts it when the job's heartbeat looked stale, which a
      // computer that slept for a few minutes causes while this run is alive and still holds its lease.
      const controller = new AbortController();
      const timeLimit = new AbortController();
      const timeLimitTimer = setTimeout(() => timeLimit.abort(new Error(teardownTimeLimitReason(timeLimitMs))), timeLimitMs);
      const signal = AbortSignal.any([controller.signal, timeLimit.signal, ...(stopping ? [stopping] : [])]);
      const leaseLost = () => controller.abort(new Error('Teardown worker lease lost.'));
      let leaseDeadline = setTimeout(leaseLost, Math.max(0, 295_000 - (performance.now() - claimStartedAt)));
      let renewing = false;
      const heartbeat = setInterval(() => void (async () => {
        if (renewing || signal.aborted) return;
        renewing = true;
        const startedAt = performance.now();
        try {
          const renewed = await pool.query(
            `UPDATE environment_teardowns SET worker_lease_expires_at = clock_timestamp() + interval '5 minutes'
             WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $3
               AND worker_lease_expires_at > clock_timestamp() AND status IN ('planning', 'destroying', 'auditing', 'recovery_required')`,
            [organizationId, teardownId, token],
          );
          if (!renewed.rowCount) {
            leaseLost();
          } else if (!signal.aborted) {
            clearTimeout(leaseDeadline);
            leaseDeadline = setTimeout(leaseLost, Math.max(0, 295_000 - (performance.now() - startedAt)));
          }
        } catch (error) {
          controller.abort(error);
        } finally {
          renewing = false;
        }
      })(), 30_000);
      // A protected Environment, or one that reviews its changes, waits for its own confirmation, unless
      // the user already confirmed it as part of deleting the whole Application: the typed application
      // name after the list of what is deleted (APPLICATION_DELETION_APPROVAL), plus `protected_environment` when Protected.
      const byApplicationDeletion = confirmedOverrides.includes(APPLICATION_DELETION_APPROVAL);
      const autoConfirm = !changesWaitForReview(environment) || confirmedOverrides.includes('protected_environment') ||
        (byApplicationDeletion && environment.protectionTier !== 'protected');
      try {
        signal.throwIfAborted();
        const context = {
          teardownId, organizationId, environmentId: environment.id, environmentName: environment.name,
          protectionTier: environment.protectionTier,
          cloudTargetId: environment.cloudTargetId, projectId: environment.projectId, region: environment.region,
          managedResources: managedRows.map(({ deletionChoice: _choice, ...row }) => row), signal,
          databaseDeletions: managedRows.flatMap(row => {
            const choice = row.resourceType === 'database' ? parseStoredDeletionChoice(row.deletionChoice) : null;
            return choice ? [{ instanceName: row.name, backup: choice.backup }] : [];
          }),
          installId: install.installId, ownPreviousInstallIds: install.ownPreviousInstallIds, instance, confirmedOverrides,
          // A destroy preview that waits for approval changes nothing in Google Cloud.
          mayCreateRecordsBucket: autoConfirm,
        };
        let status = loadedTeardown.status;
        let { planRef, planDigest, confirmedPlanDigest } = loadedTeardown;
        let destroyOutput = '';
        try {
          if (status === 'planning') {
            const plan = await destroyPort.planEnvironmentDestroy(context);
            signal.throwIfAborted();
            // Made again because the one shown before no longer described Google Cloud: say why at the top.
            if (loadedTeardown.errorMessage) plan.preview = `${PREVIEWED_AGAIN_NOTE} ${loadedTeardown.errorMessage}\n${plan.preview}`;
            await transaction(pool, async client => {
              const updated = await client.query(
                `UPDATE environment_teardowns SET status = CASE WHEN $7 THEN 'destroying' ELSE 'awaiting_confirmation' END,
                   plan_ref = $4, plan_digest = $5, destroy_preview = $6,
                   confirmed_plan_digest = CASE WHEN $7 THEN $5 ELSE NULL END,
                   confirmed_at = CASE WHEN $7 THEN clock_timestamp() ELSE NULL END,
                   confirmation_token = CASE WHEN $7 THEN NULL ELSE gen_random_uuid() END,
                   worker_lease_token = CASE WHEN $7 THEN worker_lease_token ELSE NULL END,
                   worker_lease_expires_at = CASE WHEN $7 THEN worker_lease_expires_at ELSE NULL END,
                   error_message = NULL
                 WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $3
                   AND worker_lease_expires_at > clock_timestamp()`,
                [organizationId, teardownId, token, plan.planRef, plan.planDigest, plan.preview, autoConfirm],
              );
              if (!updated.rowCount) throw new Error('Teardown worker lease lost.');
              await appendTeardownAuditLog(client, environment, 'teardown worker', 'environment_teardown_planned',
                autoConfirm ? 'queued' : 'awaiting_confirmation', { teardownId, planDigest: plan.planDigest });
            });
            if (!autoConfirm) return;
            status = 'destroying';
            planRef = plan.planRef;
            planDigest = confirmedPlanDigest = plan.planDigest;
          }
          if (status === 'destroying' || status === 'recovery_required') {
            if (!planRef || !planDigest || confirmedPlanDigest !== planDigest) {
              throw new Error('Teardown confirmation does not match the saved plan.');
            }
            const plan = { planRef, planDigest };
            if (status === 'destroying') {
              await destroyPort.verifyEnvironmentDestroyPlan(context, plan);
              signal.throwIfAborted();
              destroyOutput = (await destroyPort.destroyEnvironment(context, plan)).output;
            } else {
              const result = await destroyPort.reconcileEnvironmentDestroy?.(context, plan);
              if (result?.outcome !== 'applied') {
                throw new Error(result?.reason ?? 'This adapter cannot verify destruction. Create a fresh plan.');
              }
            }
          }
        } catch (error) {
          // Stopped (lease lost, time limit, worker stopping): decided once, below.
          if (signal.aborted) throw signal.reason ?? error;
          if (error instanceof PreviewOutdatedError && status === 'destroying') {
            // Nothing was destroyed: make the destroy preview again and wait for approval again.
            await transaction(pool, async client => {
              const updated = await client.query(
                `UPDATE environment_teardowns SET status = 'planning', plan_ref = NULL, plan_digest = NULL,
                   confirmed_plan_digest = NULL, confirmed_at = NULL, confirmation_token = NULL, destroy_preview = NULL,
                   error_message = $3, worker_lease_token = NULL, worker_lease_expires_at = NULL
                 WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $4
                   AND worker_lease_expires_at > clock_timestamp()`,
                [organizationId, teardownId, error.message, token],
              );
              if (!updated.rowCount) throw new Error('Teardown worker lease lost.');
              await enqueueTeardown(client, boss, { organizationId, teardownId });
              await appendTeardownAuditLog(client, environment, 'teardown worker', 'environment_teardown_preview_outdated',
                'planning', { teardownId, planDigest, reason: error.message });
            });
            return;
          }
          const reason = errorMessageOf(error, 'Environment teardown could not continue.');
          await transaction(pool, async client => {
            if (isInstallConflictError(error) && error.conflict.kind === 'state_marker') {
              await recordInstallConflict(client, {
                organizationId, environmentId: environment.id, kind: 'state_marker',
                otherInstallId: error.conflict.otherInstallId, evidence: { source: 'teardown_worker', teardownId },
                seenRunningAt: error.conflict.seenRunningAt ?? null,
              });
            }
            const updated = await client.query(
              `UPDATE environment_teardowns SET status = 'recovery_required', error_message = $3, recovery_reason = $3,
                 worker_lease_token = NULL, worker_lease_expires_at = NULL
               WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $4
                 AND worker_lease_expires_at > clock_timestamp()`,
              [organizationId, teardownId, reason, token],
            );
            if (!updated.rowCount) throw new Error('Teardown worker lease lost.');
            await appendTeardownAuditLog(client, environment, 'teardown worker', 'environment_teardown_recovery_required',
              'failed', { teardownId, phase: status, errorMessage: reason });
          });
          return;
        }

        if (status === 'destroying' || status === 'recovery_required') {
          await transaction(pool, async client => {
            signal.throwIfAborted();
            // Snapshot exact deployment artifacts before DELETE FROM managed_resources cascades deployments.
            const collected = await collectEnvironmentDeploymentArtifacts(client, organizationId, environment);
            imageArtifacts = mergeImageArtifacts(imageArtifacts, collected.imageArtifacts);
            sourceArchiveArtifacts = mergeSourceArchiveArtifacts(sourceArchiveArtifacts, collected.sourceArchiveArtifacts);
            const persistedAuditResources: PersistedAuditResourceEntry[] = [
              ...auditResources,
              ...imageArtifacts.map(item => ({ kind: 'teardown_image_artifact' as const, ...item })),
              ...sourceArchiveArtifacts.map(item => ({ kind: 'teardown_source_archive_artifact' as const, ...item })),
            ];
            const updated = await client.query(
              `UPDATE environment_teardowns
               SET status = 'auditing', audit_resources = $3::jsonb, recovery_reason = NULL, error_message = NULL
               WHERE organization_id = $1 AND id = $2 AND status IN ('destroying', 'recovery_required')
                 AND worker_lease_token = $4 AND worker_lease_expires_at > clock_timestamp()`,
              [organizationId, teardownId, JSON.stringify(persistedAuditResources), token],
            );
            if (!updated.rowCount) throw new Error('Teardown worker lease lost.');
            await client.query(
              `DELETE FROM structural_changes
               WHERE organization_id = $1 AND environment_id = $2
                 AND status NOT IN ${activeStructuralStatuses}`,
              [organizationId, environment.id],
            );
            await client.query(
              `DELETE FROM managed_resources
               WHERE organization_id = $1 AND environment_id = $2 AND adoption IS NULL`,
              [organizationId, environment.id],
            );
          });
        }

        // Phase 2: auditing — clean up Environment deployment and tfstate artifacts, then run the post-teardown cost scan.
        let postAuditItems: CloudAuditItem[];
        try {
          const referencedImageDigests = imageArtifacts.length > 0
            ? await findOtherEnvironmentImageDigests(
                pool,
                organizationId,
                environment.id,
                imageArtifacts.map(item => item.projectId),
              )
            : [];
          const { rowCount: remainingManagedCount } = await pool.query(
            `SELECT 1 FROM managed_resources
             WHERE organization_id = $1 AND environment_id = $2
               AND (adoption IS NULL OR released_at IS NULL)
             LIMIT 1`,
            [organizationId, environment.id],
          );
          const stateObjects = remainingManagedCount === 0
            ? buildTeardownStateObjectsTarget({
                organizationId,
                environmentId: environment.id,
                projectId: environment.projectId,
              })
            : undefined;
          signal.throwIfAborted();
          const cleanupResult = await auditPort.cleanupEnvironmentArtifacts({
            organizationId,
            environmentId: environment.id,
            environmentName: environment.name,
            cloudTargetId: environment.cloudTargetId,
            projectId: environment.projectId,
            region: environment.region,
            images: imageArtifacts,
            sourceArchives: sourceArchiveArtifacts,
            referencedImageDigests,
            ...(stateObjects ? { stateObjects } : {}),
            signal,
          });
          signal.throwIfAborted();
          const scannedAuditItems = await auditPort.auditEnvironmentPostTeardown({
            organizationId,
            environmentId: environment.id,
            environmentName: environment.name,
            cloudTargetId: environment.cloudTargetId,
            projectId: environment.projectId,
            region: environment.region,
            destroyedResources: auditResources,
            signal,
          });
          signal.throwIfAborted();
          postAuditItems = [...scannedAuditItems, ...cleanupResult.leftoverItems];
        } catch (error) {
          if (signal.aborted) throw signal.reason ?? error;
          const errorMessage = errorMessageOf(error, 'Post-teardown audit failed.');
          await transaction(pool, async client => {
            signal.throwIfAborted();
            const updated = await client.query(
              `UPDATE environment_teardowns
               SET status = 'failed', error_message = $3, completed_at = clock_timestamp(),
                   worker_lease_token = NULL, worker_lease_expires_at = NULL
               WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $4
                 AND worker_lease_expires_at > clock_timestamp()`,
              [organizationId, teardownId, errorMessage, token],
            );
            if (!updated.rowCount) throw new Error('Teardown worker lease lost.');
            await appendTeardownAuditLog(
              client,
              environment,
              'teardown worker',
              'environment_teardown_failed',
              'failed',
              { teardownId, phase: 'auditing', destroyOutput, errorMessage },
            );
          });
          return;
        }

        const remainingBillableCount = postAuditItems.filter(item => item.billable).length;
        const succeeded = remainingBillableCount === 0;
        const errorMessage = succeeded
          ? null
          : `Post-teardown audit detected ${remainingBillableCount} remaining billable resource(s) in Environment "${environment.name}".`;

        await transaction(pool, async client => {
          signal.throwIfAborted();
          const updated = await client.query(
            `UPDATE environment_teardowns
             SET status = $3,
                 post_audit_items = $4::jsonb,
                 remaining_billable_count = $5,
                 error_message = $6,
                 completed_at = clock_timestamp(),
                 worker_lease_token = NULL, worker_lease_expires_at = NULL
             WHERE organization_id = $1 AND id = $2 AND status = 'auditing'
               AND worker_lease_token = $7 AND worker_lease_expires_at > clock_timestamp()`,
            [
              organizationId,
              teardownId,
              succeeded ? 'destroyed' : 'failed',
              JSON.stringify(postAuditItems),
              remainingBillableCount,
              errorMessage,
              token,
            ],
          );
          if (!updated.rowCount) throw new Error('Teardown worker lease lost.');
          await appendTeardownAuditLog(
            client,
            environment,
            'teardown worker',
            succeeded ? 'environment_teardown_completed' : 'environment_teardown_failed',
            succeeded ? 'succeeded' : 'failed',
            {
              teardownId,
              destroyOutput,
              destroyedResourceCount: auditResources.length,
              remainingBillableCount,
              postAuditItems,
              ...(errorMessage ? { errorMessage } : {}),
            },
          );
        });
      } catch (error) {
        // Lease lost: another run may hold the teardown now, so nothing is written (pg-boss tries the job again).
        if (controller.signal.aborted) throw error;
        if (stopping?.aborted) {
          // The worker is stopping: give up the lease and leave one job, so the next start carries on at once.
          const handedBack = await transaction(pool, async client => {
            const released = await client.query(
              `UPDATE environment_teardowns SET worker_lease_token = NULL, worker_lease_expires_at = NULL
               WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $3
                 AND worker_lease_expires_at > clock_timestamp()
                 AND status IN ('planning', 'destroying', 'auditing', 'recovery_required')`,
              [organizationId, teardownId, token],
            );
            if (released.rowCount) await enqueueTeardown(client, boss, ownJob);
            return Boolean(released.rowCount);
          });
          if (handedBack) return;
          throw error;
        }
        if (timeLimit.signal.aborted) {
          const reason = teardownTimeLimitReason(timeLimitMs);
          await transaction(pool, async client => {
            const { rows: [stopped] } = await client.query<{ phase: string }>(
              `UPDATE environment_teardowns t SET status = 'recovery_required', error_message = $3, recovery_reason = $3,
                 worker_lease_token = NULL, worker_lease_expires_at = NULL
               FROM environment_teardowns before
               WHERE before.organization_id = t.organization_id AND before.id = t.id
                 AND t.organization_id = $1 AND t.id = $2 AND t.worker_lease_token = $4
                 AND t.worker_lease_expires_at > clock_timestamp()
                 AND t.status IN ('planning', 'destroying', 'auditing', 'recovery_required')
               RETURNING before.status AS phase`,
              [organizationId, teardownId, reason, token],
            );
            if (!stopped) throw new Error('Teardown worker lease lost.');
            await appendTeardownAuditLog(client, environment, 'teardown worker', 'environment_teardown_recovery_required',
              'failed', { teardownId, phase: stopped.phase, errorMessage: reason });
          });
          return;
        }
        throw error;
      } finally {
        controller.abort();
        clearInterval(heartbeat);
        clearTimeout(leaseDeadline);
        clearTimeout(timeLimitTimer);
      }
    },
  );

  // One job each for work whose job was lost, at start and then every minute (a job that ran out of
  // tries); work that has a job gets none, so neither a restart nor the check ever adds a second.
  await queueLostAuditTeardownWork(pool, boss);
  await boss.createQueue(AUDIT_TEARDOWN_RECOVERY_QUEUE);
  await boss.schedule(AUDIT_TEARDOWN_RECOVERY_QUEUE, '* * * * *');
  await runBackgroundSweep(boss, AUDIT_TEARDOWN_RECOVERY_QUEUE,
    async () => queueLostAuditTeardownWork(pool, boss, await backgroundHiddenTargets(boss)));

  return { auditWorkerId, teardownWorkerId };
}
