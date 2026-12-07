/**
 * Unified resource & deployment status model for Soldeck.
 *
 * Every surface that shows a resource or deployment status (Resources rows, Map list & diagram,
 * Deployments sources & history, Cost & Billing / teardown audit lists, Overview KPIs & attention,
 * detail page headers, and activity where it shows resource state) maps through this module so the
 * same resource never shows two different words.
 *
 * Event / operation outcomes (`Succeeded`, `Failed`, `Queued`, `Running`, `Awaiting approval`)
 * remain their own event vocabulary in `lib/activity.ts` and `lib/audit-labels.ts`, because they
 * describe an action run rather than a resource's steady state.
 */
import type {
  CloudAuditItem,
  Deployment,
  ManagedResource,
  ObservedCondition,
  OperationRecord,
  OwnershipChange,
  StructuralChange,
} from '@soldeck/core';
import { deploymentWasStaged } from '../components/services/deployment-outcome';

export type StatusTone = 'success' | 'progress' | 'warning' | 'danger' | 'neutral' | 'info';

/** Small closed set of canonical resource and deployment states. */
export type StatusState =
  | 'healthy'
  | 'live'
  | 'updating'
  | 'creating'
  | 'staged'
  | 'needs_attention'
  | 'needs_value'
  | 'failed'
  | 'stopped'
  | 'not_deployed'
  | 'superseded'
  | 'rolled_back'
  | 'cancelled'
  | 'removed'
  | 'unknown';

export interface StatusDefinition {
  readonly state: StatusState;
  readonly label: string;
  readonly tone: StatusTone;
  readonly explanation: string;
}

export interface ResourceStatus {
  readonly state: StatusState;
  readonly label: string;
  readonly tone: StatusTone;
  readonly explanation: string;
}

/**
 * The single closed vocabulary: each state has exactly one label, one badge tone,
 * and one default short explanation (shown as tooltip/title).
 */
export const STATUS_DEFINITIONS: Readonly<Record<StatusState, StatusDefinition>> = {
  healthy: {
    state: 'healthy',
    label: 'Healthy',
    tone: 'success',
    explanation: 'Running and healthy in Google Cloud.',
  },
  live: {
    state: 'live',
    label: 'Live',
    tone: 'success',
    explanation: 'The revision of this deployment is serving traffic.',
  },
  updating: {
    state: 'updating',
    label: 'Updating',
    tone: 'progress',
    explanation: 'A deployment, operation, or change is in progress.',
  },
  creating: {
    state: 'creating',
    label: 'Creating',
    tone: 'progress',
    explanation: 'Soldeck is creating this resource in Google Cloud.',
  },
  staged: {
    state: 'staged',
    label: 'Staged · not serving',
    tone: 'info',
    explanation: 'Deployed without traffic. Promote it to serve live traffic.',
  },
  needs_attention: {
    state: 'needs_attention',
    label: 'Needs attention',
    tone: 'warning',
    explanation: 'Needs review or action before it is ready.',
  },
  needs_value: {
    state: 'needs_value',
    label: 'Needs value',
    tone: 'info',
    explanation: 'Set a first value before Services and Jobs can use this Secret.',
  },
  failed: {
    state: 'failed',
    label: 'Failed',
    tone: 'danger',
    explanation: 'The latest change, deployment, or health check failed.',
  },
  stopped: {
    state: 'stopped',
    label: 'Stopped',
    tone: 'neutral',
    explanation: 'Provisioned in Google Cloud, currently stopped.',
  },
  not_deployed: {
    state: 'not_deployed',
    label: 'Not deployed',
    tone: 'neutral',
    explanation: 'Not yet provisioned or deployed in Google Cloud.',
  },
  superseded: {
    state: 'superseded',
    label: 'Superseded',
    tone: 'neutral',
    explanation: 'Replaced by a newer deployment.',
  },
  rolled_back: {
    state: 'rolled_back',
    label: 'Rolled back',
    tone: 'neutral',
    explanation: 'Traffic was moved back to an earlier revision.',
  },
  cancelled: {
    state: 'cancelled',
    label: 'Cancelled',
    tone: 'neutral',
    explanation: 'The run was cancelled before it finished.',
  },
  removed: {
    state: 'removed',
    label: 'Removed',
    tone: 'neutral',
    explanation: 'This resource has been removed.',
  },
  unknown: {
    state: 'unknown',
    label: 'Not checked',
    tone: 'neutral',
    explanation: 'Status has not been checked yet or could not be read.',
  },
};

/** Constructs a canonical status using the closed label + tone and an optional specific explanation. */
export function makeStatus(state: StatusState, explanation?: string): ResourceStatus {
  const def = STATUS_DEFINITIONS[state];
  return {
    state: def.state,
    label: def.label,
    tone: def.tone,
    explanation: explanation?.trim() || def.explanation,
  };
}

const ACTIVE_OPERATION_STATUSES = new Set<string>(['awaiting_confirmation', 'queued', 'running']);
const DB_LIFECYCLE_OPERATIONS = new Set<string>(['db_start', 'db_stop', 'db_restart', 'db_failover']);
const ACTIVE_STRUCTURAL_STATUSES = new Set<string>(['draft', 'planning', 'awaiting_confirmation', 'applying', 'recovery_required']);
const ACTIVE_OWNERSHIP_STATUSES = new Set<string>(['planning', 'awaiting_confirmation', 'executing', 'recovery_required']);

function norm(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

/* ------------------------------------------------------------------ */
/* Source mappers                                                      */
/* ------------------------------------------------------------------ */

/** Maps Cloud Run Service conditions and reconciling flag to canonical status. */
export function statusFromCloudRunConditions(input: {
  conditions?: readonly ObservedCondition[] | null;
  reconciling?: boolean | null;
  fallbackStatus?: string | null;
  provisioned?: boolean;
}): ResourceStatus {
  if (input.provisioned === false) {
    return makeStatus('not_deployed', 'Service is not yet provisioned in Cloud Run.');
  }
  if (input.reconciling) {
    return makeStatus('updating', 'Cloud Run is applying an update to this service.');
  }
  const conditions = input.conditions ?? [];
  const ready = conditions.find(c => norm(c.type) === 'ready');
  if (ready) {
    const state = ready.state.trim().toUpperCase();
    if (state === 'CONDITION_SUCCEEDED' || state === 'TRUE' || state === 'READY' || state === 'SUCCEEDED') {
      return makeStatus('healthy', 'Serving and ready in Cloud Run.');
    }
    if (state === 'CONDITION_FAILED' || state === 'FAILED' || state === 'FALSE') {
      const detail = ready.message?.trim() || ready.reason?.trim();
      return makeStatus('failed', detail ? `Cloud Run reports not ready: ${detail}` : 'Cloud Run reports this service is not ready.');
    }
    if (state === 'CONDITION_RECONCILING' || state === 'RECONCILING' || state === 'CONDITION_PENDING' || state === 'PENDING') {
      return makeStatus('updating', 'Cloud Run is still updating this service.');
    }
    if (state === 'CONDITION_UNKNOWN' || state === 'UNKNOWN') {
      return makeStatus('unknown', 'Cloud Run has not confirmed readiness yet.');
    }
  }
  const failedCondition = conditions.find(c => {
    const s = c.state.trim().toUpperCase();
    return s === 'CONDITION_FAILED' || s === 'FAILED' || s === 'FALSE';
  });
  if (failedCondition) {
    const detail = failedCondition.message?.trim() || failedCondition.reason?.trim();
    return makeStatus('failed', detail ? `Condition ${failedCondition.type} failed: ${detail}` : `Condition ${failedCondition.type} failed.`);
  }
  if (input.fallbackStatus) {
    return statusFromExternalResource({ resourceType: 'service', status: input.fallbackStatus });
  }
  return makeStatus('unknown', 'Cloud Run readiness has not been checked yet.');
}

/** Maps Cloud SQL live state, activation policy, and in-flight lifecycle operations. */
export function statusFromCloudSqlState(input: {
  state?: string | null;
  activationPolicy?: string | null;
  activeOperation?: Pick<OperationRecord, 'operationType' | 'status'> | null;
  provisioned?: boolean;
}): ResourceStatus {
  if (input.provisioned === false) {
    return makeStatus('not_deployed', 'Database is not yet provisioned in Cloud SQL.');
  }
  const op = input.activeOperation;
  if (op && ACTIVE_OPERATION_STATUSES.has(op.status) && DB_LIFECYCLE_OPERATIONS.has(op.operationType)) {
    if (op.status === 'awaiting_confirmation') {
      return makeStatus('needs_attention', 'Waiting for confirmation before running this database operation.');
    }
    const detail = op.operationType === 'db_start'
      ? 'Starting database instance.'
      : op.operationType === 'db_stop'
        ? 'Stopping database instance.'
        : op.operationType === 'db_restart'
          ? 'Restarting database instance.'
          : 'Failing over database instance.';
    return makeStatus('updating', detail);
  }

  const state = (input.state ?? '').trim().toUpperCase();
  const policy = (input.activationPolicy ?? '').trim().toUpperCase();

  if (policy === 'NEVER' && (!state || state === 'RUNNABLE' || state === 'HEALTHY' || state === 'ACTIVE' || state === 'STOPPED')) {
    return makeStatus('stopped', 'Database is stopped (activation policy is set to Never).');
  }

  switch (state) {
    case 'RUNNABLE':
    case 'HEALTHY':
    case 'ACTIVE':
    case 'RUNNING':
    case 'LIVE':
      return makeStatus('healthy', 'Cloud SQL instance is running.');
    case 'STOPPED':
    case 'TERMINATED':
      return makeStatus('stopped', 'Database is stopped.');
    case 'PENDING_CREATE':
      return makeStatus('updating', 'Creating Cloud SQL instance.');
    case 'PENDING_DELETE':
      return makeStatus('updating', 'Deleting Cloud SQL instance.');
    case 'MAINTENANCE':
      return makeStatus('updating', 'Cloud SQL instance is undergoing maintenance.');
    case 'RECONCILING':
    case 'UPDATING':
    case 'CREATING':
    case 'PENDING':
      return makeStatus('updating', 'Cloud SQL instance is updating.');
    case 'FAILED':
    case 'ERROR':
    case 'UNHEALTHY':
      return makeStatus('failed', 'Cloud SQL instance is in a failed state.');
    case 'SUSPENDED':
      return makeStatus('needs_attention', 'Cloud SQL instance is suspended in Google Cloud.');
    case 'UNKNOWN_STATE':
    case 'SQL_INSTANCE_STATE_UNSPECIFIED':
    case 'UNKNOWN':
    case '':
      return makeStatus('unknown', 'Cloud SQL state has not been checked yet.');
    default:
      return makeStatus('unknown', `Unrecognized Cloud SQL state: ${input.state}.`);
  }
}

/**
 * Maps a Deployment record (and optional history context) to canonical status. A Service Deployment
 * that took traffic is `Live`; one staged without traffic is `Staged · not serving` until its
 * revision serves traffic (it was promoted), then `Live` too. Once a newer deployment is live,
 * an older one (staged or not) is `Superseded`. Job and older Deployments, which
 * record no rollout outcome, keep `Healthy`.
 */
export function statusFromDeployment(
  deployment: Pick<Deployment, 'status'> & Partial<Pick<Deployment, 'mode' | 'rolloutOutcome'>>,
  options: {
    /** False when the Managed Service or Job this deployment targeted has been removed. */
    resourceExists?: boolean;
    /** True when a newer live deployment has replaced this one. */
    superseded?: boolean;
    /** Override for staged-at-0% detection; defaults to `deploymentWasStaged(deployment)`. */
    staged?: boolean;
    /** True when the observed Cloud Run traffic routes to this staged deployment's revision (it was promoted). */
    serving?: boolean;
  } = {},
): ResourceStatus {
  const raw = norm(deployment.status);
  if (raw === 'queued') return makeStatus('updating', 'Deployment is queued.');
  if (raw === 'building') return makeStatus('updating', 'Building container image.');
  if (raw === 'migrating') return makeStatus('updating', 'Running pre-deploy migration.');
  if (raw === 'rolling_out' || raw === 'deploying') return makeStatus('updating', 'Rolling out new revision.');
  if (raw === 'failed' || raw === 'error') return makeStatus('failed', 'Deployment failed.');
  if (raw === 'rolled_back') return makeStatus('rolled_back', 'Rolled back to an earlier revision.');
  if (raw === 'succeeded' || raw === 'live') {
    if (options.resourceExists === false) {
      return makeStatus('removed', 'The resource for this deployment has been removed.');
    }
    const staged = options.staged ?? deploymentWasStaged(deployment as Pick<Deployment, 'status' | 'mode' | 'rolloutOutcome'>);
    // Superseded wins over Staged: a candidate that was never promoted before a newer deployment
    // went live has nothing left to promote.
    if (options.superseded) {
      return makeStatus('superseded', staged && !options.serving
        ? 'A newer deployment went live before this staged one was promoted.'
        : 'Replaced by a newer deployment.');
    }
    if (staged && !options.serving) {
      return makeStatus('staged', 'Staged at 0% traffic. Promote it to serve live traffic.');
    }
    if (staged) {
      return makeStatus('live', 'Promoted after staging: this revision is serving traffic.');
    }
    if (deployment.rolloutOutcome === 'promoted') {
      return makeStatus('live', 'Latest live deployment: this revision took traffic when it rolled out.');
    }
    return makeStatus('healthy', 'Latest live deployment.');
  }
  return makeStatus('unknown', 'Deployment status could not be determined.');
}

/** Explanation of a provisioned Secret that has no value yet (its status is `Needs value`). */
export const SECRET_NEEDS_VALUE_EXPLANATION = STATUS_DEFINITIONS.needs_value.explanation;

/** Maps Secret value presence and provisioning state. A valueless Secret is `Needs value`. */
export function statusFromSecretPresence(input: {
  hasValue: boolean;
  provisioned?: boolean;
  rawStatus?: string | null;
  pendingApply?: boolean;
}): ResourceStatus {
  if (input.provisioned === false) {
    return makeStatus('not_deployed', 'Secret is not yet provisioned in Secret Manager.');
  }
  const raw = norm(input.rawStatus);
  if (raw === 'failed' || raw === 'error') {
    return makeStatus('failed', 'Secret failed to provision.');
  }
  if (!input.hasValue) {
    return makeStatus('needs_value');
  }
  if (input.pendingApply) {
    return makeStatus('needs_attention', 'New secret value is waiting to be applied to bound workloads.');
  }
  if (raw === 'destroyed' || raw === 'removed') {
    return makeStatus('removed', 'Secret version has been destroyed.');
  }
  if (raw === 'disabled') {
    return makeStatus('stopped', 'Secret version is disabled.');
  }
  return makeStatus('healthy', 'Secret value is stored in Secret Manager.');
}

/** Maps Cloud Storage bucket state. */
export function statusFromBucket(input: {
  status?: string | null;
  provisioned?: boolean;
}): ResourceStatus {
  if (input.provisioned === false) {
    return makeStatus('not_deployed', 'Bucket is not yet provisioned in Cloud Storage.');
  }
  const raw = norm(input.status);
  if (raw === 'healthy' || raw === 'active' || raw === 'ready' || raw === 'live') {
    return makeStatus('healthy', 'Bucket is active in Cloud Storage.');
  }
  if (raw === 'failed' || raw === 'error' || raw === 'unhealthy') {
    return makeStatus('failed', 'Bucket provisioning or health check failed.');
  }
  if (raw === 'pending' || raw === 'creating' || raw === 'updating' || raw === 'reconciling' || raw === 'applying' || raw === 'planning') {
    return makeStatus('updating', 'Bucket change is in progress.');
  }
  if (raw === 'removed' || raw === 'destroyed' || raw === 'deleted') {
    return makeStatus('removed', 'Bucket has been removed.');
  }
  return makeStatus('unknown', 'Bucket status has not been checked yet.');
}

/** Maps Cloud Run Job state and/or its latest execution outcome. */
export function statusFromJobRun(input: {
  lastRunStatus?: string | null;
  resourceStatus?: string | null;
  provisioned?: boolean;
}): ResourceStatus {
  if (input.provisioned === false) {
    return makeStatus('not_deployed', 'Job is not yet provisioned in Cloud Run.');
  }
  const run = norm(input.lastRunStatus);
  if (run) {
    if (run === 'succeeded' || run === 'completed' || run === 'healthy') {
      return makeStatus('healthy', 'Last job execution succeeded.');
    }
    if (run === 'running' || run === 'queued' || run === 'pending' || run === 'reconciling') {
      return makeStatus('updating', 'A job execution is currently running.');
    }
    if (run === 'failed' || run === 'error') {
      return makeStatus('failed', 'Last job execution failed.');
    }
    if (run === 'cancelled' || run === 'canceled' || run === 'stopped') {
      return makeStatus('cancelled', 'Last job execution was cancelled.');
    }
    if (run === 'unknown') {
      return makeStatus('unknown', 'Last job execution status could not be read.');
    }
  }
  if (input.resourceStatus) {
    return statusFromExternalResource({ resourceType: 'job', status: input.resourceStatus });
  }
  return makeStatus('unknown', 'Job status has not been checked yet.');
}

/** Maps discovery sync or cost scan staleness. */
export function statusFromDiscoveryStaleness(input: {
  lastSyncedAt?: string | null;
  stale?: boolean;
  changedCount?: number;
  error?: boolean;
}): ResourceStatus {
  if (input.error) {
    return makeStatus('unknown', 'Could not read the latest status from Google Cloud.');
  }
  if (!input.lastSyncedAt) {
    return makeStatus('unknown', 'Not yet checked in Google Cloud. Run a sync or scan.');
  }
  if (input.stale || (input.changedCount ?? 0) > 0) {
    const count = input.changedCount ?? 0;
    return makeStatus(
      'unknown',
      count > 0
        ? `${count} ${count === 1 ? 'resource' : 'resources'} changed since the last scan.`
        : 'Cached snapshot may be out of date.',
    );
  }
  return makeStatus('healthy', 'Up to date with the latest scan.');
}

/** Maps a Managed Resource's structural status, active change, and active ownership change. */
export function statusFromStructuralResource(input: {
  status: ManagedResource['status'] | string;
  provisioned: boolean;
  activeChange?: Pick<StructuralChange, 'status' | 'action' | 'heldForDatabaseCutover'> | null;
  activeOwnership?: Pick<OwnershipChange, 'status' | 'action'> | null;
}): ResourceStatus {
  const ownership = input.activeOwnership;
  if (ownership && ACTIVE_OWNERSHIP_STATUSES.has(ownership.status)) {
    if (ownership.status === 'awaiting_confirmation') {
      return makeStatus('needs_attention', 'Ownership change is waiting for confirmation.');
    }
    if (ownership.status === 'recovery_required') {
      return makeStatus('needs_attention', 'Ownership change needs recovery.');
    }
    return makeStatus(
      'updating',
      ownership.action === 'release'
        ? 'Releasing resource from Soldeck management.'
        : 'Importing resource into Soldeck management.',
    );
  }

  const change = input.activeChange;
  if (change && ACTIVE_STRUCTURAL_STATUSES.has(change.status)) {
    if (change.status === 'awaiting_confirmation') {
      return makeStatus(
        'needs_attention',
        change.heldForDatabaseCutover
          ? 'Waiting for database cutover approval.'
          : 'Waiting for confirmation before applying changes.',
      );
    }
    if (change.status === 'recovery_required') {
      return makeStatus('needs_attention', 'A change needs recovery.');
    }
    if (change.action === 'destroy' && change.status === 'applying') {
      return makeStatus('updating', 'Removing resource from Google Cloud.');
    }
    // A resource that does not exist in Google Cloud yet is being created, not updated.
    const progress: StatusState = !input.provisioned && change.action !== 'destroy' ? 'creating' : 'updating';
    if (change.status === 'draft') {
      return makeStatus(progress, 'Change is queued.');
    }
    if (change.status === 'planning') {
      return makeStatus(progress, 'Previewing infrastructure changes.');
    }
    return makeStatus(progress, progress === 'creating'
      ? 'Creating this resource in Google Cloud.'
      : 'Applying infrastructure changes in Google Cloud.');
  }

  const raw = norm(input.status);
  if (raw === 'healthy' || raw === 'live' || raw === 'active' || raw === 'ready') {
    return makeStatus('healthy', 'Provisioned and healthy in Google Cloud.');
  }
  if (raw === 'failed' || raw === 'error' || raw === 'unhealthy') {
    return makeStatus('failed', 'The last change to GCP resources failed.');
  }
  if (raw === 'pending') {
    return input.provisioned
      ? makeStatus('updating', 'Update is pending.')
      : makeStatus('not_deployed', 'Not yet provisioned in Google Cloud.');
  }
  if (raw === 'removed' || raw === 'destroyed' || raw === 'deleted') {
    return makeStatus('removed', 'Resource has been removed.');
  }
  return makeStatus('unknown', 'Resource status has not been checked yet.');
}

/** Maps an External Resource (discovered in GCP) status string and optional metadata/ownership state. */
export function statusFromExternalResource(input: {
  resourceType?: 'service' | 'job' | 'database' | 'secret' | 'bucket' | 'schedule';
  status?: string | null;
  activeOwnership?: Pick<OwnershipChange, 'status' | 'action'> | null;
  activationPolicy?: string | null;
  stale?: boolean;
}): ResourceStatus {
  const ownership = input.activeOwnership;
  if (ownership && ACTIVE_OWNERSHIP_STATUSES.has(ownership.status)) {
    if (ownership.status === 'awaiting_confirmation') {
      return makeStatus('needs_attention', 'Adoption preview is waiting for confirmation.');
    }
    if (ownership.status === 'recovery_required') {
      return makeStatus('needs_attention', 'Adoption needs recovery.');
    }
    return makeStatus('updating', 'Importing resource into Soldeck management.');
  }

  if (input.stale) {
    return makeStatus('unknown', 'Last known state; this source could not refresh.');
  }

  if (input.resourceType === 'database') {
    return statusFromCloudSqlState({
      state: input.status,
      activationPolicy: input.activationPolicy,
    });
  }
  if (input.resourceType === 'bucket') {
    return statusFromBucket({ status: input.status, provisioned: true });
  }

  const raw = norm(input.status);
  if (input.resourceType === 'schedule') {
    // Cloud Scheduler's own state, in the shared status words.
    if (raw === 'enabled') return makeStatus('healthy', 'Enabled in Cloud Scheduler: it runs at its set times.');
    if (raw === 'paused') return makeStatus('stopped', 'Paused in Cloud Scheduler: it does not run until it is resumed there.');
    if (raw === 'disabled') return makeStatus('stopped', 'Cloud Scheduler disabled this schedule: it does not run.');
    if (raw === 'failed') return makeStatus('failed', 'Cloud Scheduler could not apply the last change to this schedule.');
  }
  if (['healthy', 'active', 'ready', 'live', 'serving', 'enabled', 'runnable', 'succeeded'].includes(raw)) {
    return makeStatus('healthy');
  }
  if ([
    'reconciling', 'pending', 'creating', 'updating', 'deploying', 'queued', 'running',
    'building', 'migrating', 'rolling_out', 'planning', 'applying', 'destroying', 'auditing',
    'verifying', 'maintenance', 'pending_create', 'pending_delete', 'draft',
  ].includes(raw)) {
    return makeStatus('updating');
  }
  if (['awaiting_confirmation', 'recovery_required', 'degraded', 'suspended', 'unverified', 'partial', 'blocked'].includes(raw)) {
    return makeStatus('needs_attention');
  }
  if (['failed', 'error', 'unhealthy', 'destroyed_with_errors'].includes(raw)) {
    return makeStatus('failed');
  }
  if (['cancelled', 'canceled'].includes(raw)) {
    return makeStatus('cancelled');
  }
  if (['stopped', 'disabled', 'paused', 'terminated'].includes(raw)) {
    return makeStatus('stopped');
  }
  if (['removed', 'destroyed', 'deleted'].includes(raw)) {
    return makeStatus('removed');
  }
  if (['not_deployed', 'unprovisioned'].includes(raw)) {
    return makeStatus('not_deployed');
  }
  if (raw === 'superseded') {
    return makeStatus('superseded');
  }
  if (raw === 'rolled_back') {
    return makeStatus('rolled_back');
  }
  return makeStatus('unknown');
}

/** Maps a Cost & Billing or post-teardown audit item into the unified status vocabulary. */
export function statusFromAuditItem(
  item: Pick<CloudAuditItem, 'driftOrOrphan' | 'ownership'>,
  liveStatus?: ResourceStatus | null,
): ResourceStatus {
  if (item.driftOrOrphan) {
    return makeStatus('needs_attention', 'Exists in GCP outside Soldeck tracking or was changed outside Soldeck.');
  }
  if (liveStatus) return liveStatus;
  // Not matched to a current resource: the scan saw it, but Soldeck has no live state to report.
  return makeStatus('unknown', 'Found by the cost scan. Soldeck has no current status for it.');
}

/** Maps a Cloud Target (project connection) status and disconnected state. */
export function statusFromCloudTarget(status: string | null | undefined, disconnected = false): ResourceStatus {
  if (disconnected) {
    return makeStatus('needs_attention', 'Disconnected from Soldeck. Reconnect to sync or make changes.');
  }
  const raw = norm(status);
  if (raw === 'healthy') return makeStatus('healthy', 'Connected to Google Cloud.');
  if (raw === 'verifying') return makeStatus('updating', 'Checking connection to Google Cloud.');
  if (raw === 'failed') return makeStatus('failed', 'Connection check failed; setup is needed.');
  if (raw === 'unverified') return makeStatus('needs_attention', 'Awaiting connection setup.');
  return makeStatus('unknown', 'Connection status has not been checked yet.');
}

/** Maps a project Architecture Diagram node to canonical status, preferring the matched live resource status when fresh. */
export function statusFromArchitectureNode(
  node: { kind: string; stale?: boolean; details?: Record<string, unknown> },
  matchedResourceStatus?: ResourceStatus | null,
): ResourceStatus {
  if (node.stale) {
    return makeStatus('unknown', 'Last known configuration; this source could not refresh.');
  }
  if (matchedResourceStatus) {
    return matchedResourceStatus;
  }
  if (node.kind === 'cloud-sql') {
    const state = typeof node.details?.state === 'string' ? node.details.state : undefined;
    const policy = typeof node.details?.activationPolicy === 'string' ? node.details.activationPolicy : undefined;
    return statusFromCloudSqlState({ state, activationPolicy: policy });
  }
  const raw = typeof node.details?.state === 'string'
    ? node.details.state
    : typeof node.details?.status === 'string'
      ? node.details.status
      : undefined;
  if (raw) {
    return statusFromExternalResource({ status: raw });
  }
  return makeStatus('unknown', 'Found in Google Cloud. Soldeck does not read a status for this item.');
}

/**
 * True when a diagram node has status evidence worth a badge: a stale source, a matched Soldeck
 * resource, or a discovered state. Network plumbing without any state shows no badge rather than a guess.
 */
export function architectureNodeHasStatus(
  node: { kind: string; stale?: boolean; details?: Record<string, unknown> },
  hasMatchedResource: boolean,
): boolean {
  if (node.kind === 'internet' || node.kind === 'external-reference') return false;
  return Boolean(node.stale) || hasMatchedResource ||
    typeof node.details?.state === 'string' || typeof node.details?.status === 'string';
}
