import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import {
  ADMIN_RECOVERY_CODES, unavailableReadMessage, DatabaseAdminError, DatabaseAdminProviderError,
  type AdminMutationRecord,
  type CutoverConsumerSnapshot,
  type CutoverStrategy,
  type DatabaseAdminExecutionDependencies,
  type DatabaseAdminMutationInput,
  type DatabaseAdminPort,
  type DatabaseTarget,
  type DatabaseUserType,
  type SecretVersionReference,
} from '../../core/src/database-admin';
import { withoutPlainEnv, type StructuralChangeDiff } from '../../core/src/managed-resources';
import type { CloudSqlOperationHandle } from '../../core/src/operations';
import { managedResources } from './managed-resources';
import { backgroundHiddenTargets, runBackgroundSweep } from './background-work';
import { runBlueprintSetupWorker } from './internal/blueprint-setup';

export interface MutationRow {
  organization_id: string; id: string; database_id: string; cloud_target_id: string;
  project_id: string; instance_name: string; region: string;
  application_id: string | null; environment_id: string | null;
  environment_name: string | null; protection_tier: DatabaseTarget['protectionTier']; install_id?: string | null;
  kind: AdminMutationRecord['kind']; object_name: string; user_type: DatabaseUserType | null;
  user_host: string | null; status: AdminMutationRecord['status']; stage: string;
  requested_by: string; confirmed_by: string | null;
  worker_lease_token: string | null; worker_lease_expires_at?: Date | null;
  updated_at: Date; created_at: Date; completed_at: Date | null;
  reservation_released_at?: Date | null;
  submission_started_at: Date | null;
  provider_operation_project: string | null; provider_operation_name: string | null;
  staging_secret_id: string | null; staging_secret_version: string | null;
  destination_secret_id: string | null; destination_secret_version: string | null;
  secret_rollout: AdminMutationRecord['secretRollout']; cleanup_state: AdminMutationRecord['cleanupState'];
  rollout_change_status: AdminMutationRecord['rolloutChangeStatus'] | null;
  rollout_change_id: string | null; rollout_applied_at: Date | null;
  recovery_code: string | null; reconcile_after: Date | null;
  metadata?: Record<string, unknown> | null;
  cutover_strategy?: CutoverStrategy | null;
  maintenance_acknowledged?: boolean | null;
  cutover_plan_change_id?: string | null;
  cutover_plan_digest?: string | null;
  /** Warnings accepted when the mutation was requested (migration 051); its rollouts carry them. */
  confirmed_overrides?: string[];
  cutover_plan_diff?: StructuralChangeDiff | null;
  cutover_plan_output?: string | null;
  cutover_consumers?: CutoverConsumerSnapshot[] | null;
  cutover_approved_by?: string | null;
  cutover_approved_at?: Date | null;
  cutover_approval_digest?: string | null;
  recovery_evidence?: Record<string, unknown> | null;
  failure_reason?: string | null;
}

export interface DestinationVersionProvenance {
  kind: 'created_by_mutation' | 'adopted_existing';
  mutationId: string;
  secretId: string;
  secretVersion: string;
}

export interface DestinationCandidateCleanupDecision {
  eligible: boolean;
  secretId: string;
  secretVersion: string;
  reason:
    | 'cancelled_before_sql'
    | 'verified_unsubmitted'
    | 'sql_definitive_rejection'
    | 'sql_operation_failed'
    | 'cutover_plan_failed';
  status?: 'pending' | 'disabled' | 'retained';
  retainedReason?: string;
  completed?: boolean;
}

export function makeDestinationVersionProvenance(
  kind: DestinationVersionProvenance['kind'],
  mutationId: string,
  secretId: string,
  secretVersion: string,
): DestinationVersionProvenance {
  return { kind, mutationId, secretId, secretVersion };
}

export function readDestinationVersionProvenance(
  row: Pick<MutationRow, 'id' | 'destination_secret_id' | 'destination_secret_version' | 'metadata'>,
): DestinationVersionProvenance | undefined {
  const raw = row.metadata?.destinationVersionProvenance as Partial<DestinationVersionProvenance> | undefined;
  if (
    !raw ||
    (raw.kind !== 'created_by_mutation' && raw.kind !== 'adopted_existing') ||
    raw.mutationId !== row.id ||
    typeof raw.secretId !== 'string' ||
    typeof raw.secretVersion !== 'string' ||
    raw.secretId !== row.destination_secret_id ||
    raw.secretVersion !== row.destination_secret_version ||
    !/^[1-9][0-9]*$/.test(raw.secretVersion)
  ) {
    return undefined;
  }
  return raw as DestinationVersionProvenance;
}

function specReferencesCandidateSecretVersion(
  resourceType: 'secret' | 'service' | 'job',
  resourceName: string,
  spec: Record<string, unknown> | null,
  secretId: string,
  candidateVersion: string,
): boolean {
  if (!spec || typeof spec !== 'object') return false;
  if (resourceType === 'secret') {
    if (resourceName !== secretId) return false;
    const rawVersion = spec.version;
    if (typeof rawVersion !== 'string' || !rawVersion.trim()) return true;
    const normalized = rawVersion.trim();
    if (normalized.toLowerCase() === 'latest' || !NUMERIC_VERSION.test(normalized)) return true;
    return normalized === candidateVersion;
  }

  let sawMatchingRef = false;
  let blocked = false;
  const checkVersion = (rawVersion: unknown) => {
    sawMatchingRef = true;
    if (typeof rawVersion !== 'string' || !rawVersion.trim()) {
      blocked = true;
      return;
    }
    const normalized = rawVersion.trim();
    if (normalized.toLowerCase() === 'latest' || !NUMERIC_VERSION.test(normalized) || normalized === candidateVersion) {
      blocked = true;
    }
  };

  const inspectList = (value: unknown) => {
    if (!Array.isArray(value)) return;
    for (const item of value) {
      if (typeof item === 'string') {
        if (item === secretId) blocked = true;
      } else if (item && typeof item === 'object') {
        const entry = item as Record<string, unknown>;
        if (entry.secretId === secretId || entry.name === secretId || entry.secret === secretId || entry.secretName === secretId) {
          checkVersion(entry.version);
        }
      }
    }
  };

  // A workload's plain environment variables (`env`) hold names and values, never a Secret's id.
  const references = withoutPlainEnv(spec);
  inspectList(references.secrets);
  inspectList(references.secretEnv);
  if (blocked) return true;

  // Fail closed if the workload spec mentions the secretId in an unrecognized structure.
  if (!sawMatchingRef && JSON.stringify(references).includes(`"${secretId}"`)) {
    return true;
  }
  return false;
}

export async function lockPhysicalSecretCleanup(
  client: PoolClient,
  projectId: string,
  secretId: string,
): Promise<void> {
  await client.query(
    'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
    [`secret-cleanup/${projectId}/${secretId}`],
  );
}

export async function hasPendingPhysicalSecretCleanup(
  client: PoolClient,
  projectId: string,
  secretIds: string[],
  excludeMutationId?: string | null,
): Promise<boolean> {
  if (secretIds.length === 0) return false;
  const { rowCount } = await client.query(
    `SELECT 1 FROM database_admin_mutations
     WHERE project_id = $1
       AND destination_secret_id = ANY($2::text[])
       AND status = 'failed'
       AND cleanup_state IN ('pending', 'failed')
       AND reservation_released_at IS NULL
       AND (recovery_evidence->'destinationCandidateCleanup'->>'eligible') = 'true'
       AND ($3::uuid IS NULL OR id <> $3::uuid)
     LIMIT 1`,
    [projectId, secretIds, excludeMutationId ?? null],
  );
  return Boolean(rowCount);
}

export async function hasActiveSecretVersionReference(
  db: Pool | PoolClient,
  projectId: string,
  secretId: string,
  candidateVersion: string,
  excludeMutationId?: string | null,
): Promise<boolean> {
  // Scan ALL non-destroyed secrets/services/jobs across ALL organizations sharing the physical GCP project.
  const { rows } = await db.query<{
    resource_type: 'secret' | 'service' | 'job';
    name: string;
    spec: Record<string, unknown> | null;
    applied_spec: Record<string, unknown> | null;
  }>(
    `SELECT mr.resource_type, mr.name, mr.spec, mr.applied_spec
     FROM managed_resources mr
     JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
     JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
     WHERE ct.project_id = $1
       AND mr.status <> 'destroyed'
       AND mr.resource_type IN ('secret', 'service', 'job')`,
    [projectId],
  );
  for (const r of rows) {
    if (
      specReferencesCandidateSecretVersion(r.resource_type, r.name, r.spec, secretId, candidateVersion) ||
      specReferencesCandidateSecretVersion(r.resource_type, r.name, r.applied_spec, secretId, candidateVersion)
    ) {
      return true;
    }
  }
  // Also scan ALL other mutations across ALL organizations/environments targeting this physical secret.
  const { rowCount: activeMutationRefs } = await db.query(
    `SELECT 1
     FROM database_admin_mutations m
     WHERE m.project_id = $1
       AND m.destination_secret_id = $2
       AND ($4::uuid IS NULL OR m.id <> $4::uuid)
       AND (
         (m.status IN ('running', 'recovery_required')
           AND (m.destination_secret_version = $3 OR m.destination_secret_version IS NULL))
         OR (m.status = 'succeeded' AND m.destination_secret_version = $3)
       )
     LIMIT 1`,
    [projectId, secretId, candidateVersion, excludeMutationId ?? null],
  );
  return Boolean(activeMutationRefs);
}

export function buildDestinationCandidateCleanup(
  row: Pick<MutationRow, 'id' | 'kind' | 'destination_secret_id' | 'destination_secret_version' | 'metadata'>,
  reason: DestinationCandidateCleanupDecision['reason'],
): DestinationCandidateCleanupDecision | undefined {
  if (
    row.kind !== 'rotate_password' ||
    !row.destination_secret_id ||
    !row.destination_secret_version ||
    !/^[1-9][0-9]*$/.test(row.destination_secret_version)
  ) {
    return undefined;
  }
  const provenance = readDestinationVersionProvenance(row);
  if (provenance?.kind !== 'created_by_mutation') {
    return {
      eligible: false,
      secretId: row.destination_secret_id,
      secretVersion: row.destination_secret_version,
      reason,
      status: 'retained',
      retainedReason: provenance?.kind === 'adopted_existing' ? 'adopted_existing' : 'unknown_provenance',
      completed: true,
    };
  }
  return {
    eligible: true,
    secretId: row.destination_secret_id,
    secretVersion: row.destination_secret_version,
    reason,
    status: 'pending',
    completed: false,
  };
}

export async function evaluateDestinationCandidateCleanup(
  db: PoolClient,
  row: Pick<MutationRow, 'id' | 'organization_id' | 'project_id' | 'kind' | 'destination_secret_id' | 'destination_secret_version' | 'metadata'>,
  reason: DestinationCandidateCleanupDecision['reason'],
): Promise<{ decision: DestinationCandidateCleanupDecision | undefined; holdReservation: boolean }> {
  const initial = buildDestinationCandidateCleanup(row, reason);
  if (!initial) return { decision: undefined, holdReservation: false };
  if (!initial.eligible) return { decision: initial, holdReservation: false };
  try {
    await lockPhysicalSecretCleanup(db, row.project_id, initial.secretId);
    const referenced = await hasActiveSecretVersionReference(
      db,
      row.project_id,
      initial.secretId,
      initial.secretVersion,
      row.id,
    );
    if (referenced) {
      return {
        decision: {
          ...initial,
          eligible: false,
          status: 'retained',
          retainedReason: 'active_reference',
          completed: true,
        },
        holdReservation: false,
      };
    }
    return { decision: initial, holdReservation: true };
  } catch {
    return {
      decision: {
        ...initial,
        eligible: false,
        status: 'retained',
        retainedReason: 'reference_check_failed',
        completed: true,
      },
      holdReservation: false,
    };
  }
}

function readRawPendingDestinationCleanup(row: MutationRow): DestinationCandidateCleanupDecision | undefined {
  const decision = row.recovery_evidence?.destinationCandidateCleanup as Partial<DestinationCandidateCleanupDecision> | undefined;
  if (
    !decision ||
    decision.eligible !== true ||
    decision.completed === true ||
    decision.status === 'disabled' ||
    decision.status === 'retained' ||
    typeof decision.secretId !== 'string' ||
    typeof decision.secretVersion !== 'string' ||
    decision.secretId !== row.destination_secret_id ||
    decision.secretVersion !== row.destination_secret_version ||
    !/^[1-9][0-9]*$/.test(decision.secretVersion)
  ) {
    return undefined;
  }
  return decision as DestinationCandidateCleanupDecision;
}

const queue = 'database-admin-reconciliation';
const retry = "reconcile_after=clock_timestamp()+interval '5 seconds'";
class LeaseLost extends Error {}

export const adminMutationSelect = `SELECT m.*, e.name AS environment_name, e.protection_tier,
  soldeck_current_install_id()::text AS install_id,
  sc.status AS rollout_change_status,
  COALESCE(m.rollout_applied_at, CASE WHEN sc.status = 'succeeded' THEN sc.completed_at END) AS rollout_applied_at,
  pc.diff_summary AS cutover_plan_diff,
  pc.plan_output AS cutover_plan_output
  FROM database_admin_mutations m
  LEFT JOIN environments e ON (e.organization_id,e.id)=(m.organization_id,m.environment_id)
  LEFT JOIN structural_changes sc ON (sc.organization_id,sc.id)=(m.organization_id,m.rollout_change_id)
  LEFT JOIN structural_changes pc ON (pc.organization_id,pc.id)=(m.organization_id,m.cutover_plan_change_id)`;

export async function adminTransaction<T>(pool: Pool, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * The rollout label as the user should see it. The label is written when the rollout change is
 * queued, before anyone knows whether the change will wait: it waits for approval in a Protected
 * Environment, in one that reviews changes to resources, and whenever it would undo something changed
 * outside Soldeck. So a queued rollout whose change is waiting for approval reads as waiting.
 */
export function effectiveSecretRollout(
  stored: AdminMutationRecord['secretRollout'], changeStatus: AdminMutationRecord['rolloutChangeStatus'] | null | undefined,
): AdminMutationRecord['secretRollout'] {
  return stored === 'queued' && changeStatus === 'awaiting_confirmation' ? 'awaiting_confirmation' : stored;
}

export function toAdminMutation(row: MutationRow): AdminMutationRecord {
  return {
    id: row.id, databaseId: row.database_id, kind: row.kind, name: row.object_name,
    status: row.status, stage: row.stage, providerOperation: providerHandle(row),
    secretId: row.destination_secret_id ?? undefined, secretVersion: row.destination_secret_version ?? undefined,
    secretRollout: effectiveSecretRollout(row.secret_rollout, row.rollout_change_status),
    rolloutChangeId: row.rollout_change_id ?? undefined,
    rolloutChangeStatus: row.rollout_change_status ?? undefined,
    rolloutAppliedAt: row.rollout_applied_at?.toISOString(), cleanupState: row.cleanup_state,
    recoveryCode: row.recovery_code ?? undefined,
    cutoverStrategy: row.cutover_strategy ?? undefined,
    maintenanceAcknowledged: row.maintenance_acknowledged ?? undefined,
    cutoverPlanChangeId: row.cutover_plan_change_id ?? undefined,
    cutoverPlanDigest: row.cutover_plan_digest ?? undefined,
    cutoverPlanDiff: row.cutover_plan_diff ?? undefined,
    cutoverPlanOutput: row.cutover_plan_output ?? undefined,
    cutoverConsumers: Array.isArray(row.cutover_consumers) ? row.cutover_consumers : undefined,
    cutoverApprovedBy: row.cutover_approved_by ?? undefined,
    cutoverApprovedAt: row.cutover_approved_at?.toISOString(),
    failureReason: row.failure_reason ?? undefined,
    ...(row.recovery_code === ADMIN_RECOVERY_CODES.GOOGLE_READ_BUSY && typeof row.recovery_evidence?.busyRead === 'string'
      ? { busyRead: row.recovery_evidence.busyRead } : {}),
    nextAttemptAt: row.reconcile_after?.toISOString(),
    createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
    completedAt: row.completed_at?.toISOString(),
  };
}

function providerHandle(row: MutationRow): CloudSqlOperationHandle | undefined {
  if (row.provider_operation_project && row.provider_operation_name) {
    return { projectId: row.provider_operation_project, operationName: row.provider_operation_name };
  }
}

export function adminTarget(row: MutationRow): DatabaseTarget {
  return {
    organizationId: row.organization_id, id: row.database_id, cloudTargetId: row.cloud_target_id,
    projectId: row.project_id, name: row.instance_name, region: row.region,
    applicationId: row.application_id, environmentId: row.environment_id,
    environmentName: row.environment_name, protectionTier: row.protection_tier,
    ...(row.install_id ? { installId: row.install_id } : {}),
  };
}

export function validAdminHandle(value: unknown, projectId: string): value is CloudSqlOperationHandle {
  if (!value || typeof value !== 'object') return false;
  const handle = value as Partial<CloudSqlOperationHandle>;
  return handle.projectId === projectId && typeof handle.operationName === 'string' &&
    /^[a-zA-Z0-9._-]{1,256}$/.test(handle.operationName);
}

function validVersion(ref: SecretVersionReference, secretId: string) {
  return ref.secretId === secretId && /^[1-9][0-9]*$/.test(ref.secretVersion);
}

const NUMERIC_VERSION = /^[1-9][0-9]*$/;

function sha256Hex(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function extractConsumerSecretVersion(
  spec: Record<string, unknown> | null,
  secretId: string | null,
  appliedSecretVersion: string | null,
): string | null {
  if (!spec || !secretId) return appliedSecretVersion;
  const serialized = JSON.stringify(spec);
  if (serialized.includes(`"${secretId}"`) && /"version"\s*:\s*"latest"/i.test(serialized)) {
    return 'latest';
  }
  const secretRefs = spec.secrets;
  if (Array.isArray(secretRefs)) {
    for (const ref of secretRefs) {
      if (ref && typeof ref === 'object') {
        const entry = ref as Record<string, unknown>;
        if (entry.secretId === secretId || entry.name === secretId) {
          if (typeof entry.version === 'string' && entry.version.trim()) return entry.version.trim();
        }
      }
    }
  }
  return appliedSecretVersion;
}

export async function collectCutoverContext(
  db: Pool | PoolClient,
  organizationId: string,
  environmentId: string | null,
  secretId: string | null,
): Promise<{
  appliedSecretVersion: string | null;
  hasAppliedSecret: boolean;
  consumers: CutoverConsumerSnapshot[];
  hasLatestOrUnpinnedConsumer: boolean;
}> {
  if (!environmentId) {
    return { appliedSecretVersion: null, hasAppliedSecret: false, consumers: [], hasLatestOrUnpinnedConsumer: false };
  }
  let appliedSecretVersion: string | null = null;
  let hasAppliedSecret = false;
  if (secretId) {
    const { rows: [secretRow] } = await db.query<{ applied_spec: Record<string, unknown> | null }>(
      `SELECT applied_spec FROM managed_resources
       WHERE organization_id=$1 AND environment_id=$2 AND resource_type='secret' AND name=$3 AND status <> 'destroyed'`,
      [organizationId, environmentId, secretId],
    );
    if (secretRow?.applied_spec) {
      hasAppliedSecret = true;
      const version = secretRow.applied_spec.version;
      appliedSecretVersion = typeof version === 'string' && version.trim() ? version.trim() : null;
    }
  }

  const { rows: workloadRows } = await db.query<{
    id: string;
    resource_type: 'service' | 'job';
    name: string;
    spec: Record<string, unknown> | null;
    applied_spec: Record<string, unknown> | null;
  }>(
    `SELECT id, resource_type, name, spec, applied_spec
     FROM managed_resources
     WHERE organization_id=$1 AND environment_id=$2
       AND resource_type IN ('service', 'job')
       AND status <> 'destroyed'
       AND applied_spec IS NOT NULL
     ORDER BY resource_type, name, id`,
    [organizationId, environmentId],
  );

  let hasLatestOrUnpinnedConsumer = false;
  if (secretId && hasAppliedSecret && (!appliedSecretVersion || !NUMERIC_VERSION.test(appliedSecretVersion))) {
    hasLatestOrUnpinnedConsumer = true;
  }

  const consumers: CutoverConsumerSnapshot[] = workloadRows.map(workload => {
    const version = extractConsumerSecretVersion(workload.applied_spec ?? workload.spec, secretId, appliedSecretVersion);
    if (secretId && version !== null && !NUMERIC_VERSION.test(version)) {
      hasLatestOrUnpinnedConsumer = true;
    }
    return {
      resourceId: workload.id,
      resourceType: workload.resource_type,
      name: workload.name,
      secretVersion: version,
    };
  });

  return { appliedSecretVersion, hasAppliedSecret, consumers, hasLatestOrUnpinnedConsumer };
}

export async function computeLiveCutoverPlanState(
  db: Pool | PoolClient,
  row: MutationRow,
): Promise<{
  planDigest: string;
  consumers: CutoverConsumerSnapshot[];
  planStatus: string | null;
  validForApproval: boolean;
  reason?: string;
}> {
  const { consumers, hasLatestOrUnpinnedConsumer } = await collectCutoverContext(
    db,
    row.organization_id,
    row.environment_id,
    row.destination_secret_id,
  );
  const { rows: [envRow] } = row.environment_id
    ? await db.query<{ protection_tier: string | null }>(
        'SELECT protection_tier FROM environments WHERE organization_id=$1 AND id=$2',
        [row.organization_id, row.environment_id],
      )
    : { rows: [{ protection_tier: row.protection_tier }] };
  const currentProtectionTier = envRow?.protection_tier ?? row.protection_tier ?? null;

  if (row.cutover_strategy === 'managed_maintenance') {
    if (!row.cutover_plan_change_id) {
      return { planDigest: '', consumers, planStatus: null, validForApproval: false, reason: 'Prepared rollout plan is missing.' };
    }
    if (hasLatestOrUnpinnedConsumer) {
      return {
        planDigest: '',
        consumers,
        planStatus: null,
        validForApproval: false,
        reason: 'Consumers or bound secret no longer use numeric secret versions.',
      };
    }
    const { rows: [changeRow] } = await db.query<{
      status: string;
      plan_ref: string | null;
      plan_output: string | null;
      diff_summary: unknown;
      held_for_admin_mutation_id: string | null;
    }>(
      `SELECT status, plan_ref, plan_output, diff_summary, held_for_admin_mutation_id
       FROM structural_changes WHERE organization_id=$1 AND id=$2`,
      [row.organization_id, row.cutover_plan_change_id],
    );
    if (!changeRow || changeRow.held_for_admin_mutation_id !== row.id) {
      return { planDigest: '', consumers, planStatus: changeRow?.status ?? null, validForApproval: false, reason: 'The prepared change no longer matches this database change.' };
    }
    if (changeRow.status !== 'awaiting_confirmation' || !changeRow.plan_ref) {
      return {
        planDigest: '',
        consumers,
        planStatus: changeRow.status,
        validForApproval: false,
        reason: `The prepared change is "${changeRow.status}" instead of waiting for your approval.`,
      };
    }
    const planDigest = sha256Hex({
      mode: 'managed_maintenance',
      changeId: row.cutover_plan_change_id,
      planRef: changeRow.plan_ref,
      planOutput: changeRow.plan_output ?? '',
      diffSummary: changeRow.diff_summary ?? null,
      secretId: row.destination_secret_id,
      secretVersion: row.destination_secret_version,
      consumers,
      protectionTier: currentProtectionTier,
    });
    return { planDigest, consumers, planStatus: changeRow.status, validForApproval: true };
  }

  const planDigest = sha256Hex({
    mode: 'manual_maintenance',
    secretId: row.destination_secret_id,
    secretVersion: row.destination_secret_version,
    consumers,
    protectionTier: currentProtectionTier,
  });
  return { planDigest, consumers, planStatus: null, validForApproval: true };
}

export function computeCutoverApprovalDigest(input: {
  mutationId: string;
  planDigest: string;
  secretVersion: string | null;
  consumers: CutoverConsumerSnapshot[];
  actor: string;
  protectionTier: string | null;
}): string {
  return sha256Hex(input);
}

const actionNames = {
  create_database: 'database_created', delete_database: 'database_deleted',
  create_user: 'database_user_created', delete_user: 'database_user_deleted',
  rotate_password: 'database_password_rotated',
};

export async function auditAdminMutation(
  db: PoolClient,
  target: DatabaseTarget,
  actor: string,
  kind: MutationRow['kind'],
  outcome: string,
  name: string,
  mutationId: string,
  recoveryAction?: string,
  extraDetails?: Record<string, unknown>,
) {
  await db.query(`INSERT INTO audit_log
    (organization_id,cloud_target_id,application_id,environment_id,actor,action,outcome,details)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
  [target.organizationId, target.cloudTargetId, target.applicationId, target.environmentId,
    actor, actionNames[kind], outcome,
    { mutationId, databaseId: target.id, instanceName: target.name, name, recoveryAction, ...extraDetails }]);
}

export async function readAdminMutation(pool: Pool, organizationId: string, databaseId: string, id: string) {
  const { rows: [row] } = await pool.query<MutationRow>(
    `${adminMutationSelect} WHERE m.organization_id=$1 AND m.database_id=$2 AND m.id=$3`, [organizationId, databaseId, id]);
  if (!row) throw new DatabaseAdminError('Database mutation not found.', 404);
  return row;
}

export async function processAdminMutation(
  pool: Pool,
  port: DatabaseAdminPort,
  boss: PgBoss | undefined,
  initial: MutationRow,
  suppliedPassword?: string,
  dependencies?: DatabaseAdminExecutionDependencies,
) {
  let row = initial;
  const target = adminTarget(row);
  const lease = [row.organization_id, row.id, row.worker_lease_token];
  const expectedStageId = 'soldeck-stage-' + row.id.replaceAll('-', '');
  const confirmation = row.confirmed_by ? target.environmentName : undefined;
  const scoped = `WHERE organization_id=$1 AND id=$2 AND worker_lease_token=$3
    AND worker_lease_expires_at > clock_timestamp()`;

  async function save(fields: string, values: unknown[] = [], db: Pool | PoolClient = pool) {
    const { rows: [next] } = await db.query<MutationRow>(
      `UPDATE database_admin_mutations SET ${fields}, updated_at=clock_timestamp() ${scoped} RETURNING *`, [...lease, ...values]);
    if (!next) throw new LeaseLost();
    return (row = { ...row, ...next });
  }

  async function renew() {
    const result = await pool.query(`UPDATE database_admin_mutations
      SET worker_lease_expires_at=clock_timestamp()+interval '2 minutes' ${scoped}`, lease);
    if (!result.rowCount) throw new LeaseLost();
  }

  async function recover(code: string, stage = 'recovery_required') {
    await save("status='recovery_required', stage=$4, recovery_code=$5, reconcile_after=NULL", [stage, code]);
  }

  async function finish(
    status: 'failed' | 'succeeded',
    options?: {
      abandonedDestinationReason?: DestinationCandidateCleanupDecision['reason'];
      /** The failure was a read that stayed busy after the shared retries: its message (recovery code GOOGLE_READ_BUSY). */
      busyRead?: string | null;
    },
  ) {
    await adminTransaction(pool, async client => {
      // Cancel held, unapplied candidate plan and restore its secret spec BEFORE checking active references.
      if (status === 'failed' && row.cutover_plan_change_id) {
        await client.query(
          `UPDATE structural_changes
           SET status='failed',
               error_message='Cancelled because database password rotation failed before rollout release.',
               completed_at=clock_timestamp(), worker_lease_token=NULL, worker_lease_expires_at=NULL
           WHERE organization_id=$1 AND id=$2 AND held_for_admin_mutation_id=$3
             AND status IN ('planning','awaiting_confirmation')`,
          [row.organization_id, row.cutover_plan_change_id, row.id],
        );
        const { rows: [heldFailed] } = await client.query<{ resource_id: string; environment_id: string }>(
          `SELECT resource_id, environment_id
           FROM structural_changes
           WHERE organization_id=$1 AND id=$2 AND held_for_admin_mutation_id=$3 AND status='failed'`,
          [row.organization_id, row.cutover_plan_change_id, row.id],
        );
        if (heldFailed) {
          await client.query(
            `UPDATE managed_resources
             SET spec = COALESCE(applied_spec, spec),
                 status = CASE WHEN applied_spec IS NOT NULL THEN 'healthy' ELSE 'failed' END,
                 updated_at = clock_timestamp()
             WHERE organization_id=$1 AND environment_id=$2 AND id=$3`,
            [row.organization_id, heldFailed.environment_id, heldFailed.resource_id],
          );
        }
      }
      const evaluated = status === 'failed' && options?.abandonedDestinationReason
        ? await evaluateDestinationCandidateCleanup(client, row, options.abandonedDestinationReason)
        : { decision: undefined, holdReservation: false };
      const busyRead = status === 'failed' ? options?.busyRead ?? null : null;
      const evidence = {
        ...(row.recovery_evidence ?? {}),
        ...(evaluated.decision ? { destinationCandidateCleanup: evaluated.decision } : {}),
        ...(busyRead ? { busyRead } : {}),
      };
      const nextEvidence = Object.keys(evidence).length ? evidence : row.recovery_evidence ?? null;
      const scheduleCleanup = Boolean(evaluated.decision?.eligible);
      await save(`status=$4, stage='complete', completed_at=clock_timestamp(),
        reservation_released_at=CASE WHEN $7::boolean THEN reservation_released_at ELSE COALESCE(reservation_released_at,clock_timestamp()) END,
        reconcile_after=NULL,
        recovery_evidence=$5::jsonb,
        recovery_code=CASE WHEN $8::boolean THEN '${ADMIN_RECOVERY_CODES.GOOGLE_READ_BUSY}' ELSE recovery_code END,
        cleanup_state=CASE WHEN staging_secret_id IS NOT NULL OR $6::boolean THEN 'pending' ELSE 'not_required' END`,
      [status, nextEvidence ? JSON.stringify(nextEvidence) : null, scheduleCleanup, evaluated.holdReservation, Boolean(busyRead)], client);
      await auditAdminMutation(client, target, row.requested_by, row.kind, status, row.object_name, row.id);
    });
  }

  async function rememberStaging(ref: SecretVersionReference) {
    if (!validVersion(ref, expectedStageId)) {
      await recover('STAGING_SECRET_VERSION_INVALID');
      return;
    }
    await save("stage='secret_staged', staging_secret_id=$4, staging_secret_version=$5, cleanup_state='pending'",
      [ref.secretId, ref.secretVersion]);
  }

  function stagingReference(): SecretVersionReference | undefined {
    if (row.staging_secret_id && row.staging_secret_version) {
      return { secretId: row.staging_secret_id, secretVersion: row.staging_secret_version };
    }
  }

  async function validate() {
    if (row.destination_secret_id) await port.validateDestinationSecret?.(target, row.destination_secret_id, confirmation);
    if (row.kind === 'rotate_password' || row.kind === 'delete_user') {
      const matches = (await port.listUsers(target)).filter(user =>
        user.name === row.object_name && (row.user_host === null || row.user_host === user.host));
      if (matches.length > 1) throw new DatabaseAdminError('Specify the host of the database user.');
      if (!matches.length) throw new DatabaseAdminError('Database user not found.', 404);
      if (row.kind === 'rotate_password' && matches[0].type !== 'BUILT_IN') {
        throw new DatabaseAdminError('IAM users do not have database passwords.');
      }
      await save('user_host=$4', [matches[0].host ?? null]);
    }
    if (row.kind === 'rotate_password' && row.cutover_strategy === 'managed_maintenance') {
      if (!row.environment_id || !row.destination_secret_id) {
        throw new DatabaseAdminError('Managed maintenance cutover requires a Managed Database and Managed Secret.');
      }
      if (!boss) {
        throw new DatabaseAdminError('Background job queue is unavailable for managed maintenance cutover.', 503);
      }
      const cutover = await collectCutoverContext(pool, row.organization_id, row.environment_id, row.destination_secret_id);
      if (!cutover.hasAppliedSecret) {
        throw new DatabaseAdminError(
          'Managed maintenance cutover requires an applied Managed Secret; apply the secret first or use manual_maintenance.',
          409,
        );
      }
      if (cutover.hasLatestOrUnpinnedConsumer) {
        throw new DatabaseAdminError(
          'Managed maintenance cutover requires numeric secret versions on the bound secret and consumers; pin numeric versions or select manual_maintenance.',
          400,
        );
      }
    }
    if (row.kind === 'create_user' && row.user_type !== 'BUILT_IN' && !(await port.details(target)).iamAuthEnabled) {
      throw new DatabaseAdminError('Enable IAM database authentication on this instance first.');
    }
  }

  async function publishDestinationSecret(onDefinitiveFailure: 'retry_sql_succeeded' | 'fail_before_sql') {
    const secretId = row.destination_secret_id!;
    const password = await port.readStagedPassword(target, stagingReference()!);
    await save("stage='publishing_secret'");
    let published: SecretVersionReference;
    try {
      published = await port.publishDestinationPassword(target, secretId, password, confirmation);
    } catch (error) {
      if (error instanceof DatabaseAdminError || (error instanceof DatabaseAdminProviderError && error.definitive)) {
        if (onDefinitiveFailure === 'fail_before_sql') {
          // Cloud SQL has not changed. A read that stayed busy says which read, so the user waits and tries again.
          await finish('failed', { busyRead: unavailableReadMessage(error) });
        } else {
          await save(`stage='sql_succeeded', ${retry}`);
        }
      } else {
        await recover(ADMIN_RECOVERY_CODES.SECRET_PUBLICATION_AMBIGUOUS);
      }
      return;
    }
    if (!validVersion(published, secretId)) {
      await recover(ADMIN_RECOVERY_CODES.SECRET_PUBLICATION_AMBIGUOUS);
      return;
    }
    const provenance = makeDestinationVersionProvenance('created_by_mutation', row.id, secretId, published.secretVersion);
    await save(
      `stage='secret_published', destination_secret_version=$4,
       metadata=COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('destinationVersionProvenance', $5::jsonb)`,
      [published.secretVersion, JSON.stringify(provenance)],
    );
  }

  async function prepareRotationCutover() {
    if (row.cutover_strategy === 'managed_maintenance') {
      const environmentId = row.environment_id!;
      const secretId = row.destination_secret_id!;
      if (!row.cutover_plan_change_id) {
        if (!boss) {
          await finish('failed', { abandonedDestinationReason: 'cutover_plan_failed' });
          return;
        }
        try {
          await managedResources(pool, boss, row.organization_id).upsertResource(
            environmentId,
            'secret',
            secretId,
            null,
            (_environment, current) => {
              if (!current?.appliedSpec) throw new DatabaseAdminError('Managed Secret has no applied configuration.', 409);
              return { ...current.spec, name: secretId, hasValue: true, version: row.destination_secret_version };
            },
            async (client, change) => {
              await save(
                "stage='preparing_cutover', cutover_plan_change_id=$4, rollout_change_id=$4, secret_rollout='awaiting_confirmation'",
                [change.id],
                client,
              );
            },
            { bypassAdminMutationId: row.id, holdAfterPlan: true, confirmOverrides: new Set(row.confirmed_overrides ?? []) },
          );
        } catch (error) {
          if (error instanceof LeaseLost) throw error;
          await finish('failed', { abandonedDestinationReason: 'cutover_plan_failed' });
          return;
        }
      }

      const planState = await computeLiveCutoverPlanState(pool, row);
      if (planState.planStatus === 'planning') {
        await save(`stage='preparing_cutover', ${retry}`);
        return;
      }
      if (planState.planStatus === 'failed' || planState.planStatus === 'recovery_required') {
        await finish('failed', { abandonedDestinationReason: 'cutover_plan_failed' });
        return;
      }
      if (!planState.validForApproval) {
        await finish('failed', { abandonedDestinationReason: 'cutover_plan_failed' });
        return;
      }
      await save(
        `status='recovery_required', stage='awaiting_cutover_approval', recovery_code=$4,
         cutover_plan_digest=$5, cutover_consumers=$6::jsonb, reconcile_after=NULL`,
        [ADMIN_RECOVERY_CODES.CUTOVER_APPROVAL_REQUIRED, planState.planDigest, JSON.stringify(planState.consumers)],
      );
      return;
    }

    // manual_maintenance strategy: prepare approval digest before SQL mutation.
    const planState = await computeLiveCutoverPlanState(pool, row);
    await save(
      `status='recovery_required', stage='awaiting_cutover_approval', recovery_code=$4,
       cutover_plan_digest=$5, cutover_consumers=$6::jsonb, secret_rollout='manual_required', reconcile_after=NULL`,
      [ADMIN_RECOVERY_CODES.CUTOVER_APPROVAL_REQUIRED, planState.planDigest, JSON.stringify(planState.consumers)],
    );
  }

  async function verifyRotationApprovalBeforeSql(): Promise<boolean> {
    if (!row.cutover_approved_by || !row.cutover_approved_at || !row.cutover_approval_digest || !row.cutover_plan_digest) {
      await save(
        `status='recovery_required', stage='awaiting_cutover_approval', recovery_code=$4,
         cutover_approved_by=NULL, cutover_approved_at=NULL, cutover_approval_digest=NULL, reconcile_after=NULL`,
        [ADMIN_RECOVERY_CODES.CUTOVER_APPROVAL_REQUIRED],
      );
      return false;
    }
    const live = await computeLiveCutoverPlanState(pool, row);
    const { rows: [envRow] } = row.environment_id
      ? await pool.query<{ protection_tier: string | null }>(
          'SELECT protection_tier FROM environments WHERE organization_id=$1 AND id=$2',
          [row.organization_id, row.environment_id],
        )
      : { rows: [{ protection_tier: row.protection_tier }] };
    const currentProtectionTier = envRow?.protection_tier ?? row.protection_tier ?? null;
    const expectedApprovalDigest = computeCutoverApprovalDigest({
      mutationId: row.id,
      planDigest: live.planDigest,
      secretVersion: row.destination_secret_version,
      consumers: live.consumers,
      actor: row.cutover_approved_by,
      protectionTier: currentProtectionTier,
    });
    if (
      !live.validForApproval ||
      live.planDigest !== row.cutover_plan_digest ||
      expectedApprovalDigest !== row.cutover_approval_digest
    ) {
      await save(
        `status='recovery_required', stage='awaiting_cutover_approval', recovery_code=$4,
         cutover_approved_by=NULL, cutover_approved_at=NULL, cutover_approval_digest=NULL,
         cutover_plan_digest=CASE WHEN $5 <> '' THEN $5 ELSE cutover_plan_digest END,
         cutover_consumers=$6::jsonb, reconcile_after=NULL`,
        [ADMIN_RECOVERY_CODES.CUTOVER_APPROVAL_REQUIRED, live.planDigest, JSON.stringify(live.consumers)],
      );
      return false;
    }
    return true;
  }

  async function invalidateApprovalAndPause() {
    await save(
      `status='recovery_required', stage='awaiting_cutover_approval', recovery_code=$4,
       cutover_approved_by=NULL, cutover_approved_at=NULL, cutover_approval_digest=NULL, reconcile_after=NULL`,
      [ADMIN_RECOVERY_CODES.CUTOVER_APPROVAL_REQUIRED],
    );
  }

  async function verifyPreSqlRotationReadiness(password: string): Promise<boolean> {
    if (row.destination_secret_id) {
      if (
        !row.destination_secret_version ||
        !/^[1-9][0-9]*$/.test(row.destination_secret_version) ||
        !port.verifyDestinationSecretVersion
      ) {
        await invalidateApprovalAndPause();
        return false;
      }
      try {
        await port.verifyDestinationSecretVersion(
          target,
          { secretId: row.destination_secret_id, secretVersion: row.destination_secret_version },
          password,
        );
      } catch {
        await invalidateApprovalAndPause();
        return false;
      }
    }

    if (row.cutover_strategy === 'managed_maintenance') {
      if (!row.cutover_plan_change_id || !row.environment_id || !dependencies?.verifyPlanBundle) {
        await invalidateApprovalAndPause();
        return false;
      }
      const { rows: [changeRow] } = await pool.query<{
        id: string;
        resource_id: string;
        action: 'plan_apply' | 'destroy';
        status: string;
        plan_ref: string | null;
        held_for_admin_mutation_id: string | null;
      }>(
        `SELECT id, resource_id, action, status, plan_ref, held_for_admin_mutation_id
         FROM structural_changes WHERE organization_id=$1 AND id=$2`,
        [row.organization_id, row.cutover_plan_change_id],
      );
      if (
        !changeRow ||
        changeRow.held_for_admin_mutation_id !== row.id ||
        changeRow.status !== 'awaiting_confirmation' ||
        !changeRow.plan_ref
      ) {
        await invalidateApprovalAndPause();
        return false;
      }
      try {
        await dependencies.verifyPlanBundle(
          {
            changeId: changeRow.id,
            organizationId: row.organization_id,
            environmentId: row.environment_id,
            projectId: target.projectId,
            region: target.region,
            protectionTier: target.protectionTier ?? undefined,
            cloudTargetId: target.cloudTargetId,
            resourceId: changeRow.resource_id,
            action: changeRow.action,
          },
          changeRow.plan_ref,
        );
      } catch {
        await invalidateApprovalAndPause();
        return false;
      }
    }

    // Recheck mutation ownership and approval context immediately before recording submitting.
    await renew();
    return verifyRotationApprovalBeforeSql();
  }

  async function submit() {
    const staged = stagingReference();
    const password = staged ? await port.readStagedPassword(target, staged) : suppliedPassword;
    const name = row.object_name;
    const host = row.user_host ?? undefined;
    let input: DatabaseAdminMutationInput;
    switch (row.kind) {
      case 'create_database': {
        const charset = typeof row.metadata?.charset === 'string' && row.metadata.charset ? row.metadata.charset : undefined;
        const collation = typeof row.metadata?.collation === 'string' && row.metadata.collation ? row.metadata.collation : undefined;
        input = {
          kind: row.kind,
          name,
          ...(charset ? { charset } : {}),
          ...(collation ? { collation } : {}),
        };
        break;
      }
      case 'delete_database': input = { kind: row.kind, name }; break;
      case 'delete_user': input = { kind: row.kind, name, host }; break;
      case 'create_user':
        if (row.user_type === 'BUILT_IN' && password === undefined) return recover(ADMIN_RECOVERY_CODES.PASSWORD_REENTRY_REQUIRED);
        input = { kind: row.kind, user: { name: typeof row.metadata?.iamEmail === 'string' ? row.metadata.iamEmail : name, type: row.user_type!, ...(host ? { host } : {}) }, password };
        break;
      case 'rotate_password':
        if (!(await verifyRotationApprovalBeforeSql())) return;
        if (password === undefined) return recover(ADMIN_RECOVERY_CODES.PASSWORD_REENTRY_REQUIRED);
        if (!(await verifyPreSqlRotationReadiness(password))) return;
        input = { kind: row.kind, name, host, password };
        break;
    }
    await save("stage='submitting', submission_started_at=clock_timestamp()");
    let handle: CloudSqlOperationHandle;
    try {
      handle = await port.submitMutation(target, input);
    } catch (error) {
      if (error instanceof DatabaseAdminProviderError && error.definitive) {
        await finish('failed', { abandonedDestinationReason: 'sql_definitive_rejection' });
      } else {
        await recover(ADMIN_RECOVERY_CODES.SQL_SUBMISSION_UNKNOWN, 'submission_unknown');
      }
      return;
    }
    if (!validAdminHandle(handle, target.projectId)) return recover(ADMIN_RECOVERY_CODES.SQL_SUBMISSION_UNKNOWN, 'submission_unknown');
    await save("stage='polling', provider_operation_project=$4, provider_operation_name=$5",
      [handle.projectId, handle.operationName]);
  }

  async function rolloutForCreateUser() {
    const environmentId = row.environment_id;
    const secretId = row.destination_secret_id!;
    if (row.rollout_change_id || !environmentId) return;
    const { rows: [existing] } = await pool.query<{ applied_spec: object | null }>(
      `SELECT applied_spec FROM managed_resources WHERE organization_id=$1 AND environment_id=$2
       AND resource_type='secret' AND name=$3 AND status <> 'destroyed'`, [row.organization_id, environmentId, secretId]);
    if (!existing?.applied_spec) return;
    if (boss) {
      try {
        await managedResources(pool, boss, row.organization_id).upsertResource(environmentId, 'secret', secretId, null,
          (_environment, current) => {
            if (!current?.appliedSpec) throw new DatabaseAdminError('Managed Secret has no applied configuration.', 409);
            return { ...current.spec, name: secretId, hasValue: true, version: row.destination_secret_version };
          },
          async (client, change) => {
            // Only a first guess: whether the change waits is known once it is planned (review, an
            // outside change), so readers take the label from the change (effectiveSecretRollout).
            await save('rollout_change_id=$4, secret_rollout=$5',
              [change.id, target.protectionTier === 'protected' ? 'awaiting_confirmation' : 'queued'], client);
          }, { confirmOverrides: new Set(row.confirmed_overrides ?? []) });
        return;
      } catch (error) {
        if (error instanceof LeaseLost) throw error;
        const current = await readAdminMutation(pool, row.organization_id, row.database_id, row.id);
        if (current.rollout_change_id) return;
      }
    }
    await save("secret_rollout='manual_required'");
  }

  async function executeApprovedRotationRollout() {
    if (row.cutover_strategy === 'manual_maintenance') {
      await save(
        "status='recovery_required', stage='awaiting_manual_cutover', recovery_code=$4, secret_rollout='manual_required', reconcile_after=NULL",
        [ADMIN_RECOVERY_CODES.MANUAL_CUTOVER_REQUIRED],
      );
      return;
    }
    const changeId = row.rollout_change_id ?? row.cutover_plan_change_id;
    if (!changeId || !boss) {
      await recover(ADMIN_RECOVERY_CODES.CUTOVER_ROLLOUT_FAILED, 'rolling_out');
      return;
    }
    try {
      await managedResources(pool, boss, row.organization_id).releasePreparedCutoverChange(
        changeId,
        row.id,
        row.cutover_approved_by ?? row.requested_by,
      );
      await save(`stage='rolling_out', secret_rollout='queued', ${retry}`);
    } catch (error) {
      if (error instanceof LeaseLost) throw error;
      // Check if it was already released before a restart.
      const { rows: [change] } = await pool.query<{ status: string }>(
        'SELECT status FROM structural_changes WHERE organization_id=$1 AND id=$2',
        [row.organization_id, changeId],
      );
      if (change && ['applying', 'succeeded', 'planning'].includes(change.status)) {
        await save(`stage='rolling_out', secret_rollout='queued', ${retry}`);
      } else {
        await recover(ADMIN_RECOVERY_CODES.CUTOVER_ROLLOUT_FAILED, 'rolling_out');
      }
    }
  }

  async function pollRotationRollout() {
    const changeId = row.rollout_change_id ?? row.cutover_plan_change_id;
    if (!changeId) {
      await recover(ADMIN_RECOVERY_CODES.CUTOVER_ROLLOUT_FAILED, 'rolling_out');
      return;
    }
    const { rows: [change] } = await pool.query<{ status: string; completed_at: Date | null }>(
      'SELECT status, completed_at FROM structural_changes WHERE organization_id=$1 AND id=$2',
      [row.organization_id, changeId],
    );
    if (!change) {
      await recover(ADMIN_RECOVERY_CODES.CUTOVER_ROLLOUT_FAILED, 'rolling_out');
      return;
    }
    if (change.status === 'succeeded') {
      await save('rollout_applied_at=COALESCE(rollout_applied_at, $4)', [change.completed_at ?? new Date()]);
      await finish('succeeded');
      return;
    }
    // A discarded app update (someone chose not to apply it) stops here like a failed one.
    if (change.status === 'failed' || change.status === 'recovery_required' || change.status === 'discarded') {
      await recover(ADMIN_RECOVERY_CODES.CUTOVER_ROLLOUT_FAILED, 'rolling_out');
      return;
    }
    if (change.status === 'awaiting_confirmation') {
      await save(`secret_rollout='awaiting_confirmation', ${retry}`);
      return;
    }
    await save(`secret_rollout='queued', ${retry}`);
  }

  async function verifyNonRotationObjectPostcondition(): Promise<boolean> {
    try {
      if (row.kind === 'create_database') {
        const databases = await port.listDatabases(target);
        if (databases.some(db => db.name === row.object_name)) return true;
      } else if (row.kind === 'delete_database') {
        const databases = await port.listDatabases(target);
        if (!databases.some(db => db.name === row.object_name)) return true;
      } else if (row.kind === 'create_user') {
        const users = await port.listUsers(target);
        const matched = users.some(u =>
          u.name === row.object_name &&
          (!row.user_type || u.type === row.user_type) &&
          (row.user_host === null || u.host === row.user_host),
        );
        if (matched) return true;
      } else if (row.kind === 'delete_user') {
        const users = await port.listUsers(target);
        const stillPresent = users.some(u =>
          u.name === row.object_name &&
          (row.user_host === null || u.host === row.user_host),
        );
        if (!stillPresent) return true;
      } else {
        return true;
      }
    } catch {
      await save(retry);
      return false;
    }
    // Definitive postcondition mismatch: enter submission_unknown recovery, retaining reservation & staging.
    await recover(ADMIN_RECOVERY_CODES.SQL_SUBMISSION_UNKNOWN, 'submission_unknown');
    return false;
  }

  const heartbeat = setInterval(() => void renew().catch(() => {}), 20_000);
  heartbeat.unref();
  try {
    const isCutoverRotation = row.kind === 'rotate_password';

    if (row.status === 'running' && (row.stage === 'reserved' || row.stage === 'validating')) {
      await save("stage='validating'");
      try {
        await validate();
      } catch (error) {
        if (!(error instanceof DatabaseAdminError)) throw error;
        await finish('failed');
        throw error;
      }
      if (row.destination_secret_id && suppliedPassword !== undefined) {
        await save("stage='staging_secret'");
        await rememberStaging(await port.stagePassword(target, row.id, suppliedPassword));
      } else if (isCutoverRotation && row.destination_secret_id && !stagingReference()) {
        await recover(ADMIN_RECOVERY_CODES.PASSWORD_REENTRY_REQUIRED);
      }
    } else if (row.status === 'running' && row.stage === 'staging_secret') {
      const { versions } = await port.inspectStagingSecret(target, row.id);
      if (versions.length === 1) await rememberStaging(versions[0]);
      else await recover(versions.length ? ADMIN_RECOVERY_CODES.STAGING_SECRET_AMBIGUOUS : ADMIN_RECOVERY_CODES.PASSWORD_REENTRY_REQUIRED);
    } else if (row.status === 'running' && row.stage === 'submitting') {
      await recover(ADMIN_RECOVERY_CODES.SQL_SUBMISSION_UNKNOWN, 'submission_unknown');
    } else if (row.status === 'running' && row.stage === 'publishing_secret') {
      await recover(ADMIN_RECOVERY_CODES.SECRET_PUBLICATION_AMBIGUOUS);
    }

    if (isCutoverRotation) {
      // Cutover rotation: publish candidate secret BEFORE SQL, prepare plan, pause for explicit cutover approval.
      if (row.status === 'running' && row.stage === 'secret_staged' && row.destination_secret_id && !row.destination_secret_version) {
        await publishDestinationSecret('fail_before_sql');
      }
      if (
        row.status === 'running' &&
        (row.stage === 'secret_published' ||
          row.stage === 'preparing_cutover' ||
          (row.stage === 'validating' && !row.destination_secret_id))
      ) {
        if (!row.cutover_approved_at) {
          await prepareRotationCutover();
        } else {
          await save("stage='cutover_approved'");
        }
      }
      if (row.status === 'running' && row.stage === 'cutover_approved') {
        await submit();
      }
      if (row.status === 'running' && row.stage === 'polling') {
        const handle = providerHandle(row)!;
        const snapshot = await port.getCloudSqlOperation(handle);
        if (snapshot.handle.projectId !== handle.projectId || snapshot.handle.operationName !== handle.operationName ||
            (snapshot.status === 'DONE' && !Array.isArray(snapshot.errors))) {
          await save(retry);
          return;
        }
        if (snapshot.status !== 'DONE') {
          await save(retry);
          return;
        }
        if (snapshot.errors.length) await finish('failed', { abandonedDestinationReason: 'sql_operation_failed' });
        else await save("stage='sql_succeeded'");
      }
      if (row.status === 'running' && row.stage === 'sql_succeeded') {
        await executeApprovedRotationRollout();
      }
      if (row.status === 'running' && row.stage === 'rolling_out') {
        await pollRotationRollout();
      }
    } else {
      // Non-rotation mutations (create/delete DB, create/delete user).
      if (row.status === 'running' && ['validating', 'secret_staged'].includes(row.stage)) await submit();
      if (row.status === 'running' && row.stage === 'polling') {
        const handle = providerHandle(row)!;
        const snapshot = await port.getCloudSqlOperation(handle);
        if (snapshot.handle.projectId !== handle.projectId || snapshot.handle.operationName !== handle.operationName ||
            (snapshot.status === 'DONE' && !Array.isArray(snapshot.errors))) {
          await save(retry);
          return;
        }
        if (snapshot.status !== 'DONE') {
          await save(retry);
          return;
        }
        if (snapshot.errors.length) await finish('failed', { abandonedDestinationReason: 'sql_operation_failed' });
        else if (await verifyNonRotationObjectPostcondition()) await save("stage='sql_succeeded'");
      }
      if (row.status === 'running' && row.stage === 'sql_succeeded') {
        if (await verifyNonRotationObjectPostcondition()) {
          if (row.destination_secret_id) await publishDestinationSecret('retry_sql_succeeded');
          else await finish('succeeded');
        }
      }
      if (row.status === 'running' && row.stage === 'secret_published') {
        await save("stage='rollout_pending', reservation_released_at=clock_timestamp()");
      }
      if (row.status === 'running' && row.stage === 'rollout_pending') {
        await rolloutForCreateUser();
        await finish('succeeded');
      }
    }

    const staged = stagingReference();
    if ((row.status === 'succeeded' || row.status === 'failed') &&
        (row.cleanup_state === 'pending' || row.cleanup_state === 'failed')) {
      try {
        await renew();
        const versions = staged ? [staged] : (await port.inspectStagingSecret(target, row.id, true)).versions;
        for (const version of versions) {
          if (!validVersion(version, expectedStageId)) throw new DatabaseAdminError('Invalid staging secret version.');
          await renew();
          await port.cleanupStagingSecret(target, version);
        }
        const pendingDestCleanup = row.status === 'failed' ? readRawPendingDestinationCleanup(row) : undefined;
        if (pendingDestCleanup) {
          const provenance = readDestinationVersionProvenance(row);
          if (provenance?.kind !== 'created_by_mutation') {
            const retainedEvidence = {
              ...(row.recovery_evidence ?? {}),
              destinationCandidateCleanup: {
                ...pendingDestCleanup,
                eligible: false,
                status: 'retained' as const,
                retainedReason: provenance?.kind === 'adopted_existing' ? 'adopted_existing' : 'unknown_provenance',
                completed: true,
              },
            };
            await save(
              "recovery_evidence=$4::jsonb, reservation_released_at=COALESCE(reservation_released_at,clock_timestamp())",
              [JSON.stringify(retainedEvidence)],
            );
          } else if (row.reservation_released_at) {
            // Legacy cleanup jobs whose reservation was already released must not disable without active exclusion.
            const retainedEvidence = {
              ...(row.recovery_evidence ?? {}),
              destinationCandidateCleanup: {
                ...pendingDestCleanup,
                eligible: false,
                status: 'retained' as const,
                retainedReason: 'reservation_already_released',
                completed: true,
              },
            };
            await save("recovery_evidence=$4::jsonb", [JSON.stringify(retainedEvidence)]);
          } else {
            let checkOutcome: 'ok' | 'active_reference' | 'reservation_released' | 'error';
            try {
              checkOutcome = await adminTransaction(pool, async client => {
                await lockPhysicalSecretCleanup(client, row.project_id, pendingDestCleanup.secretId);
                // Re-verify active lease + held reservation and renew lease atomically under physical secret exclusion.
                const renewed = await client.query<{ reservation_released_at: Date | null }>(
                  `UPDATE database_admin_mutations
                   SET worker_lease_expires_at=clock_timestamp()+interval '2 minutes' ${scoped}
                   RETURNING reservation_released_at`,
                  lease,
                );
                if (!renewed.rowCount) throw new LeaseLost();
                if (renewed.rows[0].reservation_released_at !== null) return 'reservation_released';
                const referenced = await hasActiveSecretVersionReference(
                  client,
                  row.project_id,
                  pendingDestCleanup.secretId,
                  pendingDestCleanup.secretVersion,
                  row.id,
                );
                return referenced ? 'active_reference' : 'ok';
              });
            } catch (error) {
              if (error instanceof LeaseLost) throw error;
              checkOutcome = 'error';
            }
            if (checkOutcome !== 'ok') {
              const retainedReason =
                checkOutcome === 'reservation_released'
                  ? 'reservation_already_released'
                  : checkOutcome === 'error'
                    ? 'reference_check_failed'
                    : 'active_reference';
              const retainedEvidence = {
                ...(row.recovery_evidence ?? {}),
                destinationCandidateCleanup: {
                  ...pendingDestCleanup,
                  eligible: false,
                  status: 'retained' as const,
                  retainedReason,
                  completed: true,
                },
              };
              await save(
                "recovery_evidence=$4::jsonb, reservation_released_at=COALESCE(reservation_released_at,clock_timestamp())",
                [JSON.stringify(retainedEvidence)],
              );
            } else {
              if (!port.disableDestinationSecretVersion) {
                throw new DatabaseAdminError('Destination secret disable capability is unavailable.');
              }
              // Durable row holds reservation_released_at IS NULL + eligible=true across this HTTP call, blocking any new references in this physical project.
              await port.disableDestinationSecretVersion(target, {
                secretId: pendingDestCleanup.secretId,
                secretVersion: pendingDestCleanup.secretVersion,
              });
              const completedEvidence = {
                ...(row.recovery_evidence ?? {}),
                destinationCandidateCleanup: {
                  ...pendingDestCleanup,
                  status: 'disabled' as const,
                  completed: true,
                },
              };
              await save(
                "recovery_evidence=$4::jsonb, reservation_released_at=COALESCE(reservation_released_at,clock_timestamp())",
                [JSON.stringify(completedEvidence)],
              );
            }
          }
        }
        await save("cleanup_state='complete', reconcile_after=NULL, reservation_released_at=COALESCE(reservation_released_at,clock_timestamp())");
      } catch (error) {
        if (error instanceof LeaseLost) throw error;
        await save(`cleanup_state='failed', ${retry}`);
      }
    }
  } catch (error) {
    if (error instanceof LeaseLost) return;
    if (error instanceof DatabaseAdminError && row.status === 'failed') throw error;
    await save(retry).catch(() => {});
  } finally {
    clearInterval(heartbeat);
    await pool.query(`UPDATE database_admin_mutations
      SET worker_lease_token=NULL, worker_lease_expires_at=NULL ${scoped}`, lease);
  }
}

const ready = `(status='running' OR (status IN ('succeeded','failed') AND cleanup_state IN ('pending','failed')))
  AND (worker_lease_expires_at IS NULL OR worker_lease_expires_at <= clock_timestamp())
  AND (reconcile_after IS NULL OR reconcile_after <= clock_timestamp())`;

export async function claimAdminMutation(pool: Pool, organizationId: string, id: string) {
  const leaseToken = randomUUID();
  const { rows: [claim] } = await pool.query<{ database_id: string }>(`UPDATE database_admin_mutations
    SET worker_lease_token=$3, worker_lease_expires_at=clock_timestamp()+interval '2 minutes'
    WHERE organization_id=$1 AND id=$2 AND ${ready} RETURNING database_id`, [organizationId, id, leaseToken]);
  if (!claim) return undefined;
  const { rows: [row] } = await pool.query<MutationRow>(
    `${adminMutationSelect} WHERE m.organization_id=$1 AND m.database_id=$2 AND m.id=$3 AND m.worker_lease_token=$4`,
    [organizationId, claim.database_id, id, leaseToken]);
  return row;
}

export async function reconcileDatabaseAdminMutations(
  pool: Pool,
  port: DatabaseAdminPort,
  boss?: PgBoss,
  dependencies?: DatabaseAdminExecutionDependencies,
) {
  // Changes in projects the signed-in account cannot reach wait for an account that can.
  const hidden = boss ? await backgroundHiddenTargets(boss) : [];
  const { rows } = await pool.query<{ organization_id: string; id: string }>(`SELECT organization_id,id
    FROM database_admin_mutations WHERE ${ready} AND NOT (cloud_target_id = ANY($1::uuid[]))
    ORDER BY reconcile_after NULLS FIRST, created_at LIMIT 50`, [hidden]);
  for (const item of rows) {
    const claim = await claimAdminMutation(pool, item.organization_id, item.id);
    if (claim) await processAdminMutation(pool, port, boss, claim, undefined, dependencies).catch(() => {});
  }
}

export async function runDatabaseAdminWorker(
  pool: Pool,
  boss: PgBoss,
  port: DatabaseAdminPort,
  dependencies?: DatabaseAdminExecutionDependencies,
) {
  await boss.createQueue(queue);
  await boss.schedule(queue, '* * * * *');
  await runBackgroundSweep(boss, queue, () => reconcileDatabaseAdminMutations(pool, port, boss, dependencies));
  // A Blueprint launch's database user, logical database and generated secret values (docs/blueprints.md).
  await runBlueprintSetupWorker(pool, boss, port);
}
