/**
 * Deleting an Application: the preview, the confirmed request and the tracked run.
 * See `packages/core/src/application-deletion.ts` for the rules.
 *
 * Every Environment that has something in Google Cloud is torn down by the existing Environment
 * teardown (`audit-teardown.ts`), which this run starts and watches. A teardown leaves resources
 * that were added from Google Cloud alone, so the run deletes those itself, one by one, as the
 * signed-in account (`GoogleResourceDeletionPort`). Then it removes Soldeck's records.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import type { ActorContext } from '../../core/src/actor';
import {
  APPLICATION_DELETION_KEPT, APPLICATION_DELETION_KIND_ORDER, APPLICATION_DELETION_PERMISSIONS, ApplicationDeletionError,
  deletedWithResources, describeDeletionCounts, parseApplicationDeletionRequest, summarizeDeletionRun,
  type ApplicationDeletionEnvironment, type ApplicationDeletionItem, type ApplicationDeletionItemKind,
  type ApplicationDeletionPreview, type ApplicationDeletionPreviewEnvironment, type ApplicationDeletionRun,
  type ApplicationDeletionStatus, type BucketContents,
} from '../../core/src/application-deletion';
import { ApplicationNotFound, isUuid, type ProtectionTier } from '../../core/src/applications';
import { buildTeardownStateObjectsTarget, type CloudAuditPort } from '../../core/src/audit-teardown';
import {
  DatabaseDeleteRequestError, parseDatabaseDeletionBackup, type DatabaseDeletionBackup,
} from '../../core/src/database-deletion';
import { GoogleResourceDeletionError, type GoogleResourceDeletionPort } from '../../core/src/external-resources';
import { ALL_CHECKED_PERMISSIONS, NETWORK_CLEANUP_PERMISSION } from '../../core/src/gcp-permissions';
import { isOverrideRequiredError, requireOverrides, type OverridableWarning } from '../../core/src/overrides';
import { isGithubWebhookServiceName, systemResourceConfigFromEnv } from '../../core/src/system-resources';
import { findEnvironmentBlockingWork } from './applications';
import { APPLICATION_DELETION_APPROVAL, cloudAuditsAndTeardown, ensureAuditTeardownQueues } from './audit-teardown';
import { putBackJobs } from './background-work';
import { findEveryJob, liveJobCondition } from './job-queue-store';
import { ensureQueueOptions, JOB_HEARTBEAT_SECONDS } from './queue-limits';
import { hasActiveBucketOperationForEnvironment } from './buckets';
import { queuedBehindChanges, waitBrieflyForLocks, type ChangeQueueScope } from './change-queue';
import { copiedDatabaseCheck } from './install-identity';
import { hiddenTargetsOf, visibleApplicationSql } from './project-reach';

export const APPLICATION_DELETION_QUEUE = 'application-deletion';

interface ApplicationDeletionJob {
  organizationId: string;
  deletionId: string;
}

/** A live look at one bucket, as the signed-in Google account. */
export interface BucketObjectsProbe {
  (target: { projectId: string; bucketName: string }): Promise<{ count: number; more: boolean }>;
}

export interface ApplicationDeletionDependencies {
  /** Missing, slow or failing: the bucket "may contain objects" and needs the acknowledgement. */
  bucketObjects?: BucketObjectsProbe;
  /** How long one bucket look may take. Default 4 seconds. */
  bucketProbeTimeoutMs?: number;
}

interface ScopeResource {
  id: string;
  resourceType: Exclude<ApplicationDeletionItemKind, 'schedule'>;
  name: string;
  adopted: boolean;
  deletionProtected: boolean;
  hasSchedule: boolean;
  hasDomains: boolean;
  hasFirewall: boolean;
  hasPrivateCalls: boolean;
}

interface ScopeEnvironment {
  id: string;
  name: string;
  protectionTier: ProtectionTier;
  /** "Review changes to resources before they are applied" is on. */
  reviewChanges: boolean;
  cloudTargetId: string;
  projectId: string;
  projectName: string;
  region: string;
  connected: boolean;
  /** Something of it exists, or may exist, in Google Cloud. */
  hasCloudResources: boolean;
  resources: ScopeResource[];
}

/** One Environment as stored in the run: what the user sees plus what the worker needs. */
interface StoredEnvironment extends ApplicationDeletionEnvironment {
  teardownId: string | null;
  /** The run attempt that last started work on it. */
  attempt: number;
}

interface StoredPlan {
  environments: StoredEnvironment[];
  /**
   * The projects the account that asked for the deletion could not see then. Environments of the
   * Application in these projects are not part of the run: it neither deletes them nor counts them
   * as "something new". Kept for the worker only, never part of an answer (`toRun` leaves it out).
   */
  outOfScopeCloudTargetIds?: string[];
}

interface DeletionRow {
  id: string;
  organizationId: string;
  applicationId: string;
  applicationName: string;
  status: ApplicationDeletionStatus;
  requestedBy: string;
  attempt: number;
  databaseBackup: DatabaseDeletionBackup | null;
  confirmedOverrides: string[];
  errorMessage: string | null;
  plan: StoredPlan;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

const deletionColumns = `
  id, organization_id AS "organizationId", application_id AS "applicationId", application_name AS "applicationName",
  status, requested_by AS "requestedBy", attempt, database_backup AS "databaseBackup",
  confirmed_overrides AS "confirmedOverrides", error_message AS "errorMessage", plan,
  created_at::text AS "createdAt", updated_at::text AS "updatedAt", completed_at::text AS "completedAt"`;

/** A resource Soldeck created that is (or may be) in Google Cloud: the rows a teardown destroys. */
const LIVE_MANAGED = `mr.adoption IS NULL AND NOT (mr.status = 'healthy' AND mr.applied_spec IS NULL)`;
/** A resource added from Google Cloud that is still attached. Only Cloud Run services can be added. */
const LIVE_ADOPTED = `mr.adoption IS NOT NULL AND mr.released_at IS NULL`;
/**
 * A teardown asks about services added from Google Cloud because it leaves them running (`in_use`).
 * Here the run deletes them itself, so that question is answered for the teardowns it starts.
 */
const TEARDOWN_LEAVES_ADDED_SERVICES = 'in_use';

function toRun(row: DeletionRow): ApplicationDeletionRun {
  const environments = row.plan.environments.map(({ teardownId: _teardown, attempt: _attempt, ...environment }) => environment);
  const backup = row.databaseBackup;
  return {
    id: row.id, applicationId: row.applicationId, applicationName: row.applicationName, status: row.status,
    requestedBy: row.requestedBy, attempt: row.attempt, databaseBackup: backup, confirmedOverrides: row.confirmedOverrides,
    errorMessage: row.errorMessage, createdAt: row.createdAt, updatedAt: row.updatedAt, completedAt: row.completedAt,
    environments,
    // A final backup outlives its database: say where each one is, so it can be found and deleted later.
    retainedBackups: backup?.mode === 'final_backup'
      ? environments.flatMap(environment => environment.items
        .filter(item => item.kind === 'database' && item.state === 'deleted')
        .map(item => ({
          instanceName: item.name, cloudTargetId: environment.cloudTargetId, projectId: environment.projectId,
          retentionDays: backup.retentionDays,
        })))
      : [],
    summary: summarizeDeletionRun(environments),
  };
}

/** The lines of one Environment: what Soldeck created first, by kind, then what was added from Google Cloud. */
function itemsOf(environment: ScopeEnvironment): ApplicationDeletionItem[] {
  const items = environment.resources.flatMap((resource): ApplicationDeletionItem[] => {
    const item: ApplicationDeletionItem = {
      id: resource.id, kind: resource.resourceType, name: resource.name, adopted: resource.adopted,
      state: 'waiting', reason: null,
    };
    return resource.hasSchedule && !resource.adopted
      ? [item, { ...item, id: `${resource.id}:schedule`, kind: 'schedule' }]
      : [item];
  });
  const rank = (item: ApplicationDeletionItem) => (item.adopted ? 100 : 0) + APPLICATION_DELETION_KIND_ORDER.indexOf(item.kind);
  return items.sort((left, right) => rank(left) - rank(right));
}

function list(names: readonly string[]): string {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

async function loadScope(
  db: Pool | PoolClient,
  organizationId: string,
  applicationId: string,
  options: { lock?: boolean; hidden?: readonly string[] } = {},
): Promise<ScopeEnvironment[]> {
  const conditions = ['e.organization_id = $1', 'e.application_id = $2'];
  const values: unknown[] = [organizationId, applicationId];
  if (options.hidden?.length) {
    values.push([...options.hidden]);
    conditions.push(`NOT (e.cloud_target_id = ANY($${values.length}::uuid[]))`);
  }
  const { rows: environments } = await db.query<Omit<ScopeEnvironment, 'resources'>>(`SELECT
      e.id, e.name, e.protection_tier AS "protectionTier", e.review_changes AS "reviewChanges", e.cloud_target_id AS "cloudTargetId",
      ct.project_id AS "projectId", ct.display_name AS "projectName", ct.default_region AS region,
      ct.disconnected_at IS NULL AS connected,
      (EXISTS (SELECT 1 FROM managed_resources mr WHERE (mr.organization_id, mr.environment_id) = (e.organization_id, e.id)
          AND ((${LIVE_MANAGED}) OR (${LIVE_ADOPTED})))
        OR EXISTS (SELECT 1 FROM structural_changes sc WHERE (sc.organization_id, sc.environment_id) = (e.organization_id, e.id))
        OR coalesce((SELECT t.status FROM environment_teardowns t
            WHERE (t.organization_id, t.environment_id) = (e.organization_id, e.id)
            ORDER BY t.created_at DESC, t.id LIMIT 1), 'destroyed') <> 'destroyed') AS "hasCloudResources"
    FROM environments e
    JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
    WHERE ${conditions.join(' AND ')}
    ORDER BY e.name, e.id ${options.lock ? 'FOR UPDATE OF e' : ''}`, values);
  if (!environments.length) return [];
  const { rows: resources } = await db.query<ScopeResource & { environmentId: string }>(`SELECT
      mr.id, mr.environment_id AS "environmentId", mr.resource_type AS "resourceType", mr.name,
      mr.adoption IS NOT NULL AS adopted,
      coalesce(mr.applied_spec->'deletionProtection' = 'true'::jsonb, false) AS "deletionProtected",
      (mr.resource_type = 'job' AND mr.applied_spec->>'schedule' IS NOT NULL) AS "hasSchedule",
      (mr.resource_type = 'service' AND jsonb_typeof(mr.applied_spec->'domains') = 'array' AND mr.applied_spec->'domains' <> '[]') AS "hasDomains",
      (mr.resource_type = 'service' AND jsonb_typeof(mr.applied_spec->'firewall') = 'object') AS "hasFirewall",
      (mr.resource_type = 'service' AND mr.applied_spec->>'ingress' = 'private' AND jsonb_typeof(mr.applied_spec->'invokers') = 'array' AND mr.applied_spec->'invokers' <> '[]') AS "hasPrivateCalls"
    FROM managed_resources mr
    WHERE mr.organization_id = $1 AND mr.environment_id = ANY($2::uuid[])
      AND ((${LIVE_MANAGED}) OR (${LIVE_ADOPTED}))
    ORDER BY mr.resource_type, mr.name, mr.id`, [organizationId, environments.map(environment => environment.id)]);
  return environments.map(environment => ({
    ...environment,
    resources: resources.filter(resource => resource.environmentId === environment.id)
      .map(({ environmentId: _environment, ...resource }) => resource),
  }));
}

async function findApplication(db: Pool | PoolClient, organizationId: string, id: string,
  hidden: readonly string[] = [], lock = false) {
  if (!isUuid(id)) throw new ApplicationNotFound('Application not found.');
  const { rows: [application] } = await db.query<{ id: string; name: string }>(
    `SELECT a.id, a.name FROM applications a
     WHERE a.organization_id = $1 AND a.id = $2
       ${hidden.length ? `AND ${visibleApplicationSql('a', '$3')}` : ''}
     ${lock ? 'FOR UPDATE OF a' : ''}`,
    hidden.length ? [organizationId, id, [...hidden]] : [organizationId, id],
  );
  if (!application) throw new ApplicationNotFound('Application not found.');
  return application;
}

/** True when any Environment in the deletion plan belongs to a project the account cannot reach. */
function deletionTouchesHidden(row: Pick<DeletionRow, 'plan'>, hidden: readonly string[]): boolean {
  if (!hidden.length) return false;
  const planned = Array.isArray(row.plan?.environments) ? row.plan.environments : [];
  const hiddenSet = new Set(hidden);
  return planned.some(environment => hiddenSet.has(environment.cloudTargetId));
}

async function findOpenDeletion(db: Pool | PoolClient, organizationId: string, applicationId: string, lock = false) {
  const { rows: [row] } = await db.query<DeletionRow>(`SELECT ${deletionColumns} FROM application_deletions
    WHERE organization_id = $1 AND application_id = $2 AND status IN ('running', 'incomplete') ${lock ? 'FOR UPDATE' : ''}`,
  [organizationId, applicationId]);
  return row ?? null;
}

/** Hard refusals: work in progress, a disconnected project, Google's deletion protection. */
async function findBlockers(db: Pool | PoolClient, organizationId: string, scope: readonly ScopeEnvironment[]) {
  const blockers: ApplicationDeletionPreview['blockers'] = [];
  for (const environment of scope) {
    const work = await findEnvironmentBlockingWork(db, organizationId, [environment.id]);
    if (work === 'active' || await hasActiveBucketOperationForEnvironment(db, organizationId, environment.id)) {
      blockers.push({
        environmentId: environment.id,
        message: `Something is still running in ${environment.name}. Wait for it to finish, then delete the application.`,
      });
    } else if (work === 'ownership') {
      blockers.push({
        environmentId: environment.id,
        message: `A resource is being added to or released from ${environment.name}. Finish or cancel that first.`,
      });
    }
    if (environment.hasCloudResources && !environment.connected) {
      blockers.push({
        environmentId: environment.id,
        message: `${environment.projectName} is disconnected. Reconnect it so Soldeck can delete what ${environment.name} has in Google Cloud.`,
      });
    }
    for (const resource of environment.resources) {
      if (resource.resourceType === 'database' && !resource.adopted && resource.deletionProtected) {
        blockers.push({
          environmentId: environment.id,
          message: `The database ${resource.name} has deletion protection turned on in Google Cloud. `
            + 'Turn it off in the database settings, then delete the application.',
        });
      }
    }
  }
  return blockers;
}

function scopeDigest(application: { id: string; name: string }, scope: readonly ScopeEnvironment[],
  buckets: ApplicationDeletionPreview['buckets']): string {
  return createHash('sha256').update(JSON.stringify({
    application: [application.id, application.name],
    environments: scope.map(environment => [
      environment.id, environment.name, environment.protectionTier, environment.cloudTargetId, environment.connected,
      environment.hasCloudResources, itemsOf(environment).map(item => [item.id, item.kind, item.name, item.adopted]),
    ]),
    // Whether a bucket needs the "objects are deleted too" acknowledgement, not the exact count.
    buckets: buckets.map(bucket => [bucket.environmentName, bucket.name, bucket.contents !== 'empty']),
  })).digest('hex');
}

function previewEnvironment(environment: ScopeEnvironment): ApplicationDeletionPreviewEnvironment {
  const all = itemsOf(environment);
  const items = all.filter(item => !item.adopted);
  const adopted = all.filter(item => item.adopted).map(item => item.name);
  const groups = APPLICATION_DELETION_KIND_ORDER.flatMap(kind => {
    const names = items.filter(item => item.kind === kind).map(item => item.name);
    return names.length ? [{ kind, count: names.length, names }] : [];
  });
  const managed = environment.resources.filter(resource => !resource.adopted);
  return {
    id: environment.id, name: environment.name, protectionTier: environment.protectionTier,
    cloudTargetId: environment.cloudTargetId, projectId: environment.projectId, projectName: environment.projectName,
    connected: environment.connected, hasCloudResources: environment.hasCloudResources, groups,
    addedFromGoogleCloud: adopted.length ? {
      names: adopted,
      note: `Soldeck did not create ${adopted.length === 1 ? 'it' : 'them'}. ${adopted.length === 1 ? 'It is' : 'They are'} deleted from Google Cloud too.`,
    } : null,
    alsoDeleted: environment.hasCloudResources ? [
      ...deletedWithResources(items.map(item => item.kind),
        { domains: managed.some(resource => resource.hasDomains), firewall: managed.some(resource => resource.hasFirewall), privateCalls: managed.some(resource => resource.hasPrivateCalls) }),
      `Soldeck's records of ${environment.name} in the project's records bucket`,
    ] : [],
    // Deleting a database Soldeck created also removes the private service connection of the
    // environment's network, as the signed-in account (apps/worker/src/service-networking-peering.ts).
    requiredPermissions: [...new Set([
      ...all.map(item => APPLICATION_DELETION_PERMISSIONS[item.kind]),
      ...(items.some(item => item.kind === 'database') ? [NETWORK_CLEANUP_PERMISSION] : []),
    ])].filter(permission => ALL_CHECKED_PERMISSIONS.includes(permission)),
  };
}

/** The warnings a delete request must confirm. `backup` adds "no final backup" when that was chosen. */
async function deletionWarnings(db: Pool | PoolClient, organizationId: string, application: { name: string },
  scope: readonly ScopeEnvironment[], empty: boolean, backup: DatabaseDeletionBackup | null): Promise<OverridableWarning[]> {
  const items = scope.flatMap(itemsOf);
  const byKind = countByKind(items);
  const environments = plural(scope.length, 'environment');
  const warnings: OverridableWarning[] = [{
    code: 'permanent_delete',
    message: empty
      ? `Deleting ${application.name} removes it${scope.length ? ` and its ${environments}` : ''} from Soldeck. Nothing of it exists in Google Cloud. It cannot be undone.`
      : `Deleting ${application.name} deletes ${describeDeletionCounts(byKind) || 'everything it has'} from Google Cloud, `
        + `then removes the application and its ${environments} from Soldeck. It cannot be undone.`,
  }];
  if (empty) return warnings;
  const cloud = scope.filter(environment => environment.hasCloudResources);
  // Deleting the application is the approval of each environment's teardown: the user typed its
  // name after reading this list. An environment that reviews its changes is told so here.
  const reviewing = cloud.filter(environment => environment.protectionTier !== 'protected' && environment.reviewChanges)
    .map(environment => environment.name);
  if (reviewing.length) {
    warnings[0] = { ...warnings[0]!, message: `${warnings[0]!.message} ${list(reviewing)} ${reviewing.length === 1 ? 'reviews its' : 'review their'} `
      + `changes before they are applied; deleting the application deletes ${reviewing.length === 1 ? 'it' : 'them'} without a separate approval.` };
  }
  const protectedNames = cloud.filter(environment => environment.protectionTier === 'protected').map(environment => environment.name);
  if (protectedNames.length) {
    warnings.push({
      code: 'protected_environment',
      message: `${list(protectedNames)} ${protectedNames.length === 1 ? 'is a protected environment' : 'are protected environments'}. `
        + `Deleting the application deletes ${protectedNames.length === 1 ? 'it' : 'them'} without a separate approval.`,
    });
  }
  const copied = await copiedDatabaseCheck(db, organizationId, cloud.map(environment => environment.id));
  if (copied.warning) warnings.push(copied.warning);
  const adopted = cloud.flatMap(environment => environment.resources.filter(resource => resource.adopted).map(resource => resource.name));
  if (adopted.length) {
    warnings.push({
      code: 'not_created_by_soldeck',
      message: `${list(adopted)} ${adopted.length === 1 ? 'was' : 'were'} added from Google Cloud, not created by Soldeck. `
        + `Deleting the application deletes ${adopted.length === 1 ? 'it' : 'them'} from Google Cloud too.`,
    });
  }
  const config = systemResourceConfigFromEnv();
  const receivers = cloud.flatMap(environment => environment.resources
    .filter(resource => !resource.adopted && resource.resourceType === 'service'
      && isGithubWebhookServiceName(resource.name, config) && (config.githubWebhookProjects ?? []).includes(environment.projectId))
    .map(resource => resource.name));
  if (receivers.length) {
    warnings.push({
      code: 'system_resource',
      message: `${list(receivers)} receives GitHub events for Soldeck. Deleting it stops automatic deploys from GitHub.`,
    });
  }
  const databases = items.filter(item => item.kind === 'database').map(item => item.name);
  if (backup?.mode === 'none' && databases.length) {
    warnings.push({
      code: 'skip_safety_step',
      message: `${list(databases)} ${databases.length === 1 ? 'is' : 'are'} deleted without a final backup. `
        + 'The data and all of the backups are gone for good.',
    });
  }
  return warnings;
}

function countByKind(items: readonly Pick<ApplicationDeletionItem, 'kind'>[]) {
  const byKind: Partial<Record<ApplicationDeletionItemKind, number>> = {};
  for (const item of items) byKind[item.kind] = (byKind[item.kind] ?? 0) + 1;
  return byKind;
}

/**
 * `queue`: a transaction started by a request. It answers `waiting_for_change` for that scope
 * instead of blocking on a row a running change holds (change-queue.ts). Never set by the worker.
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
    if ((error as { constraint?: string }).constraint === 'application_deletion_active_application') {
      throw new ApplicationDeletionError('deletion_active', 409, 'This application is already being deleted.');
    }
    throw error;
  } finally {
    client.release();
  }
}

interface AuditEntry {
  organizationId: string;
  applicationId: string;
  environmentId?: string | null;
  cloudTargetId?: string | null;
  actor: string;
  action:
    | 'application_deletion_requested' | 'application_deletion_environment' | 'application_deletion_retried'
    | 'application_deletion_cancelled' | 'application_deletion_incomplete' | 'application_deletion_completed';
  outcome: 'queued' | 'succeeded' | 'failed' | 'cancelled';
  details: Record<string, unknown>;
}

async function appendAudit(db: Pool | PoolClient, entry: AuditEntry) {
  await db.query(`INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id, actor, action, outcome, details)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
  [entry.organizationId, entry.applicationId, entry.environmentId ?? null, entry.cloudTargetId ?? null, entry.actor,
    entry.action, entry.outcome, entry.details]);
}

/**
 * A step waits on Google for at most one deletion (a Cloud Run delete is waited on for up to 10
 * minutes), so 30 minutes is never reached by a step that is at work. A step that dies with its
 * worker is noticed by the heartbeat and picked up again; the run itself is the durable record.
 */
export const APPLICATION_DELETION_QUEUE_OPTIONS = {
  expireInSeconds: 1800, heartbeatSeconds: JOB_HEARTBEAT_SECONDS, retryLimit: 50, retryDelay: 15,
} as const;

export async function ensureApplicationDeletionQueue(boss: PgBoss): Promise<void> {
  await ensureQueueOptions(boss, APPLICATION_DELETION_QUEUE, APPLICATION_DELETION_QUEUE_OPTIONS);
}

async function enqueue(boss: PgBoss, payload: ApplicationDeletionJob, client?: PoolClient) {
  const jobId = await boss.send(APPLICATION_DELETION_QUEUE, payload, {
    ...(client ? { db: { executeSql: (sql: string, values?: unknown[]) => client.query(sql, values) } } : {}),
  });
  if (!jobId) throw new Error('The application deletion could not be queued.');
}

/**
 * A job of this deletion other than `exceptJobId` in one of `states`. Asked through pg-boss's own
 * `findJobs`, every page of it (inside `client`'s transaction when given).
 */
async function otherJobExists(boss: PgBoss, deletionId: string, states: readonly string[], exceptJobId: string | null = null,
  client?: PoolClient) {
  const jobs = await findEveryJob(boss, APPLICATION_DELETION_QUEUE, { deletionId }, client);
  return jobs.some(job => states.includes(job.state) && job.id !== exceptJobId);
}

/**
 * Queues the deletion's job unless one is already waiting: one job per deletion. A running job does
 * not count. Retry is only offered for a run that stopped, so a job running at that moment is a
 * step that has just ended the run and returns without coming back; counted, it would leave the
 * retried run with no job. If it does come back, it sees the waiting job and ends (`others` below).
 */
async function enqueueOnce(boss: PgBoss, payload: ApplicationDeletionJob, client: PoolClient) {
  if (await otherJobExists(boss, payload.deletionId, ['created', 'retry'], null, client)) return;
  await enqueue(boss, payload, client);
}

/**
 * Running deletions with no job waiting or running: their job was lost (a database restored from a
 * backup, a queue cleared). Each deletion has one job for its whole run, put back while it waits,
 * so a restart adds a job only where there is none.
 */
async function deletionsWithoutJob(pool: Pool): Promise<ApplicationDeletionJob[]> {
  const { rows } = await pool.query<ApplicationDeletionJob>(`SELECT d.organization_id AS "organizationId", d.id AS "deletionId"
    FROM application_deletions d
    WHERE d.status = 'running'
      AND NOT ${liveJobCondition('$1', { deletionId: 'd.id::text', organizationId: 'd.organization_id::text' })}`,
  [APPLICATION_DELETION_QUEUE]);
  return rows;
}

/** Removes Soldeck's records of Environments (with the history rows that would otherwise hold them). */
async function removeEnvironmentRecords(client: PoolClient, organizationId: string, environmentIds: readonly string[]) {
  if (!environmentIds.length) return;
  await client.query(`DELETE FROM blueprint_launches WHERE organization_id = $1 AND environment_id = ANY($2::uuid[])`,
    [organizationId, environmentIds]);
  await client.query(`DELETE FROM environments WHERE organization_id = $1 AND id = ANY($2::uuid[])`, [organizationId, environmentIds]);
}

/** Removes the Application record only when no Environment remains in it. */
async function removeApplicationIfEmpty(client: PoolClient, organizationId: string, applicationId: string) {
  await client.query(
    `DELETE FROM applications a
     WHERE a.organization_id = $1 AND a.id = $2
       AND NOT EXISTS (SELECT 1 FROM environments e WHERE e.organization_id = a.organization_id AND e.application_id = a.id)`,
    [organizationId, applicationId],
  );
}

function itemOutcomes(environment: Pick<ApplicationDeletionEnvironment, 'items'>) {
  return environment.items.map(item => ({
    kind: item.kind, name: item.name, outcome: item.state,
    ...(item.adopted ? { addedFromGoogleCloud: true } : {}), ...(item.reason ? { reason: item.reason } : {}),
  }));
}

export function applicationDeletions(pool: Pool, boss: PgBoss, scope: string | ActorContext,
  dependencies: ApplicationDeletionDependencies = {}) {
  const organizationId = typeof scope === 'string' ? scope : scope.organizationId;
  const hidden = hiddenTargetsOf(scope);
  const actorName = typeof scope === 'string' ? 'local operator' : scope.actor;
  /** Requests (a signed-in actor) answer `waiting_for_change`; internal callers wait as before. */
  const requestQueue = (applicationId: string): ChangeQueueScope | undefined =>
    typeof scope === 'string' ? undefined : { organizationId, applicationId, hiddenCloudTargetIds: hidden };

  async function findVisibleOpenDeletion(db: Pool | PoolClient, applicationId: string, lock = false) {
    const open = await findOpenDeletion(db, organizationId, applicationId, lock);
    return open && !deletionTouchesHidden(open, hidden) ? open : null;
  }

  async function probeBucket(target: { projectId: string; bucketName: string }) {
    if (!dependencies.bucketObjects) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        dependencies.bucketObjects(target),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), dependencies.bucketProbeTimeoutMs ?? 4_000); }),
      ]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Looks at every bucket Soldeck created in these Environments. Keyed by Managed Resource id. */
  async function readBuckets(environments: readonly ScopeEnvironment[]) {
    const looked = new Map<string, { count: number; more: boolean } | null>();
    await Promise.all(environments.flatMap(environment => environment.resources
      .filter(resource => resource.resourceType === 'bucket' && !resource.adopted)
      .map(async resource => {
        looked.set(resource.id, environment.connected
          ? await probeBucket({ projectId: environment.projectId, bucketName: resource.name }) : null);
      })));
    return looked;
  }

  async function buildPreview(db: Pool | PoolClient, application: { id: string; name: string },
    environments: readonly ScopeEnvironment[], looked: ReadonlyMap<string, { count: number; more: boolean } | null>,
    backup: DatabaseDeletionBackup | null = null): Promise<ApplicationDeletionPreview> {
    const empty = environments.every(environment => !environment.hasCloudResources);
    const items = environments.flatMap(itemsOf);
    const buckets = environments.flatMap(environment => environment.resources
      .filter(resource => resource.resourceType === 'bucket' && !resource.adopted)
      .map(resource => {
        const live = looked.get(resource.id) ?? null;
        const contents: BucketContents = !live ? 'unknown' : live.count === 0 && !live.more ? 'empty' : 'has_objects';
        return {
          name: resource.name, environmentName: environment.name, contents,
          objectCount: live ? live.count : null, moreObjects: live?.more ?? false,
        };
      }));
    const databases = environments.flatMap(environment => environment.resources
      .filter(resource => resource.resourceType === 'database' && !resource.adopted)
      .map(resource => ({ name: resource.name, environmentName: environment.name })));
    const open = await findVisibleOpenDeletion(db, application.id);
    return {
      application: { id: application.id, name: application.name },
      digest: scopeDigest(application, environments, buckets),
      empty,
      environments: environments.map(previewEnvironment),
      totals: { environments: environments.length, resources: items.length, byKind: countByKind(items) },
      databases, buckets,
      kept: empty ? [] : [...APPLICATION_DELETION_KEPT],
      // The Environments of a deletion in progress are busy with that deletion itself.
      blockers: open ? [] : await findBlockers(db, organizationId, environments),
      warnings: await deletionWarnings(db, organizationId, application, environments, empty, backup),
      requires: {
        applicationName: !empty,
        databaseBackup: databases.length > 0,
        bucketObjects: buckets.some(bucket => bucket.contents !== 'empty'),
      },
      deletion: open ? toRun(open) : null,
    };
  }

  return {
    /** `GET /api/applications/{id}/deletion`: exactly what a delete would remove. Read-only. */
    async preview(applicationId: string): Promise<ApplicationDeletionPreview> {
      const application = await findApplication(pool, organizationId, applicationId, hidden);
      const environments = await loadScope(pool, organizationId, applicationId, { hidden });
      return buildPreview(pool, application, environments, await readBuckets(environments));
    },

    /**
     * `GET /api/applications/{id}/deletion?view=status`: the deletion that is running or waiting
     * for Retry / Cancel, without looking at Google Cloud. Null when there is none.
     */
    async status(applicationId: string): Promise<{ deletion: ApplicationDeletionRun | null }> {
      await findApplication(pool, organizationId, applicationId, hidden);
      const open = await findVisibleOpenDeletion(pool, applicationId);
      return { deletion: open ? toRun(open) : null };
    },

    /**
     * `POST /api/applications/{id}/deletion`. A bare request never deletes anything: it is answered
     * with every warning to confirm. An Application with nothing in Google Cloud is removed at once
     * after `permanent_delete`; any other needs the typed name, the backup choice, the bucket
     * acknowledgement and the digest of the preview the user confirmed, and starts a tracked run.
     */
    async request(applicationId: string, raw: unknown, confirmOverrides: ReadonlySet<string> = new Set()):
      Promise<{ deleted: true; deletion: null } | { deleted: false; deletion: ApplicationDeletionRun }> {
      const input = parseApplicationDeletionRequest(raw);
      await findApplication(pool, organizationId, applicationId, hidden);
      // Buckets are looked at before the transaction: a slow Google answer must not hold row locks.
      const looked = await readBuckets(await loadScope(pool, organizationId, applicationId, { hidden }));
      await ensureAuditTeardownQueues(boss);
      await ensureApplicationDeletionQueue(boss);
      return transaction(pool, async client => {
        const application = await findApplication(client, organizationId, applicationId, hidden, true);
        const open = await findVisibleOpenDeletion(client, applicationId);
        if (open) {
          throw new ApplicationDeletionError('deletion_active', 409, open.status === 'running'
            ? `${application.name} is already being deleted.`
            : `An earlier deletion of ${application.name} did not finish. Retry or cancel it first.`);
        }
        const environments = await loadScope(client, organizationId, applicationId, { lock: true, hidden });
        if (input.applicationName !== null && input.applicationName !== application.name) {
          throw new ApplicationDeletionError('application_name_required', 400, `Type ${application.name} to confirm deleting this application.`);
        }
        let backup: DatabaseDeletionBackup | null = null;
        if (input.databaseBackup !== undefined && input.databaseBackup !== null) {
          try {
            backup = parseDatabaseDeletionBackup(input.databaseBackup);
          } catch (error) {
            if (!(error instanceof DatabaseDeleteRequestError)) throw error;
            throw new ApplicationDeletionError(error.code === 'backup_choice_required' ? 'backup_choice_required' : 'invalid_backup_choice',
              400, error.message);
          }
        }
        const preview = await buildPreview(client, application, environments, looked, backup);
        if (preview.blockers.length) {
          throw new ApplicationDeletionError('deletion_blocked', 409, preview.blockers.map(blocker => blocker.message).join(' '));
        }
        // One question for everything: every warning is collected first.
        const accepted = requireOverrides(confirmOverrides, preview.warnings).map(warning => warning.code);

        if (preview.empty) {
          await removeEnvironmentRecords(client, organizationId, environments.map(environment => environment.id));
          await removeApplicationIfEmpty(client, organizationId, applicationId);
          await appendAudit(client, {
            organizationId, applicationId, actor: actorName, action: 'application_deletion_completed', outcome: 'succeeded',
            details: {
              name: application.name, acceptedOverrides: accepted, cloudResources: 0,
              environments: environments.map(environment => ({ name: environment.name, projectId: environment.projectId })),
            },
          });
          return { deleted: true as const, deletion: null };
        }

        if (input.applicationName !== application.name) {
          throw new ApplicationDeletionError('application_name_required', 400, `Type ${application.name} to confirm deleting this application.`);
        }
        if (preview.requires.databaseBackup && !backup) {
          throw new ApplicationDeletionError('backup_choice_required', 400,
            `Deleting ${application.name} deletes ${list(preview.databases.map(database => database.name))}. `
            + 'Choose what happens to the data: keep a final backup (and for how many days), or delete without a final backup.');
        }
        if (preview.requires.bucketObjects && !input.deleteBucketObjects) {
          const withObjects = preview.buckets.filter(bucket => bucket.contents !== 'empty').map(bucket => bucket.name);
          throw new ApplicationDeletionError('bucket_objects_acknowledgement_required', 400,
            `${list(withObjects)} may contain objects. Confirm that the objects are deleted too.`);
        }
        if (input.previewDigest !== preview.digest) {
          throw new ApplicationDeletionError('preview_changed', 409,
            `${application.name} changed since you looked at what will be deleted. Review the list again, then confirm.`);
        }

        const plan: StoredPlan = {
          ...(hidden.length ? { outOfScopeCloudTargetIds: [...hidden] } : {}),
          environments: environments.map(environment => ({
            id: environment.id, name: environment.name, protectionTier: environment.protectionTier,
            cloudTargetId: environment.cloudTargetId, projectId: environment.projectId, projectName: environment.projectName,
            hasCloudResources: environment.hasCloudResources, state: 'waiting', reason: null, recordsRemoved: false,
            items: itemsOf(environment), teardownId: null, attempt: 1,
          })),
        };
        // Every Environment that has something in Google Cloud starts its teardown now, in this
        // transaction. From here on each of them is locked against other changes by its teardown.
        const teardowns = cloudAuditsAndTeardown(pool, boss, typeof scope === 'string' ? scope : { ...scope });
        for (const environment of plan.environments) {
          if (!environment.hasCloudResources) continue;
          const teardown = await teardowns.requestTeardown(environment.id, backup ? { databaseBackup: backup } : undefined,
            new Set([...accepted, TEARDOWN_LEAVES_ADDED_SERVICES]),
            { client, recordOverrides: [...accepted.filter(code => code === 'protected_environment'), APPLICATION_DELETION_APPROVAL] });
          environment.teardownId = teardown.id;
        }
        const { rows: [row] } = await client.query<DeletionRow>(`INSERT INTO application_deletions
            (organization_id, application_id, application_name, status, requested_by, scope_digest, database_backup,
             confirmed_overrides, plan)
          VALUES ($1, $2, $3, 'running', $4, $5, $6, $7::text[], $8)
          RETURNING ${deletionColumns}`,
        [organizationId, applicationId, application.name, actorName, preview.digest, backup, accepted, JSON.stringify(plan)]);
        await appendAudit(client, {
          organizationId, applicationId, actor: actorName, action: 'application_deletion_requested', outcome: 'queued',
          details: {
            deletionId: row.id, name: application.name, acceptedOverrides: accepted,
            ...(backup ? { databaseBackup: backup, databases: preview.databases.map(database => database.name) } : {}),
            ...(preview.requires.bucketObjects ? { bucketObjectsDeleted: true } : {}),
            environments: plan.environments.map(environment => ({
              name: environment.name, projectId: environment.projectId,
              resources: environment.items.map(item => ({
                kind: item.kind, name: item.name, ...(item.adopted ? { addedFromGoogleCloud: true } : {}),
              })),
            })),
          },
        });
        await enqueue(boss, { organizationId, deletionId: row.id }, client);
        return { deleted: false as const, deletion: toRun(row) };
      }, requestQueue(applicationId));
    },

    /** `GET /api/application-deletions/{id}`: the run, also after the Application's records are gone. */
    async get(deletionId: string): Promise<ApplicationDeletionRun> {
      const { rows: [row] } = isUuid(deletionId) ? await pool.query<DeletionRow>(`SELECT ${deletionColumns}
        FROM application_deletions WHERE organization_id = $1 AND id = $2`, [organizationId, deletionId]) : { rows: [] };
      if (!row || deletionTouchesHidden(row, hidden)) {
        throw new ApplicationDeletionError('deletion_not_found', 404, 'Application deletion not found.');
      }
      return toRun(row);
    },

    /**
     * Continues a deletion that stopped. Nothing is typed again while what remains is part of what
     * was confirmed; anything new in the Application needs a new confirmation (cancel, then delete).
     */
    async retry(applicationId: string): Promise<ApplicationDeletionRun> {
      await ensureApplicationDeletionQueue(boss);
      return transaction(pool, async client => {
        const application = await findApplication(client, organizationId, applicationId, hidden, true);
        const open = await findVisibleOpenDeletion(client, applicationId, true);
        if (!open) throw new ApplicationDeletionError('deletion_not_found', 404, `${application.name} has no deletion to retry.`);
        if (open.status !== 'incomplete') {
          throw new ApplicationDeletionError('deletion_not_retryable', 409, `${application.name} is being deleted right now.`);
        }
        const confirmed = new Map(open.plan.environments.map(environment => [environment.id, new Set(environment.items.map(item => item.id))]));
        // What was confirmed is the reach of the account that asked for the deletion. An account that
        // reaches more continues that run as it was confirmed: what the run left out is not "new".
        const outOfScope = [...new Set([...hidden, ...(open.plan.outOfScopeCloudTargetIds ?? [])])];
        const current = await loadScope(client, organizationId, applicationId, { lock: true, hidden: outOfScope });
        const changed = current.some(environment => {
          const items = confirmed.get(environment.id);
          return !items || itemsOf(environment).some(item => !items.has(item.id));
        });
        if (changed) {
          throw new ApplicationDeletionError('preview_changed', 409,
            `${application.name} has something new since you confirmed. Cancel this deletion, then delete the application again to review the list.`);
        }
        // A resource added from Google Cloud that Google did not delete is tried again.
        for (const item of open.plan.environments.flatMap(environment => environment.items)) {
          if (item.adopted && item.state === 'failed') Object.assign(item, { state: 'waiting', reason: null });
        }
        const { rows: [row] } = await client.query<DeletionRow>(`UPDATE application_deletions
          SET status = 'running', attempt = attempt + 1, error_message = NULL, plan = $3, updated_at = clock_timestamp()
          WHERE organization_id = $1 AND id = $2 RETURNING ${deletionColumns}`, [organizationId, open.id, JSON.stringify(open.plan)]);
        await appendAudit(client, {
          organizationId, applicationId, actor: actorName, action: 'application_deletion_retried', outcome: 'queued',
          details: { deletionId: open.id, name: application.name, attempt: row.attempt },
        });
        await enqueueOnce(boss, { organizationId, deletionId: open.id }, client);
        return toRun(row);
      }, requestQueue(applicationId));
    },

    /**
     * Stops the remaining work. Environments not started yet are left alone; one that Soldeck is
     * deleting in Google Cloud right now finishes, and so does a resource added from Google Cloud
     * whose delete Google already has. Records stay for everything that remains.
     */
    async cancel(applicationId: string): Promise<ApplicationDeletionRun> {
      return transaction(pool, async client => {
        const application = await findApplication(client, organizationId, applicationId, hidden, true);
        const open = await findVisibleOpenDeletion(client, applicationId, true);
        if (!open) throw new ApplicationDeletionError('deletion_not_found', 404, `${application.name} has no deletion to cancel.`);
        const plan = open.plan;
        const stopped = 'Cancelled with the deletion of the application. Nothing was deleted.';
        for (const environment of plan.environments) {
          if (environment.recordsRemoved || !environment.teardownId) continue;
          // A teardown that has not started is withdrawn. One that is running finishes on its own.
          const withdrawn = await client.query(`UPDATE environment_teardowns
            SET status = 'failed', error_message = $3, completed_at = clock_timestamp()
            WHERE organization_id = $1 AND id = $2 AND status = 'planning'
              AND (worker_lease_expires_at IS NULL OR worker_lease_expires_at <= clock_timestamp())`,
          [organizationId, environment.teardownId, stopped]);
          if (withdrawn.rowCount) {
            environment.state = 'waiting';
            for (const item of environment.items) if (item.state === 'deleting') item.state = 'waiting';
          }
        }
        const { rows: [row] } = await client.query<DeletionRow>(`UPDATE application_deletions
          SET status = 'cancelled', plan = $3, completed_at = clock_timestamp(), updated_at = clock_timestamp(),
              worker_lease_token = NULL, worker_lease_expires_at = NULL
          WHERE organization_id = $1 AND id = $2 RETURNING ${deletionColumns}`, [organizationId, open.id, JSON.stringify(plan)]);
        const run = toRun(row);
        await appendAudit(client, {
          organizationId, applicationId, actor: actorName, action: 'application_deletion_cancelled', outcome: 'cancelled',
          details: {
            deletionId: open.id, name: application.name, summary: run.summary,
            environments: run.environments.map(environment => ({
              name: environment.name, projectId: environment.projectId, recordsRemoved: environment.recordsRemoved,
              resources: itemOutcomes(environment),
            })),
          },
        });
        return run;
      });
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The worker
// ---------------------------------------------------------------------------------------------

interface TeardownState {
  status: string;
  errorMessage: string | null;
  recoveryReason: string | null;
  leased: boolean;
}

class EnvironmentChanged extends Error {}
/** The run was cancelled while a step was at work: the step changes nothing more. */
class RunEnded extends Error {}

function failureReason(error: unknown, fallback: string): string {
  if (isOverrideRequiredError(error)) return error.warnings.map(warning => warning.message).join(' ');
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * One step of a run: looks at every Environment, moves each one as far as it can go, and saves
 * what it found. Returns `working` while a teardown is still running (the caller comes back),
 * `settled` once the run completed or stopped, `busy` when another step holds the run.
 */
export async function advanceApplicationDeletion(pool: Pool, boss: PgBoss, auditPort: CloudAuditPort,
  deletionPort: GoogleResourceDeletionPort, organizationId: string, deletionId: string): Promise<'working' | 'settled' | 'busy'> {
  const token = randomUUID();
  const { rows: [run] } = await pool.query<DeletionRow>(`UPDATE application_deletions
    SET worker_lease_token = $3, worker_lease_expires_at = clock_timestamp() + interval '10 minutes'
    WHERE organization_id = $1 AND id = $2 AND status = 'running'
      AND (worker_lease_expires_at IS NULL OR worker_lease_expires_at <= clock_timestamp())
    RETURNING ${deletionColumns}`, [organizationId, deletionId, token]);
  if (!run) {
    const { rowCount } = await pool.query(`SELECT 1 FROM application_deletions
      WHERE organization_id = $1 AND id = $2 AND status = 'running'`, [organizationId, deletionId]);
    return rowCount ? 'busy' : 'settled';
  }
  const plan = run.plan;
  const actor: ActorContext = { organizationId, actor: run.requestedBy };
  const teardowns = cloudAuditsAndTeardown(pool, boss, actor);
  const overrides = new Set([...run.confirmedOverrides, TEARDOWN_LEAVES_ADDED_SERVICES]);

  /** Saves the plan. With `settle`, also ends the run. Fails when the run was cancelled meanwhile. */
  async function save(db: Pool | PoolClient, settle?: { status: 'incomplete' | 'completed'; errorMessage: string | null }) {
    const saved = await db.query(`UPDATE application_deletions
      SET plan = $4, updated_at = clock_timestamp(),
          status = coalesce($5, status), error_message = CASE WHEN $5 IS NULL THEN error_message ELSE $6 END,
          completed_at = CASE WHEN $5 = 'completed' THEN clock_timestamp() ELSE completed_at END,
          worker_lease_token = NULL, worker_lease_expires_at = NULL
      WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $3 AND status = 'running'`,
    [organizationId, deletionId, token, JSON.stringify(plan), settle?.status ?? null, settle?.errorMessage ?? null]);
    return Boolean(saved.rowCount);
  }

  async function teardownState(teardownId: string): Promise<TeardownState | null> {
    const { rows: [state] } = await pool.query<TeardownState>(`SELECT status, error_message AS "errorMessage",
        recovery_reason AS "recoveryReason",
        coalesce(worker_lease_expires_at > clock_timestamp(), false) AS leased
      FROM environment_teardowns WHERE organization_id = $1 AND id = $2`, [organizationId, teardownId]);
    return state ?? null;
  }

  /** Saves the plan in the middle of a step and keeps the step's hold on the run. False once the run was cancelled. */
  async function checkpoint() {
    const saved = await pool.query(`UPDATE application_deletions
      SET plan = $4, updated_at = clock_timestamp(), worker_lease_expires_at = clock_timestamp() + interval '15 minutes'
      WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $3 AND status = 'running'`,
    [organizationId, deletionId, token, JSON.stringify(plan)]);
    return Boolean(saved.rowCount);
  }

  /**
   * Deletes what was added from Google Cloud in one Environment, one resource at a time, as the
   * signed-in account, and releases Soldeck's record of each one Google deleted. A resource Google
   * did not delete keeps its record and carries Google's reason; Retry tries it again. Returns
   * `cancelled` when the run was cancelled meanwhile, and `handBack` after one resource Google was
   * asked to delete: a step waits on Google for at most one deletion, so it always ends well within
   * its job's time limit (queue-limits.ts), and the next step goes on with the next resource.
   */
  async function deleteAddedResources(environment: StoredEnvironment): Promise<'done' | 'handBack' | 'cancelled'> {
    for (const [index, item] of environment.items.entries()) {
      if (!item.adopted || item.state === 'deleted' || item.state === 'failed') continue;
      const { rows: [live] } = await pool.query<{ projectId: string; region: string; nativeName: string }>(`SELECT
          mr.adoption #>> '{identity,projectId}' AS "projectId", mr.adoption #>> '{identity,region}' AS region,
          mr.adoption #>> '{identity,nativeName}' AS "nativeName"
        FROM managed_resources mr
        WHERE mr.organization_id = $1 AND mr.environment_id = $2 AND mr.id = $3 AND mr.resource_type = 'service' AND ${LIVE_ADOPTED}`,
      [organizationId, environment.id, item.id]);
      // No attached record left: an earlier step already deleted it and released the record.
      if (live) {
        item.state = 'deleting';
        item.reason = null;
        if (!await checkpoint()) return 'cancelled';
        try {
          await deletionPort.deleteResourceInGoogleAsUser({ ...live, resourceType: 'service' });
        } catch (error) {
          item.state = 'failed';
          // Google's reason in plain words; anything else is not shown raw.
          item.reason = error instanceof GoogleResourceDeletionError ? error.message
            : `Soldeck could not delete ${item.name} from Google Cloud. Check it in Google Cloud, then retry.`;
        }
        if (item.state !== 'failed') {
          await pool.query(`UPDATE managed_resources mr SET released_at = clock_timestamp(), updated_at = clock_timestamp()
            WHERE mr.organization_id = $1 AND mr.environment_id = $2 AND mr.id = $3 AND ${LIVE_ADOPTED}`,
          [organizationId, environment.id, item.id]);
        }
      }
      if (item.state !== 'failed') Object.assign(item, { state: 'deleted', reason: null });
      if (await checkpoint()) {
        if (live) return 'handBack';
        continue;
      }
      // Cancelled while Google was at work on this one: the cancelled run still says what became of it.
      await pool.query(`UPDATE application_deletions SET plan = jsonb_set(plan, $3::text[], $4::jsonb), updated_at = clock_timestamp()
        WHERE organization_id = $1 AND id = $2 AND plan #>> ($3::text[] || '{id}') = $5`,
      [organizationId, deletionId, ['environments', String(plan.environments.indexOf(environment)), 'items', String(index)],
        JSON.stringify(item), item.id]);
      return 'cancelled';
    }
    return 'done';
  }

  /** Which of the Environment's own resources Soldeck still has a record of (still in Google Cloud). */
  async function remainingResourceIds(environmentId: string) {
    const { rows } = await pool.query<{ id: string }>(`SELECT mr.id FROM managed_resources mr
      WHERE mr.organization_id = $1 AND mr.environment_id = $2 AND ${LIVE_MANAGED}`, [organizationId, environmentId]);
    return new Set(rows.map(row => row.id));
  }

  function markItems(environment: StoredEnvironment, remaining: ReadonlySet<string>, pending: 'waiting' | 'deleting' | 'failed', reason: string | null) {
    for (const item of environment.items) {
      if (item.adopted) continue;
      const gone = !remaining.has(item.id.replace(/:schedule$/, ''));
      item.state = gone ? 'deleted' : pending;
      item.reason = gone || pending !== 'failed' ? null : reason;
    }
  }

  async function fail(environment: StoredEnvironment, reason: string) {
    const first = environment.state !== 'failed' || environment.reason !== reason;
    environment.state = 'failed';
    environment.reason = reason;
    markItems(environment, await remainingResourceIds(environment.id), 'failed', reason);
    if (!first) return;
    await appendAudit(pool, {
      organizationId, applicationId: run.applicationId, environmentId: environment.id, cloudTargetId: environment.cloudTargetId,
      actor: 'application deletion worker', action: 'application_deletion_environment', outcome: 'failed',
      details: {
        deletionId, applicationName: run.applicationName, environment: environment.name, projectId: environment.projectId,
        reason, resources: itemOutcomes(environment),
      },
    });
  }

  /** Starts the teardown again for an Environment that failed in an earlier attempt. */
  async function restart(environment: StoredEnvironment, state: TeardownState | null) {
    environment.attempt = run.attempt;
    try {
      if (state?.status === 'recovery_required' && environment.teardownId) {
        await teardowns.reconcileEnvironmentTeardown(environment.teardownId, {
          action: 'replan', confirmationText: environment.name, confirmOverrides: overrides,
        });
      } else {
        const teardown = await teardowns.requestTeardown(environment.id,
          run.databaseBackup ? { databaseBackup: run.databaseBackup } : undefined, overrides,
          { recordOverrides: [...run.confirmedOverrides.filter(code => code === 'protected_environment'), APPLICATION_DELETION_APPROVAL] });
        environment.teardownId = teardown.id;
      }
      environment.state = 'waiting';
      environment.reason = null;
      markItems(environment, await remainingResourceIds(environment.id), 'waiting', null);
      return true;
    } catch (error) {
      await fail(environment, failureReason(error, `The deletion of ${environment.name} could not be started again.`));
      return false;
    }
  }

  /** After the teardown: clears what it leaves in the records bucket, then removes Soldeck's records. */
  async function finish(environment: StoredEnvironment) {
    const { rows: [target] } = await pool.query<{ region: string }>(`SELECT default_region AS region FROM cloud_targets
      WHERE organization_id = $1 AND id = $2`, [organizationId, environment.cloudTargetId]);
    const cleanup = await auditPort.cleanupEnvironmentArtifacts({
      organizationId, environmentId: environment.id, environmentName: environment.name,
      cloudTargetId: environment.cloudTargetId, projectId: environment.projectId, region: target?.region ?? '',
      images: [], sourceArchives: [], referencedImageDigests: [],
      // The Environment's record goes too, so the records of services added from Google Cloud go with it.
      stateObjects: buildTeardownStateObjectsTarget(
        { organizationId, environmentId: environment.id, projectId: environment.projectId }, { adoptedServices: true }),
    });
    const leftover = cleanup.leftoverItems.find(item => item.billable);
    if (leftover) {
      await fail(environment, leftover.notes ?? `Soldeck's records of ${environment.name} could not be removed from the project's records bucket.`);
      return;
    }
    try {
      await transaction(pool, async client => {
        const { rowCount } = await client.query(`SELECT 1 FROM environments WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
          [organizationId, environment.id]);
        if (rowCount) {
          const work = await findEnvironmentBlockingWork(client, organizationId, [environment.id]);
          const created = await client.query(`SELECT 1 FROM managed_resources mr
            WHERE mr.organization_id = $1 AND mr.environment_id = $2 AND ${LIVE_MANAGED} LIMIT 1`, [organizationId, environment.id]);
          if (work === 'active' || work === 'ownership' || created.rowCount) {
            throw new EnvironmentChanged(`Something new was started in ${environment.name} while it was being deleted. `
              + 'Cancel this deletion, then delete the application again to review the list.');
          }
          await removeEnvironmentRecords(client, organizationId, [environment.id]);
        }
        environment.state = 'deleted';
        environment.reason = null;
        environment.recordsRemoved = true;
        markItems(environment, new Set(), 'deleting', null);
        await appendAudit(client, {
          organizationId, applicationId: run.applicationId, environmentId: environment.id, cloudTargetId: environment.cloudTargetId,
          actor: 'application deletion worker', action: 'application_deletion_environment', outcome: 'succeeded',
          details: {
            deletionId, applicationName: run.applicationName, environment: environment.name, projectId: environment.projectId,
            teardownId: environment.teardownId, resources: itemOutcomes(environment),
          },
        });
      });
    } catch (error) {
      const blocked = (error as { code?: string }).code === '23503'
        ? `${environment.name} still has history that keeps its record from being removed.` : null;
      if (!blocked && !(error instanceof EnvironmentChanged)) throw error;
      environment.recordsRemoved = false;
      await fail(environment, blocked ?? (error as Error).message);
    }
  }

  let working = false;
  for (const environment of plan.environments) {
    if (environment.recordsRemoved || !environment.hasCloudResources) continue;
    const added = await deleteAddedResources(environment);
    if (added === 'cancelled') return 'settled';
    if (added === 'handBack') {
      working = true;
      break;
    }
    const notDeleted = environment.items.filter(item => item.adopted && item.state === 'failed');
    let state = environment.teardownId ? await teardownState(environment.teardownId) : null;
    const stopped = !state || state.status === 'failed' || state.status === 'recovery_required';
    if (stopped && environment.attempt < run.attempt) {
      if (!await restart(environment, state)) continue;
      state = environment.teardownId ? await teardownState(environment.teardownId) : null;
    }
    if (!state) {
      await fail(environment, `The deletion of ${environment.name} did not start.`);
    } else if (state.status === 'destroyed') {
      // The Environment's record stays while something that was added to it is still in Google Cloud.
      if (notDeleted.length) {
        await fail(environment, `${list(notDeleted.map(item => item.name))} could not be deleted from Google Cloud. ${notDeleted[0]!.reason ?? ''}`.trim());
      } else {
        await finish(environment);
      }
    } else if (state.status === 'failed' || state.status === 'recovery_required') {
      await fail(environment, state.errorMessage ?? state.recoveryReason
        ?? `Not everything in ${environment.name} could be deleted from Google Cloud.`);
    } else if (state.status === 'awaiting_confirmation') {
      // Only a teardown started before deleting the application approved it waits here.
      await fail(environment, `The teardown of ${environment.name} waits for approval. Approve it in Activity, then retry.`);
    } else {
      working = true;
      const started = state.status !== 'planning' || state.leased;
      environment.state = started ? 'deleting' : 'waiting';
      environment.reason = null;
      // Once the teardown is checking what is left, the resources themselves are gone.
      markItems(environment, state.status === 'auditing' ? new Set() : await remainingResourceIds(environment.id),
        started ? 'deleting' : 'waiting', null);
    }
  }

  if (working) return await save(pool) ? 'working' : 'settled';

  const failed = plan.environments.filter(environment => environment.state === 'failed');
  if (!failed.length) {
    // Every Environment with something in Google Cloud is gone: remove the remaining planned
    // records, and remove the Application itself only if no Environment is left in it.
    const done = await transaction(pool, async client => {
      const { rowCount: exists } = await client.query(`SELECT 1 FROM applications WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [organizationId, run.applicationId]);
      // Environments in projects the account that asked could not see are not this run's: it
      // leaves them alone. Anything else that is not in the plan was added since it was confirmed.
      const current = exists
        ? await loadScope(client, organizationId, run.applicationId, { lock: true, hidden: plan.outOfScopeCloudTargetIds })
        : [];
      const planned = new Map(plan.environments.map(environment => [environment.id, environment]));
      const added = current.filter(environment => !planned.has(environment.id) || environment.hasCloudResources);
      if (added.length || (current.length && await findEnvironmentBlockingWork(client, organizationId, current.map(environment => environment.id)))) {
        return false;
      }
      await removeEnvironmentRecords(client, organizationId, current.map(environment => environment.id));
      if (exists) await removeApplicationIfEmpty(client, organizationId, run.applicationId);
      for (const environment of plan.environments) {
        environment.state = 'deleted';
        environment.recordsRemoved = true;
      }
      if (!await save(client, { status: 'completed', errorMessage: null })) throw new RunEnded();
      const view = toRun({ ...run, plan, status: 'completed' });
      await appendAudit(client, {
        organizationId, applicationId: run.applicationId, actor: 'application deletion worker',
        action: 'application_deletion_completed', outcome: 'succeeded',
        details: {
          deletionId, name: run.applicationName, requestedBy: run.requestedBy, summary: view.summary,
          environments: view.environments.map(environment => ({
            name: environment.name, projectId: environment.projectId, resources: itemOutcomes(environment),
          })),
          ...(view.retainedBackups.length ? { retainedFinalBackups: view.retainedBackups } : {}),
        },
      });
      return true;
    }).catch(error => {
      if (error instanceof RunEnded) return true;
      throw error;
    });
    if (done) return 'settled';
  }

  const errorMessage = failed.length
    ? `${plural(failed.length, 'environment')} could not be deleted: ${list(failed.map(environment => environment.name))}.`
    : `${run.applicationName} has something new since you confirmed. Cancel this deletion, then delete the application again to review the list.`;
  if (await save(pool, { status: 'incomplete', errorMessage })) {
    const view = toRun({ ...run, plan, status: 'incomplete', errorMessage });
    await appendAudit(pool, {
      organizationId, applicationId: run.applicationId, actor: 'application deletion worker',
      action: 'application_deletion_incomplete', outcome: 'failed',
      details: {
        deletionId, name: run.applicationName, requestedBy: run.requestedBy, errorMessage, summary: view.summary,
        environments: view.environments.map(environment => ({
          name: environment.name, projectId: environment.projectId, state: environment.state,
          ...(environment.reason ? { reason: environment.reason } : {}), resources: itemOutcomes(environment),
        })),
        ...(view.retainedBackups.length ? { retainedFinalBackups: view.retainedBackups } : {}),
      },
    });
  }
  return 'settled';
}

export interface ApplicationDeletionWorkerOptions {
  /** Seconds between two looks at a run whose teardowns are still running. Default 3. */
  pollSeconds?: number;
  /** Unexpected failures in a row after which a run stops as incomplete instead of trying forever. Default 10. */
  maxUnexpectedFailures?: number;
}

/** Shown on a run that stopped because Soldeck itself kept failing (not Google). Retry continues it. */
export const APPLICATION_DELETION_STUCK_MESSAGE =
  'Soldeck could not continue this deletion because of an unexpected problem. Nothing else was deleted. Try again.';

/**
 * Advances Application deletions. Registered on the worker's queue like every other worker, so it
 * obeys the sign-in gate (`gateBackgroundWork`): while nobody is signed in, runs wait.
 *
 * Each deletion has one job. A step that has to come back later puts that same job back with a
 * later start, as the sign-in gate does, instead of queueing a new one; a job that was running when
 * the worker stopped is retried by the queue. At start, only a running deletion with no job at all
 * gets one. A second job left by an older version ends as soon as it meets the first.
 */
export async function runApplicationDeletionWorker(pool: Pool, boss: PgBoss, auditPort: CloudAuditPort,
  deletionPort: GoogleResourceDeletionPort, options: ApplicationDeletionWorkerOptions = {}) {
  await ensureApplicationDeletionQueue(boss);
  const pollSeconds = options.pollSeconds ?? 3;
  const maxUnexpectedFailures = options.maxUnexpectedFailures ?? 10;
  const unexpectedFailures = new Map<string, number>();
  const workerId = await boss.work<ApplicationDeletionJob>(APPLICATION_DELETION_QUEUE, { pollingIntervalSeconds: 1 }, async ([job]) => {
    const { organizationId, deletionId } = job.data;
    let outcome: 'working' | 'settled' | 'busy';
    try {
      outcome = await advanceApplicationDeletion(pool, boss, auditPort, deletionPort, organizationId, deletionId);
      unexpectedFailures.delete(deletionId);
    } catch (error) {
      const failures = (unexpectedFailures.get(deletionId) ?? 0) + 1;
      if (failures >= maxUnexpectedFailures) {
        // Not Google's answer but Soldeck's own failure, again and again: stop and say so, so the
        // user gets Retry and Cancel instead of a run that looks busy forever.
        unexpectedFailures.delete(deletionId);
        console.error(`Application deletion ${deletionId} kept failing and was stopped as incomplete.`,
          error instanceof Error ? error.message : '');
        await pool.query(`UPDATE application_deletions
          SET status = 'incomplete', error_message = $3, updated_at = clock_timestamp(),
              worker_lease_token = NULL, worker_lease_expires_at = NULL
          WHERE organization_id = $1 AND id = $2 AND status = 'running'`,
        [organizationId, deletionId, APPLICATION_DELETION_STUCK_MESSAGE]);
        outcome = 'settled';
      } else {
        unexpectedFailures.set(deletionId, failures);
        // The run stays as it is and is looked at again: a step is safe to repeat.
        console.error(`Application deletion ${deletionId} hit a problem and will be tried again.`,
          error instanceof Error ? error.message : '');
        await pool.query(`UPDATE application_deletions SET worker_lease_token = NULL, worker_lease_expires_at = NULL
          WHERE organization_id = $1 AND id = $2 AND status = 'running'`, [organizationId, deletionId]);
        outcome = 'working';
      }
    }
    if (outcome === 'settled') return;
    // Still running: this job comes back later, unless another job of the same deletion carries it.
    // After a step of its own, only a waiting job counts (one that is running now is busy and ends);
    // when another step holds the run, a running one counts too. This relies on one handler at a time
    // (the worker's default): two "busy" jobs running at the same moment would each count the other
    // and both end, leaving the run with no job until the next worker start.
    const others = outcome === 'working' ? ['created', 'retry'] : ['created', 'retry', 'active'];
    if (await otherJobExists(boss, deletionId, others, job.id)) return;
    await putBackJobs(pool, APPLICATION_DELETION_QUEUE, [job.id], pollSeconds);
  });
  for (const row of await deletionsWithoutJob(pool)) await enqueue(boss, row);
  return { workerId };
}
