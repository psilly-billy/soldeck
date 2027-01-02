import { migrateDatabaseBackupDelete } from './migrations/044-database-backup-delete';
import { migrateProjectStateBuckets } from './migrations/045-project-state-buckets';
import { migrateOperationActors } from './migrations/046-operation-actors';
import { migrateInstallId } from './migrations/047-install-id';
import { migrateDatabaseDeletionChoice } from './migrations/048-database-deletion-choice';
import { migrateGoogleSession } from './migrations/049-google-session';
import { migrateInstallConflictOverride } from './migrations/050-install-conflict-override';
import { migrateConfirmedOverrides } from './migrations/051-confirmed-overrides';
import { migrateExternalResourceDelete } from './migrations/052-external-resource-delete';
import { migrateApplicationDeletions } from './migrations/053-application-deletions';
import { migrateExternalSchedules } from './migrations/054-external-schedules';
import { migrateProjectDeletion } from './migrations/055-project-deletion';
import { migrateGitHubConnections } from './migrations/056-github-connections';
import { migrateReviewChanges } from './migrations/057-review-changes';
import { migrateDiscardWaitingChanges } from './migrations/058-discard-waiting-changes';
import { migrateImageCleanup } from './migrations/059-image-cleanup';
import { migrateEnvironmentRecordsCopies } from './migrations/060-environment-records-copies';
import { migrateProjectCreations } from './migrations/061-project-creations';
import { migrateAttemptedSpecs } from './migrations/062-attempted-specs';
import { migrateInstallSettings } from './migrations/063-install-settings';
import { migrateStructuralChangeLeases } from './migrations/064-structural-change-leases';
import { migrateAgentProposals } from './migrations/065-agent-proposals';
import { migrateAgentProposalKinds } from './migrations/066-agent-proposal-kinds';
import { migrateManagedTopics } from './migrations/067-managed-topics';
import { migrateBillingBudgetAccess } from './migrations/068-billing-budget-access';
import { migrateManagedAlerts } from './migrations/069-managed-alerts';
import { ensureImageCleanupQueue } from './image-cleanup';
import type { BackgroundWorkGate } from './background-work';
import { ensureInstallIdentity } from './install-identity';
import { migrateSavedPlanTeardown } from './migrations/043-saved-plan-teardown';
import { migrateHardeningPr3 } from './migrations/042-hardening-pr3';
import { migrateBucketOperations } from './migrations/036-bucket-operations';
import { migrateHardeningPr2 } from './migrations/041-hardening-pr2';
import { migrateJobRunIdempotency } from './migrations/040-job-run-idempotency';
import { migrateBlueprints } from './migrations/039-blueprints';
import { migrateIamCapabilities } from './migrations/038-iam-capabilities';
import { migrateBillingCost } from './migrations/037-billing-cost';
import { lockBucketProject } from './buckets';
import { queuedBehindChanges, requestTransaction, waitBrieflyForLocks } from './change-queue';
import { CONNECTION_CHECK_QUEUE, markDeletedOutside, projectManagedSummary } from './project-deletion';
import {
  DisconnectConfirmationRequired, disconnectMessage, InvalidDisconnectRequest,
  type ManagedResourceCount, type ProjectDisconnectPreview,
} from '../../core/src/project-disconnect';
import { isUuid } from '../../core/src/applications';
import { hiddenTargetsOf, type ProjectReachProbe } from './project-reach';
import { applications } from './applications';
import { EnvironmentConflict } from '../../core/src/applications';
import type { GoogleProjectLifecycle } from '../../core/src/project-deletion';
import { auditLogExplorer } from './audit-log';
export { buckets } from './buckets';
import { migrateWorkerHeartbeats } from './migrations/035-worker-heartbeats';
import { migrateScheduledDriftReview } from './migrations/034-scheduled-drift-review';
import { migrateServiceAdoption } from './migrations/033-service-adoption';
import { migrateMigrationRecoveryCorrelation } from './migrations/024-migration-recovery-correlation';
import { migrateGitWebhookDelivery } from './migrations/025-git-webhook-delivery';
import { migrateGitHubAppInstallations } from './migrations/026-github-app-installations';
import { migrateGitHubAppBuildSource } from './migrations/027-github-app-build-source';
import { migrateDeploymentRolloutOutcome } from './migrations/023-deployment-rollout-outcome';
import { migrateProtectedDeploymentBuildIntent } from './migrations/021-protected-deployment-build-intent';
import { migrateServiceCandidateRollout } from './migrations/020-service-candidate-rollout';
import { migrateServiceTrafficControl } from './migrations/019-service-traffic-control';
import { migrateDeploymentMigrationBackfill } from './migrations/018-deployment-migration-backfill';
import { migrateDeploymentDurability } from './migrations/017-deployment-durability';
import { migrateDatabaseHardening } from './migrations/016-database-hardening';
import { migrateDatabaseAdminMetadata } from './migrations/015-database-admin-metadata';
import { migrateDatabaseReplicaOperations } from './migrations/014-database-replica-operations';
import { migrateOperationTransferGrants } from './migrations/013-operation-transfer-grants';
import { migrateDatabaseAdminMutations } from './migrations/012-database-admin-mutations';
import { randomUUID } from 'node:crypto';
import { Pool, type PoolClient, type PoolConfig } from 'pg';
import { PgBoss } from 'pg-boss';
import {
  CloudTargetConflict, CloudTargetNotFound, parseCloudTarget,
  type ActorContext, type CloudExecutionPort, type CloudTarget, type VerificationResult,
} from '@soldeck/core';
import { upsertProjectAccess } from './account-access';
import { foundationMigration } from './migration';
import { migrateApplications } from './migrations/002-applications-environments';
import { migrateExternalResources } from './migrations/003-external-resources';
import { migrateManagedResources } from './migrations/004-managed-services-and-plans';
import { migrateAuditsAndTeardowns } from './migrations/005-audits-and-teardowns';
import { migrateDeployments } from './migrations/006-deployments';
import { migrateGitBranchPolling } from './migrations/029-git-branch-polling';
import { migrateProjectArchitecture } from './migrations/030-project-architecture';
import { migratePollingMetadataRepair } from './migrations/031-polling-metadata-repair';
export { DATABASE_SCHEMA_VERSION } from './schema-version';
import { assertDatabaseSupported } from './schema-guard';
export { UnsupportedDatabaseError } from './schema-guard';
import { localDatabaseUrl } from './local-database-url';
export { databaseUrlFromEnv, DEFAULT_LOCAL_DB_PORT, localDatabasePort, localDatabaseUrl, parsePort } from './local-database-url';
export * from './worker-heartbeats';
import { migrateGitHubDeploy } from './migrations/028-github-deploy';
import { migrateOperations } from './migrations/007-day2-operations';
import { migrateDatabaseOperationTypes } from './migrations/009-database-operation-types';
import { migrateDatabaseBackupProvenance } from './migrations/010-database-backup-provenance';
import { migrateOperationProviderHandles } from './migrations/011-operation-provider-handles';
import { migrateDiscoveryRuns } from './migrations/032-discovery-runs';
import { enqueueDiscoveryRun, ensureDiscoveryQueue } from './external-resources';
import { ensureStructuralQueue } from './managed-resources';
import { ensureAuditTeardownQueues } from './audit-teardown';
import { ensureDeploymentQueue } from './deployments';
import { ensureOperationsQueue } from './operations';
import { ensureOwnershipQueue } from './resource-adoption';

export const DEFAULT_ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';
/** The local Compose database (port from SOLDECK_DB_PORT, default 5439). Read once at module load. */
export const LOCAL_DATABASE_URL = localDatabaseUrl();
const queue = CONNECTION_CHECK_QUEUE;
const columns = `id, organization_id AS "organizationId", project_id AS "projectId",
  display_name AS "displayName", default_region AS "defaultRegion", status, diagnostics`;
const columnsWithVerification = `${columns}, verification_id AS "verificationId"`;

interface CloudTargetRow extends CloudTarget {
  verificationId: string | null;
}

const terminalFailedJobStates = new Set(['failed', 'cancelled', 'expired']);
const exhaustedDiagnostics = ['Verification job failed after retries. Try verifying again.'];

async function isVerificationJobTerminated(boss: PgBoss, verificationId: string | null): Promise<boolean> {
  if (!verificationId) return true;
  const job = await boss.getJobById(queue, verificationId);
  return !job || terminalFailedJobStates.has(job.state);
}

async function reconcileStuckVerification(
  client: PoolClient,
  boss: PgBoss,
  target: CloudTargetRow,
): Promise<CloudTarget> {
  if (target.status !== 'verifying') {
    const { verificationId: _unused, ...clean } = target;
    return clean;
  }
  const terminated = await isVerificationJobTerminated(boss, target.verificationId);
  if (!terminated) {
    const { verificationId: _unused, ...clean } = target;
    return clean;
  }
  const update = await client.query<CloudTarget>(
    `UPDATE cloud_targets SET status = 'failed', diagnostics = $4, verification_id = NULL
     WHERE organization_id = $1 AND id = $2 AND verification_id IS NOT DISTINCT FROM $3 AND disconnected_at IS NULL
     RETURNING ${columns}`,
    [target.organizationId, target.id, target.verificationId, exhaustedDiagnostics],
  );
  if (update.rows[0]) {
    await appendAudit(client, update.rows[0], 'verification reconciler', 'verified', 'failed', {
      verificationId: target.verificationId,
      status: 'failed',
      diagnostics: exhaustedDiagnostics,
    });
    return update.rows[0];
  }
  const { verificationId: _unused, ...clean } = target;
  return clean;
}

/**
 * A read-only connection check: can the signed-in Google account reach the project, and
 * what can it do there. Nothing is set up.
 */
interface VerificationJob {
  organizationId: string;
  targetId: string;
  verificationId: string;
}

/** The error says PostgreSQL cannot be reached: it is not running, is restarting, or the connection dropped. */
export function isDatabaseUnreachable(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  if (typeof code === 'string' && (/^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|EPIPE|57P0[123])$/.test(code) || code.startsWith('08'))) return true;
  return typeof message === 'string' && /Connection terminated|timeout exceeded when trying to connect/i.test(message);
}

/**
 * What the web app and the worker print while their database cannot be reached: one line when it goes, one when
 * it is back (a pool connects again), instead of a line for every failed query of the queues. Other errors are
 * printed as before.
 */
export function databaseReachabilityLog(log: (line: string) => void = line => console.error(line), now: () => number = Date.now) {
  let goneSince: number | null = null;
  return {
    error(error: unknown, otherwise: string) {
      if (!isDatabaseUnreachable(error)) return log(otherwise);
      if (goneSince !== null) return;
      goneSince = now();
      log("Soldeck's database cannot be reached. Queued work waits until it is back. Check that Docker is running; "
        + 'if the database does not come back, stop Soldeck (Ctrl-C) and run pnpm start again: it starts the database container.');
    },
    reached() {
      if (goneSince === null) return;
      log(`Soldeck's database can be reached again (it could not be reached for ${Math.round((now() - goneSince) / 1000)} s).`);
      goneSince = null;
    },
  };
}

// One per process: the web app's build can load this module more than once.
const reachability = ((globalThis as { __soldeckDatabaseReachability?: ReturnType<typeof databaseReachabilityLog> })
  .__soldeckDatabaseReachability ??= databaseReachabilityLog());

export function createDatabase(connectionString: string, options?: Omit<PoolConfig, 'connectionString'>) {
  const pool = new Pool({ ...options, connectionString });
  pool.on('error', error => reachability.error(error, 'PostgreSQL connection error'));
  pool.on('connect', () => reachability.reached());
  return pool;
}

async function transaction<T>(pool: Pool, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let rollbackFailed = false;
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      rollbackFailed = true;
    }
    throw error;
  } finally {
    client.release(rollbackFailed);
  }
}

export async function migrate(pool: Pool) {
  await transaction(pool, async client => {
    await client.query('SELECT pg_advisory_xact_lock(64532001)');
    // A database from a newer Soldeck, or one Soldeck never set up: stop before changing anything.
    await assertDatabaseSupported(client);
    await client.query('CREATE TABLE IF NOT EXISTS soldeck_migrations (version integer PRIMARY KEY)');
    const applied = await client.query('SELECT version FROM soldeck_migrations WHERE version = 1');
    if (!applied.rowCount) {
      await client.query(foundationMigration);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (1)');
    }
    await client.query('INSERT INTO organizations (id, name) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [DEFAULT_ORGANIZATION_ID, 'Default Organization']);
  });
  await migrateApplications(pool);
  await migrateExternalResources(pool);
  await migrateManagedResources(pool);
  await migrateAuditsAndTeardowns(pool);
  await migrateDeployments(pool);
  await migrateOperations(pool);
  await migrateDatabaseOperationTypes(pool);
  await migrateDatabaseBackupProvenance(pool);
  await migrateOperationProviderHandles(pool);
  await migrateDatabaseAdminMutations(pool);
  await migrateOperationTransferGrants(pool);
  await migrateDatabaseReplicaOperations(pool);
  await migrateDatabaseAdminMetadata(pool);
  await migrateDatabaseHardening(pool);
  await migrateDeploymentDurability(pool);
  await migrateDeploymentMigrationBackfill(pool);
  await migrateServiceTrafficControl(pool);
  await migrateServiceCandidateRollout(pool);
  await migrateProtectedDeploymentBuildIntent(pool);
  await migrateDeploymentRolloutOutcome(pool);
  await migrateMigrationRecoveryCorrelation(pool);
  await migrateGitWebhookDelivery(pool);
  await migrateGitHubAppInstallations(pool);
  await migrateGitHubAppBuildSource(pool);
  await migrateGitHubDeploy(pool);
  await migrateGitBranchPolling(pool);
  await migrateProjectArchitecture(pool);
  await migratePollingMetadataRepair(pool);
  await migrateDiscoveryRuns(pool);
  await migrateServiceAdoption(pool);
  await migrateScheduledDriftReview(pool);
  await migrateWorkerHeartbeats(pool);
  await migrateBucketOperations(pool);
  await migrateBillingCost(pool);
  await migrateIamCapabilities(pool);
  await migrateBlueprints(pool);
  await migrateJobRunIdempotency(pool);
  await migrateHardeningPr2(pool);
  await migrateHardeningPr3(pool);
  await migrateSavedPlanTeardown(pool);
  await migrateDatabaseBackupDelete(pool);
  await migrateProjectStateBuckets(pool);
  await migrateOperationActors(pool);
  await migrateInstallId(pool);
  await migrateDatabaseDeletionChoice(pool);
  await migrateGoogleSession(pool);
  await migrateInstallConflictOverride(pool);
  await migrateConfirmedOverrides(pool);
  await migrateExternalResourceDelete(pool);
  await migrateApplicationDeletions(pool);
  await migrateExternalSchedules(pool);
  await migrateProjectDeletion(pool);
  await migrateGitHubConnections(pool);
  await migrateReviewChanges(pool);
  await migrateDiscardWaitingChanges(pool);
  await migrateImageCleanup(pool);
  await migrateEnvironmentRecordsCopies(pool);
  await migrateProjectCreations(pool);
  await migrateAttemptedSpecs(pool);
  await migrateInstallSettings(pool);
  await migrateStructuralChangeLeases(pool);
  await migrateAgentProposals(pool);
  await migrateAgentProposalKinds(pool);
  await migrateManagedTopics(pool);
  await migrateBillingBudgetAccess(pool);
  await migrateManagedAlerts(pool);
  // Every start (web and worker): create the install id once, and take a new one when this
  // database turns out to be a copy or restore of another install's (see ensureInstallIdentity).
  await ensureInstallIdentity(pool);
}

export async function startQueue(connectionString: string, maxConnections?: number) {
  const boss = new PgBoss({ connectionString, ...(maxConnections === undefined ? {} : { max: maxConnections }) });
  boss.on('error', error => reachability.error(error, 'Project connection check queue error'));
  await boss.start();
  try {
    await boss.createQueue(queue);
    await ensureDiscoveryQueue(boss);
    await ensureStructuralQueue(boss);
    await ensureAuditTeardownQueues(boss);
    await ensureDeploymentQueue(boss);
    await ensureOperationsQueue(boss);
    await ensureOwnershipQueue(boss);
    await ensureImageCleanupQueue(boss);
    return boss;
  } catch (error) {
    await boss.stop();
    throw error;
  }
}

function disconnectPreviewOf(target: CloudTarget, summary: { managed: ManagedResourceCount[]; waitingChanges: number }):
ProjectDisconnectPreview {
  const message = disconnectMessage(target.projectId, summary.managed, summary.waitingChanges);
  return {
    cloudTargetId: target.id, projectId: target.projectId, displayName: target.displayName,
    managed: summary.managed, waitingChanges: summary.waitingChanges, confirmationRequired: message !== null, message,
  };
}

async function appendAudit(
  client: PoolClient, target: CloudTarget, actor: string,
  action: 'registered' | 'reconnected' | 'verification_requested' | 'verified' | 'disconnected' | 'discovery_requested' | 'project_renamed',
  outcome: string, details: object,
) {
  await client.query(`INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
    VALUES ($1, $2, $3, $4, $5, $6)`, [target.organizationId, target.id, actor, action, outcome, details]);
}

/** Google could not be shown the project, or did not show it to the signed-in account: it is not added. */
export class CloudTargetUnreachable extends Error {
  readonly code = 'project_not_reachable';
  constructor(message: string, readonly status: 400 | 503) {
    super(message);
    this.name = 'CloudTargetUnreachable';
  }
}

/**
 * The typed project ID names a project this account could not reach, but Google shows it to the
 * account again (asked in this request): it is listed again and nothing was disconnected.
 */
export class UnreachableProjectReachableAgain extends Error {
  readonly code = 'project_reachable_again';
  constructor(projectId: string) {
    super(`Google Cloud shows the project ${projectId} to your account again, so it was not disconnected. It is back in your list of projects.`);
    this.name = 'UnreachableProjectReachableAgain';
  }
}

/** A typed project ID that names no project this account can no longer reach. */
export class UnreachableProjectNotFound extends Error {
  readonly code = 'unreachable_project_not_found';
  constructor() {
    super('None of the projects you can no longer reach has this project ID. Check the spelling and try again.');
    this.name = 'UnreachableProjectNotFound';
  }
}

export interface RegisterOptions {
  /** Ask Google first, as `account`, whether it shows the project (every request does). */
  reach?: { probe: ProjectReachProbe; account: string };
}

const UNREACHABLE_PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

/** The signed-in Google account of a request scope, in the spelling `account_project_reach` keeps. */
function accountOf(scope: string | ActorContext): string | null {
  if (typeof scope === 'string') return null;
  const account = (scope.googleEmail ?? scope.actor ?? '').trim().toLowerCase();
  return account || null;
}

/**
 * The connected projects (`t`) hidden from the account ($2: its hidden Cloud Target ids, $3: the
 * account) that it may disconnect, or remove from its own list, without seeing them: Google
 * answered "no" for this account at its last check, and either this account could reach the
 * project once (`seen_at`), or no account ever could (a record that was added without access,
 * before Soldeck asked Google first). A project another account reaches, or reached, and this one
 * never did, is not among them.
 */
const unreachableByAccountSql = `t.organization_id = $1 AND t.disconnected_at IS NULL AND t.google_deleted_at IS NULL
  AND t.id = ANY($2::uuid[])
  AND EXISTS (SELECT 1 FROM account_project_reach r
    WHERE r.account = $3 AND r.project_id = t.project_id AND r.reachable = false
      AND (r.seen_at IS NOT NULL OR NOT EXISTS (SELECT 1 FROM account_project_reach o
        WHERE o.project_id = t.project_id AND o.seen_at IS NOT NULL)))`;

/** Projects this account can no longer reach (Settings), as `unreachable()` returns them. */
export interface UnreachableProjects {
  /** All of them. */
  count: number;
  /** The project IDs of those this account could reach before: its own history, so they are shown. */
  projectIds: string[];
  /** Records no account ever reached: counted only, their IDs stay hidden. */
  neverReached: number;
}

/** What `disconnectUnreachable` did. */
export type UnreachableDisconnectOutcome =
  /** Soldeck no longer manages the project (no other account reaches it). */
  | 'disconnected'
  /** Another account still reaches the project: only this account's list lost it. */
  | 'removed_from_your_list';

/**
 * Asks Google once, as `account`, whether it shows `projectId`, and remembers the answer
 * (`account_project_reach`, as project-reach.ts does). Null: Google could not be asked (offline, a
 * refused token, 429, 5xx); nothing is remembered then.
 */
async function askGoogleNow(pool: Pool, probe: ProjectReachProbe, account: string, projectId: string): Promise<boolean | null> {
  let state: GoogleProjectLifecycle['state'];
  try {
    state = (await probe.readProject(projectId)).state;
  } catch {
    state = 'UNKNOWN';
  }
  if (state === 'UNKNOWN') return null;
  const reachable = state === 'ACTIVE' || state === 'DELETE_REQUESTED';
  await pool.query(
    `INSERT INTO account_project_reach (account, project_id, reachable, checked_at, seen_at)
     VALUES ($1, $2, $3, clock_timestamp(), CASE WHEN $3 THEN clock_timestamp() END)
     ON CONFLICT (account, project_id) DO UPDATE SET reachable = EXCLUDED.reachable, checked_at = EXCLUDED.checked_at,
       seen_at = COALESCE(EXCLUDED.seen_at, account_project_reach.seen_at)`,
    [account, projectId, reachable],
  );
  return reachable;
}

/**
 * Asks Google, as the signed-in account, whether it shows the project, before it is added. Refuses
 * a project Google does not show (or is deleting), and one Google could not be asked about. A
 * project it shows is remembered as reachable for this account (`account_project_reach`), so it is
 * listed at once.
 */
async function assertGoogleShowsProject(pool: Pool, reach: NonNullable<RegisterOptions['reach']>, projectId: string) {
  let state: GoogleProjectLifecycle['state'];
  try {
    state = (await reach.probe.readProject(projectId)).state;
  } catch {
    state = 'UNKNOWN';
  }
  if (state === 'UNKNOWN') {
    throw new CloudTargetUnreachable(`Soldeck could not ask Google Cloud about the project ${projectId}. Check the internet connection and that you are still signed in, then try again.`, 503);
  }
  if (state === 'NOT_VISIBLE') {
    // Google answers a project that does not exist and one this account may not see alike (403 or
    // 404, on purpose), so the sentence names every cause instead of guessing one.
    throw new CloudTargetUnreachable(`Google Cloud does not show the project ${projectId} to your Google account. Google gives the same answer when the project ID is misspelled, when the project does not exist (or was deleted for good), and when your account has no role in it, so Soldeck cannot tell which. Check the spelling, and that your account has a role in the project (Viewer is enough to add it). Then try again.`, 400);
  }
  if (state === 'DELETE_REQUESTED') {
    throw new CloudTargetUnreachable(`The project ${projectId} is being deleted in Google Cloud. Restore it in the Google Cloud console first, then add it.`, 400);
  }
  const account = reach.account.trim().toLowerCase();
  await pool.query(
    `INSERT INTO account_project_reach (account, project_id, reachable, checked_at, seen_at)
     VALUES ($1, $2, true, clock_timestamp(), clock_timestamp())
     ON CONFLICT (account, project_id) DO UPDATE SET reachable = true, checked_at = EXCLUDED.checked_at, seen_at = EXCLUDED.seen_at`,
    [account, projectId],
  );
}

/**
 * The new project's default environment: "default", standard, reviewing changes before they are
 * applied (nothing changes in Google Cloud until someone applies a preview). When the name is taken
 * by an environment of the same application (an earlier record of this project ID), it is
 * "default-" and the first part of the project's id. A failure does not undo the project: its page
 * then offers to create the environment.
 */
async function createDefaultEnvironment(pool: Pool, scope: string | ActorContext, cloudTargetId: string) {
  const store = applications(pool, scope);
  const settings = { protectionTier: 'standard', reviewChanges: true } as const;
  try {
    try {
      await store.createProjectEnvironment(cloudTargetId, { name: 'default', ...settings });
    } catch (error) {
      if (!(error instanceof EnvironmentConflict)) throw error;
      await store.createProjectEnvironment(cloudTargetId, { name: `default-${cloudTargetId.slice(0, 8)}`, ...settings });
    }
  } catch {
    console.error('The default environment of a newly added project could not be created. Its page offers to create it.');
  }
}

/**
 * Soldeck's connected projects (Cloud Targets). Connecting changes nothing in Google Cloud: it
 * records the project in Soldeck and queues a read-only check as the signed-in Google account.
 */
export function cloudTargets(pool: Pool, boss: PgBoss, scope: string | ActorContext) {
  const organizationId = typeof scope === 'string' ? scope : scope.organizationId;
  const actorName = typeof scope === 'string' ? 'local operator' : scope.actor;
  /** Projects the signed-in account cannot reach are left out of every list (project-reach.ts). */
  const hidden = hiddenTargetsOf(scope);
  /**
   * A change to one project record. Asked for by a request (a signed-in actor), it answers
   * `waiting_for_change` instead of blocking while a running change holds the project row.
   */
  const change = <T>(targetId: string, run: (client: PoolClient) => Promise<T>) => {
    // A project the account cannot reach is not found, like an id that names nothing: before
    // anything of it is read, locked or changed.
    if (hidden.includes(targetId)) return Promise.reject(new CloudTargetNotFound('Project not found.'));
    return typeof scope === 'string'
      ? transaction(pool, run)
      : requestTransaction(pool, { organizationId, cloudTargetId: targetId, hiddenCloudTargetIds: hidden }, run);
  };
  return {
    /**
     * The connected projects the account reaches. Reading never writes: a project whose check died
     * in the queue (every attempt failed) is shown as failed, with what to do, and is recorded so
     * when the next check is asked for (`verify`). Every view gets this same answer, so no page
     * shows "Checking…" for a check another page already shows as failed.
     */
    async list() {
      const result = await pool.query<CloudTargetRow>(`SELECT ${columnsWithVerification} FROM cloud_targets
        WHERE organization_id = $1 AND disconnected_at IS NULL AND NOT (id = ANY($2::uuid[]))
        ORDER BY display_name, id`, [organizationId, hidden]);
      const targets: CloudTarget[] = [];
      for (const row of result.rows) {
        const { verificationId: _unused, ...clean } = row;
        if (row.status === 'verifying' && await isVerificationJobTerminated(boss, row.verificationId)) {
          targets.push({ ...clean, status: 'failed', diagnostics: exhaustedDiagnostics });
        } else {
          targets.push(clean);
        }
      }
      return targets;
    },

    /**
     * Adds a project. Every way in (the API, "Choose your projects", "Add a project by its ID",
     * "Create project") ends here, and each ends the same:
     *
     * 1. With `reach` (a request), Google is asked first, as the signed-in account, whether it shows
     *    the project. A project it does not show is refused (`CloudTargetUnreachable`) and nothing
     *    is stored, so no record can exist that the account cannot see or remove.
     * 2. The project is stored, and its read-only connection check is queued in the same
     *    transaction: it never stays "Not checked yet".
     * 3. Its default environment is created, so opening the project writes nothing.
     */
    async register(value: unknown, { reach }: RegisterOptions = {}) {
      const input = parseCloudTarget(value);
      if (reach) await assertGoogleShowsProject(pool, reach, input.projectId);
      const target = await transaction(pool, async client => {
        await lockBucketProject(client, input.projectId);
        const { rows: [inserted] } = await client.query<CloudTarget>(`INSERT INTO cloud_targets
          (organization_id, project_id, display_name, default_region) VALUES ($1, $2, $3, $4)
          ON CONFLICT (organization_id, project_id) WHERE disconnected_at IS NULL DO NOTHING
          RETURNING ${columns}`, [organizationId, input.projectId, input.displayName, input.defaultRegion]);
        if (!inserted) throw new CloudTargetConflict('This GCP Project is already registered.');
        await client.query('INSERT INTO target_discovery_schedules (organization_id, cloud_target_id) VALUES ($1, $2)',
          [organizationId, inserted.id]);
        await appendAudit(client, inserted, actorName, 'registered', 'succeeded', input);
        const verificationId = randomUUID();
        const payload: VerificationJob = { organizationId, targetId: inserted.id, verificationId };
        const jobId = await boss.send(queue, payload, {
          id: verificationId,
          db: { executeSql: (sql, values) => client.query(sql, values) },
        });
        if (!jobId) throw new Error('Project connection check could not be queued.');
        const { rows: [checking] } = await client.query<CloudTarget>(`UPDATE cloud_targets
          SET status = 'verifying', diagnostics = '{}', verification_id = $3
          WHERE organization_id = $1 AND id = $2 RETURNING ${columns}`, [organizationId, inserted.id, verificationId]);
        await appendAudit(client, checking, actorName, 'verification_requested', 'queued', { verificationId });
        return checking;
      });
      await createDefaultEnvironment(pool, scope, target.id);
      return target;
    },

    /**
     * The stored projects this account could reach once (or that no account ever reached) and now
     * cannot: Google answered "no" for this account. The project IDs of those this account reached
     * before are listed: Google showed them to this account, so they tell it nothing new. Records
     * no account ever reached stay a bare count (docs/adr/0006). Nothing for a call without a
     * signed-in account.
     */
    async unreachable(): Promise<UnreachableProjects> {
      const account = accountOf(scope);
      if (!account || !hidden.length) return { count: 0, projectIds: [], neverReached: 0 };
      const { rows } = await pool.query<{ projectId: string; reached: boolean }>(
        `SELECT t.project_id AS "projectId", EXISTS (SELECT 1 FROM account_project_reach r
           WHERE r.account = $3 AND r.project_id = t.project_id AND r.seen_at IS NOT NULL) AS reached
         FROM cloud_targets t WHERE ${unreachableByAccountSql} ORDER BY t.project_id`,
        [organizationId, hidden, account],
      );
      return {
        count: rows.length,
        projectIds: rows.filter(row => row.reached).map(row => row.projectId),
        neverReached: rows.filter(row => !row.reached).length,
      };
    },

    /**
     * Ends one of those projects for this account, named by the project ID the user typed. A
     * project ID that names none of them (not stored, still reachable, or one only another account
     * ever reached) gets the same `UnreachableProjectNotFound`, so the answer says nothing about
     * other accounts' projects. Nothing changes in Google Cloud.
     *
     * 1. Google is asked again, in this call, as this account. Only a "no" given now goes on: when
     *    Google cannot be asked the call is refused (`CloudTargetUnreachable`, 503) and nothing
     *    changes; when Google shows the project again it is listed again
     *    (`UnreachableProjectReachableAgain`).
     * 2. When another account's last answer is "reachable", that account still uses the project:
     *    only this account forgets it reached the project (its `seen_at`), so this account's list
     *    no longer counts it, and Soldeck keeps managing the project for the other account.
     *    Otherwise the project is disconnected for the whole install and recorded in Activity.
     */
    async disconnectUnreachable(projectId: unknown, { probe }: { probe: ProjectReachProbe }): Promise<UnreachableDisconnectOutcome> {
      if (typeof projectId !== 'string' || !UNREACHABLE_PROJECT_ID.test(projectId.trim())) {
        throw new InvalidDisconnectRequest('Type the project ID of the project to disconnect, such as my-shop-prod.');
      }
      const typed = projectId.trim();
      const account = accountOf(scope);
      if (!account || !hidden.length) throw new UnreachableProjectNotFound();
      const eligible = async (db: Pool | PoolClient, lock: boolean) => (await db.query<CloudTarget>(
        `SELECT ${columns} FROM cloud_targets t WHERE ${unreachableByAccountSql} AND t.project_id = $4${lock ? ' FOR UPDATE OF t' : ''}`,
        [organizationId, hidden, account, typed],
      )).rows[0];
      if (!await eligible(pool, false)) throw new UnreachableProjectNotFound();

      const reachable = await askGoogleNow(pool, probe, account, typed);
      if (reachable === null) {
        throw new CloudTargetUnreachable(`Soldeck could not ask Google Cloud about the project ${typed} just now, so nothing was disconnected. Check the internet connection and that you are still signed in, then try again.`, 503);
      }
      if (reachable) throw new UnreachableProjectReachableAgain(typed);

      return queuedBehindChanges(pool, { organizationId, projectId: typed, hiddenCloudTargetIds: hidden }, () => transaction(pool, async client => {
        // A change that holds the project (row lock or structural lease) ends in `waiting_for_change` (55P03) instead of a wait.
        await waitBrieflyForLocks(client, 5_000);
        const locked = await eligible(client, true);
        if (!locked) throw new UnreachableProjectNotFound();
        const { rows: [stillUsed] } = await client.query(
          `SELECT 1 FROM account_project_reach WHERE project_id = $1 AND account <> $2 AND reachable LIMIT 1`, [typed, account]);
        if (stillUsed) {
          await client.query(`UPDATE account_project_reach SET seen_at = NULL WHERE account = $1 AND project_id = $2`, [account, typed]);
          return 'removed_from_your_list';
        }
        const summary = await projectManagedSummary(client, organizationId, locked.id, []);
        const { rows: [target] } = await client.query<CloudTarget>(`UPDATE cloud_targets
          SET disconnected_at = clock_timestamp(), verification_id = NULL
          WHERE organization_id = $1 AND id = $2 RETURNING ${columns}`, [organizationId, locked.id]);
        await appendAudit(client, target, actorName, 'disconnected', 'succeeded', {
          projectId: target.projectId,
          reason: 'no_longer_reachable',
          leftRunning: Object.fromEntries(summary.managed.map(entry => [entry.resourceType, entry.count])),
          waitingChanges: summary.waitingChanges,
          confirmedByProjectId: true,
        });
        return 'disconnected';
      }));
    },

    /** Queues a read-only connection check (no-op while one is running). */
    async verify(targetId: string) {
      await change(targetId, async client => {
        const { rows: [row] } = await client.query<CloudTargetRow>(`SELECT ${columnsWithVerification} FROM cloud_targets
          WHERE organization_id = $1 AND id = $2 AND disconnected_at IS NULL FOR UPDATE`, [organizationId, targetId]);
        if (!row) throw new CloudTargetNotFound('Project not found.');
        const target = await reconcileStuckVerification(client, boss, row);
        if (target.status === 'verifying') return;

        const verificationId = randomUUID();
        const payload: VerificationJob = { organizationId, targetId, verificationId };
        const jobId = await boss.send(queue, payload, {
          id: verificationId,
          db: { executeSql: (sql, values) => client.query(sql, values) },
        });
        if (!jobId) throw new Error('Project connection check could not be queued.');
        await client.query(`UPDATE cloud_targets SET status = 'verifying', diagnostics = '{}', verification_id = $3
          WHERE organization_id = $1 AND id = $2`, [organizationId, targetId, verificationId]);
        await appendAudit(client, target, actorName, 'verification_requested', 'queued', { verificationId });
      });
    },

    /**
     * Renames a connected project in Soldeck only (`display_name`); nothing is sent to GCP.
     * Returns the project; a name that did not change is not recorded again.
     */
    async rename(targetId: string, displayName: string) {
      return change(targetId, async client => {
        const { rows: [before] } = await client.query<{ displayName: string }>(`SELECT display_name AS "displayName"
          FROM cloud_targets WHERE organization_id = $1 AND id = $2 AND disconnected_at IS NULL FOR UPDATE`,
        [organizationId, targetId]);
        if (!before) throw new CloudTargetNotFound('Project not found.');
        const { rows: [target] } = await client.query<CloudTarget>(`UPDATE cloud_targets SET display_name = $3
          WHERE organization_id = $1 AND id = $2 RETURNING ${columns}`, [organizationId, targetId, displayName]);
        if (before.displayName !== displayName) {
          await appendAudit(client, target, actorName, 'project_renamed', 'succeeded', {
            projectId: target.projectId, previousName: before.displayName, name: displayName,
          });
        }
        return target;
      });
    },

    /**
     * What disconnecting leaves behind in Google Cloud: the resources Soldeck manages in the
     * project and the changes still running or waiting there. Read-only.
     */
    async disconnectPreview(targetId: string): Promise<ProjectDisconnectPreview> {
      if (hidden.includes(targetId) || !isUuid(targetId)) throw new CloudTargetNotFound('Project not found.');
      const { rows: [target] } = await pool.query<CloudTarget>(`SELECT ${columns} FROM cloud_targets
        WHERE organization_id = $1 AND id = $2 AND disconnected_at IS NULL`, [organizationId, targetId]);
      if (!target) throw new CloudTargetNotFound('Project not found.');
      return disconnectPreviewOf(target, await projectManagedSummary(pool, organizationId, targetId, hidden));
    },

    /**
     * Stops Soldeck from managing the project; nothing changes in Google Cloud. While Soldeck still
     * manages resources there, or changes are running or waiting, it is refused
     * (`DisconnectConfirmationRequired`) unless `confirmProjectId` names the project. Checked while
     * holding the project row, so nothing can be added between the check and the disconnect.
     */
    async disconnect(targetId: string, { confirmProjectId = null }: { confirmProjectId?: string | null } = {}) {
      await change(targetId, async client => {
        const { rows: [locked] } = await client.query<CloudTarget>(`SELECT ${columns} FROM cloud_targets
          WHERE organization_id = $1 AND id = $2 AND disconnected_at IS NULL FOR UPDATE`, [organizationId, targetId]);
        if (!locked) throw new CloudTargetNotFound('Project not found.');
        if (confirmProjectId !== null && confirmProjectId !== locked.projectId) {
          throw new InvalidDisconnectRequest('Type the project ID exactly to confirm.');
        }
        const preview = disconnectPreviewOf(locked, await projectManagedSummary(client, organizationId, targetId, hidden));
        if (preview.confirmationRequired && confirmProjectId === null) throw new DisconnectConfirmationRequired(preview);
        const { rows: [target] } = await client.query<CloudTarget>(`UPDATE cloud_targets
          SET disconnected_at = clock_timestamp(), verification_id = NULL
          WHERE organization_id = $1 AND id = $2 RETURNING ${columns}`, [organizationId, targetId]);
        await appendAudit(client, target, actorName, 'disconnected', 'succeeded', {
          projectId: target.projectId,
          // What was left running in Google Cloud, and that the user confirmed it by the project ID.
          ...(preview.confirmationRequired ? {
            leftRunning: Object.fromEntries(preview.managed.map(entry => [entry.resourceType, entry.count])),
            waitingChanges: preview.waitingChanges,
            confirmedByProjectId: true,
          } : {}),
        });
      });
    },

    /** Reconnects a disconnected project record in place. */
    async reconnect(targetId: string) {
      return change(targetId, async client => {
        const { rows: [initial] } = await client.query<{ projectId: string }>(
          `SELECT project_id AS "projectId" FROM cloud_targets WHERE organization_id = $1 AND id = $2`,
          [organizationId, targetId],
        );
        if (!initial) throw new CloudTargetNotFound('Project not found.');

        await lockBucketProject(client, initial.projectId);

        const { rows: [row] } = await client.query<CloudTargetRow & { disconnectedAt: Date | null; googleDeletedAt: Date | null }>(
          `SELECT ${columnsWithVerification}, disconnected_at AS "disconnectedAt", google_deleted_at AS "googleDeletedAt" FROM cloud_targets
           WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
          [organizationId, targetId],
        );
        if (!row) throw new CloudTargetNotFound('Project not found.');
        if (row.disconnectedAt === null) {
          throw new CloudTargetConflict('This project is already connected.');
        }
        if (row.googleDeletedAt !== null) {
          throw new CloudTargetConflict('This project was deleted in Google Cloud. Restore it from the list of deleted projects.');
        }

        const activeConflict = await client.query(
          `SELECT 1 FROM cloud_targets
           WHERE organization_id = $1 AND project_id = $2 AND disconnected_at IS NULL AND id <> $3 LIMIT 1`,
          [organizationId, row.projectId, targetId],
        );
        if (activeConflict.rowCount) {
          throw new CloudTargetConflict('This GCP project is already connected as a separate project record. Disconnect that one first.');
        }

        const verificationId = randomUUID();
        let reconnected: CloudTarget;
        try {
          const { rows: [updated] } = await client.query<CloudTarget>(
            `UPDATE cloud_targets
             SET disconnected_at = NULL, status = 'verifying', diagnostics = '{}', verification_id = $3
             WHERE organization_id = $1 AND id = $2 AND disconnected_at IS NOT NULL
             RETURNING ${columns}`,
            [organizationId, targetId, verificationId],
          );
          if (!updated) throw new CloudTargetConflict('This project is already connected.');
          reconnected = updated;
        } catch (error) {
          if ((error as { code?: string } | null)?.code === '23505') {
            throw new CloudTargetConflict('This GCP project is already connected as a separate project record. Disconnect that one first.');
          }
          throw error;
        }

        // Scheduled sync resumes after a reconnect: an enabled schedule keeps its interval and is due
        // now, so the scheduler syncs as soon as the queued connection check marks the project healthy.
        await client.query(
          `INSERT INTO target_discovery_schedules (organization_id, cloud_target_id)
           VALUES ($1, $2) ON CONFLICT (organization_id, cloud_target_id) DO UPDATE
           SET next_run_at = clock_timestamp(), updated_at = clock_timestamp(), updated_by = 'system'
           WHERE target_discovery_schedules.enabled`,
          [organizationId, reconnected.id],
        );
        await appendAudit(client, reconnected, actorName, 'reconnected', 'succeeded', { projectId: reconnected.projectId });

        const payload: VerificationJob = { organizationId, targetId, verificationId };
        const jobId = await boss.send(queue, payload, {
          id: verificationId,
          db: { executeSql: (sql, values) => client.query(sql, values) },
        });
        if (!jobId) throw new Error('Project connection check could not be queued.');
        await appendAudit(client, reconnected, actorName, 'verification_requested', 'queued', { verificationId });
        return reconnected;
      });
    },

    /**
     * Every Activity entry, oldest first. For an account that cannot reach every project: the
     * entries Activity shows it (audit-log.ts), no others.
     */
    async auditLog() {
      const visible = hidden.length ? await auditLogExplorer(pool, organizationId, hidden).visibleEntryIds() : null;
      const { rows } = await pool.query(`SELECT id, cloud_target_id AS "cloudTargetId", actor, action,
        outcome, details, occurred_at AS "occurredAt" FROM audit_log
        WHERE organization_id = $1 AND ($2::bigint[] IS NULL OR id = ANY($2::bigint[]))
        ORDER BY id`, [organizationId, visible]);
      return rows;
    },
  };
}

/**
 * Runs the read-only connection checks. A healthy check queues the first sync of the project. What
 * the account can do there (`result.access`) is kept in `account_project_access`, so the project's
 * controls know it at once. Nothing is created in the project: Soldeck's private state bucket is
 * made by the worker only when the first change needs it.
 */
export async function runVerificationWorker(pool: Pool, boss: PgBoss, cloud: CloudExecutionPort) {
  return boss.work<VerificationJob>(queue, { pollingIntervalSeconds: 1 }, async ([job]) => {
    const { organizationId, targetId, verificationId } = job.data;
    const keys = [organizationId, targetId, verificationId];
    const condition = 'organization_id = $1 AND id = $2 AND verification_id = $3 AND disconnected_at IS NULL';
    const { rows: [target] } = await pool.query<CloudTarget>(`SELECT ${columns} FROM cloud_targets WHERE ${condition}`, keys);
    if (!target) return;

    let result: VerificationResult;
    try {
      result = await cloud.verifyCloudTarget(target);
    } catch {
      result = { status: 'failed', diagnostics: ['Soldeck could not reach Google Cloud. Check the internet connection and try again.'] };
    }
    if (result.projectDeleted) {
      // Deleted in Google Cloud outside Soldeck: it joins the deleted projects instead of failing check after check.
      await markDeletedOutside(pool, { organizationId, id: targetId }, result.projectDeleted, 'connection check');
      return;
    }
    const recorded = await transaction(pool, async client => {
      const update = await client.query(`UPDATE cloud_targets SET status = $4, diagnostics = $5, verification_id = NULL
        WHERE ${condition}`, [...keys, result.status, result.diagnostics]);
      if (!update.rowCount) return false;
      await appendAudit(client, target, 'verification worker', 'verified', result.status, {
        verificationId, status: result.status, diagnostics: result.diagnostics,
        ...(result.access ? { accessLevel: result.access.level } : {}),
      });
      if (result.status === 'healthy') {
        const discoveryId = await enqueueDiscoveryRun(client, boss, target.organizationId, target.id);
        // Record who asked for this sync, so Activity does not read it as a scheduled one.
        await appendAudit(client, target, 'verification worker', 'discovery_requested', 'queued', {
          discoveryId, projectId: target.projectId, source: 'connection_check',
          startedBy: { kind: 'system', name: 'connection check' },
        });
      }
      return true;
    });
    if (recorded && result.access?.account) {
      await upsertProjectAccess(pool, { ...result.access, projectId: target.projectId }).catch(() => {
        console.error('What the Google account can do in the project could not be saved after the check.');
      });
    }
  });
}

/** Recorded in Activity as who asked for the checks `queueChecksForUncheckedProjects` queues. */
export const STARTUP_CHECK_ACTOR = 'Soldeck at start';

/**
 * Projects added by an older version of Soldeck that were never checked show "Not checked yet".
 * When the worker starts, it queues the read-only connection check once for each such project
 * ('unverified') that the signed-in account's reach row says it reaches. Nothing else is touched:
 * no check while nobody is signed in (or the Google account on this computer is another one), none
 * for a project the account does not reach or has no answer for yet, a deleted or disconnected
 * project, or a project that was already checked. A check is stored on the shared project record,
 * so a check as an account that cannot reach the project would turn "Not checked yet" into
 * "failed" for an account that can. Returns how many checks were queued.
 */
export async function queueChecksForUncheckedProjects(pool: Pool, boss: PgBoss, gate: BackgroundWorkGate): Promise<number> {
  if ((await gate.check()).paused) return 0;
  // Asks Google again when the account's reach answers are older than 15 minutes.
  const reach = await gate.hidden?.();
  if (!reach) return 0;
  const { rows } = await pool.query<{ id: string }>(`SELECT t.id FROM cloud_targets t
    JOIN account_project_reach r ON r.account = $2 AND r.project_id = t.project_id
    WHERE t.organization_id = $1 AND t.status = 'unverified' AND t.disconnected_at IS NULL AND t.google_deleted_at IS NULL
      AND r.reachable AND NOT (t.id = ANY($3::uuid[]))
    ORDER BY t.display_name, t.id`, [reach.organizationId, reach.account, reach.hiddenCloudTargetIds]);
  const targets = cloudTargets(pool, boss, {
    organizationId: reach.organizationId, actor: STARTUP_CHECK_ACTOR, hiddenCloudTargetIds: reach.hiddenCloudTargetIds,
  });
  let queued = 0;
  for (const { id } of rows) {
    // A project busy with a change (or removed meanwhile) is left as it is; "Check again" stays on it.
    if (await targets.verify(id).then(() => true, () => false)) queued += 1;
  }
  return queued;
}

export * from './applications';
export * from './migrations/002-applications-environments';
export * from './external-resources';
export * from './discovery-scheduler';
export * from './drift-review';
export * from './migrations/003-external-resources';
export * from './managed-resources';
export * from './managed-extras';
export * from './service-copy';
export * from './migrations/004-managed-services-and-plans';
export * from './audit-log';
export * from './billing';
export * from './audit-teardown';
export * from './migrations/005-audits-and-teardowns';
export * from './deployments';
export * from './github-app-installations';
export * from './migrations/006-deployments';
export * from './operations';
export * from './migrations/007-day2-operations';
export * from './migrations/009-database-operation-types';
export * from './database-admin';
export * from './database-targets';
export { migrateDatabaseReplicaOperations };

export { migrateServiceTrafficControl };

export { migrateServiceCandidateRollout };
export * from './resource-adoption';
export * from './service-domains';
export * from './load-balancer-domains';
export * from './service-cache-clear';
export * from './jobs';
export * from './iam';
export * from './apis';
export * from './state-location';
export * from './change-queue';
export * from './install-identity';
export * from './records-copy-answers';
export * from './background-work';
export * from './project-deletion';
export * from './project-reach';
export { migrateProjectDeletion } from './migrations/055-project-deletion';
export { migrateGitHubConnections } from './migrations/056-github-connections';
export { migrateReviewChanges } from './migrations/057-review-changes';
export { migrateDiscardWaitingChanges } from './migrations/058-discard-waiting-changes';
export { migrateImageCleanup } from './migrations/059-image-cleanup';
export { migrateEnvironmentRecordsCopies } from './migrations/060-environment-records-copies';
export { migrateProjectCreations } from './migrations/061-project-creations';
export { migrateAttemptedSpecs } from './migrations/062-attempted-specs';
export { migrateInstallSettings } from './migrations/063-install-settings';
export { migrateStructuralChangeLeases } from './migrations/064-structural-change-leases';
export { migrateAgentProposals } from './migrations/065-agent-proposals';
export { migrateAgentProposalKinds } from './migrations/066-agent-proposal-kinds';
export { migrateManagedTopics } from './migrations/067-managed-topics';
export { migrateBillingBudgetAccess } from './migrations/068-billing-budget-access';
export { migrateManagedAlerts } from './migrations/069-managed-alerts';
export * from './agent-proposals';
export * from './environment-records';
export * from './soldeck-session';
