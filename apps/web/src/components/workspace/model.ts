/**
 * Pure view-model helpers for the Project Workspace. No React, no fetching.
 *
 * The workspace shows Managed Resources (created by Soldeck) and External Resources
 * (discovered in GCP) through one shape, and every piece of in-flight work
 * (structural changes, deployments, operations, teardowns, audits, syncs) through
 * one `LiveItem` shape so progress looks and behaves the same everywhere.
 */
import type {
  AuditLogEntry, CloudAuditReport, Deployment, DeploymentSourceConfig, EnvironmentTeardownRun,
  ExternalResource, ManagedResource, OperationRecord, OwnershipChange, StartedBy, StructuralChange, StructuralChangeDiff,
} from '@soldeck/core';
import { isTeardownFinishing } from '@soldeck/core';

import { OPERATION_TITLES } from '../../lib/activity';
import { plainMessage } from '../../lib/plain-messages';
import { recordedImageReference } from '../../lib/image-reference';
import { gerund, recoverySummary, type RecoverySummary } from './recovery-summary';
import {
  statusFromExternalResource, statusFromStructuralResource, type ResourceStatus,
} from '../../lib/status';

// Value exports must come from the leaf modules: the `@soldeck/core` barrel pulls in node:crypto.
export { cpuMemoryProblem, cpuPresets, memoryPresets, memoryPresetsFor, type CpuPreset, type MemoryPreset } from '../../../../../packages/core/src/managed-resources';
import { undoesOutsideChanges } from '../../../../../packages/core/src/managed-resources';
export { bucketStorageClasses, databaseTiers, replicaTiers } from '../../../../../packages/core/src/managed-extras';

export type ResourceKind = 'service' | 'job' | 'database' | 'secret' | 'bucket' | 'topic' | 'alert' | 'schedule';
/** Kinds Soldeck can create and change. A `schedule` (a Cloud Scheduler job made outside Soldeck) is only listed and deleted. */
export type ManageableKind = Exclude<ResourceKind, 'schedule'>;
export type ResourceOrigin = 'managed' | 'external';
export type Tone = 'success' | 'progress' | 'warning' | 'danger' | 'neutral' | 'info';

export const RESOURCE_KINDS: Record<ResourceKind, {
  label: string; plural: string; path: string; gcpName: string; group: 'workloads' | 'data';
}> = {
  service: { label: 'Service', plural: 'Services', path: 'services', gcpName: 'Cloud Run service', group: 'workloads' },
  job: { label: 'Job', plural: 'Jobs', path: 'jobs', gcpName: 'Cloud Run job', group: 'workloads' },
  database: { label: 'Database', plural: 'Databases', path: 'databases', gcpName: 'Cloud SQL instance', group: 'data' },
  secret: { label: 'Secret', plural: 'Secrets', path: 'secrets', gcpName: 'Secret Manager secret', group: 'data' },
  bucket: { label: 'Bucket', plural: 'Buckets', path: 'buckets', gcpName: 'Cloud Storage bucket', group: 'data' },
  topic: { label: 'Topic', plural: 'Topics', path: 'topics', gcpName: 'Pub/Sub topic', group: 'data' },
  alert: { label: 'Alert', plural: 'Alerts', path: 'alerts', gcpName: 'Cloud Monitoring alert', group: 'data' },
  schedule: { label: 'Schedule', plural: 'Schedules', path: 'schedules', gcpName: 'Cloud Scheduler job', group: 'workloads' },
};

/**
 * The name of every control that opens the delete confirmation of a resource ("Delete bucket…"),
 * whatever the kind and whoever created it: the row menu, the header menu and the danger zone.
 * The dialog's own button, which deletes, is "Delete bucket" without the dots.
 */
export function deleteActionLabel(kind: ResourceKind): string {
  return `Delete ${RESOURCE_KINDS[kind].label.toLowerCase()}…`;
}

/** False for a kind Soldeck only lists and deletes (it has no create form, no edit and no detail page). */
export function isManageableKind(kind: ResourceKind): kind is ManageableKind {
  return kind !== 'schedule';
}

/** One row in a resource list, whether Soldeck created it or discovered it in GCP. */
export interface WorkspaceResource {
  /** Stable React key, unique across origins. */
  key: string;
  id: string;
  origin: ResourceOrigin;
  kind: ResourceKind;
  name: string;
  region: string;
  /** Raw status from the API (`healthy`, `pending`, `failed`, `active`, …). */
  status: string;
  tone: Tone;
  /** Short human label for the status pill (`Healthy`, `Updating`, `Failed`, …). */
  statusLabel: string;
  /** Canonical status object from `lib/status.ts` (state, label, tone, explanation). */
  statusInfo?: ResourceStatus;
  consoleUrl: string | null;
  /** Managed: last update. External: last discovery sync. */
  updatedAt: string;
  /** True when the resource exists in GCP and can be observed or operated on. */
  provisioned: boolean;
  /** Managed only: an in-flight structural change currently touches this resource. */
  busy: boolean;
  /** Managed only: error message from the most recent failed structural change. */
  lastError: string | null;
  /** Managed only: the status of a change that is waiting or running on a resource that already exists. */
  pendingChange?: StructuralChange['status'];
  /** True when this Managed Resource was adopted from an existing GCP resource. */
  adopted?: boolean;
  managed?: ManagedResource;
  external?: ExternalResource;
}

/**
 * True for a Managed Secret that has no value yet: it exists in GCP but there is nothing to mount.
 * Its setter reads "Set value" instead of "Rotate", and its status "Needs value" (`lib/status.ts`).
 */
export function secretNeedsValue(resource: Pick<WorkspaceResource, 'kind' | 'managed'>): boolean {
  if (resource.kind !== 'secret' || !resource.managed) return false;
  const spec = resource.managed.spec ?? {};
  const version = spec.version;
  const hasVersion = (typeof version === 'string' && version.trim() !== '') || (typeof version === 'number' && Number.isFinite(version));
  return spec.hasValue !== true && !hasVersion;
}

const SUCCESS = new Set(['healthy', 'ready', 'succeeded', 'active', 'runnable', 'live', 'enabled', 'destroyed', 'serving']);
const PROGRESS = new Set([
  'pending', 'planning', 'applying', 'queued', 'running', 'building', 'migrating', 'rolling_out',
  'verifying', 'destroying', 'auditing', 'deploying', 'reconciling', 'creating', 'updating', 'draft',
]);
const WARNING = new Set(['awaiting_confirmation', 'unverified', 'rolled_back', 'degraded', 'disabled', 'suspended', 'maintenance']);
const DANGER = new Set(['failed', 'error', 'unhealthy', 'destroyed_with_errors']);

export function toneForStatus(status: string | null | undefined): Tone {
  const key = (status ?? '').trim().toLowerCase();
  if (SUCCESS.has(key)) return 'success';
  if (PROGRESS.has(key)) return 'progress';
  if (WARNING.has(key)) return 'warning';
  if (DANGER.has(key)) return 'danger';
  return 'neutral';
}

/** `awaiting_confirmation` → `Awaiting confirmation`, `RUNNABLE` → `Runnable`. */
export function humanizeStatus(status: string | null | undefined): string {
  const text = (status ?? '').trim().replaceAll('_', ' ').toLowerCase();
  return text ? text[0].toUpperCase() + text.slice(1) : 'Unknown';
}

const ACTIVE_CHANGE = new Set<StructuralChange['status']>(['draft', 'planning', 'awaiting_confirmation', 'applying', 'recovery_required']);

export function isActiveChange(change: StructuralChange): boolean {
  return ACTIVE_CHANGE.has(change.status);
}

const CHANGE_STATUS_LABEL: Record<StructuralChange['status'], string> = {
  draft: 'Queued', planning: 'Planning', awaiting_confirmation: 'Awaiting approval',
  applying: 'Applying', succeeded: 'Succeeded', failed: 'Failed', recovery_required: 'Needs your decision',
  discarded: 'Discarded',
};

const ACTIVE_OWNERSHIP_CHANGE = new Set<OwnershipChange['status']>([
  'planning', 'awaiting_confirmation', 'executing', 'recovery_required',
]);

export function isActiveOwnershipChange(change: OwnershipChange): boolean {
  return ACTIVE_OWNERSHIP_CHANGE.has(change.status);
}

const OWNERSHIP_STATUS_LABEL: Record<OwnershipChange['status'], string> = {
  planning: 'Planning',
  awaiting_confirmation: 'Awaiting confirmation',
  executing: 'In progress',
  recovery_required: 'Recovery required',
  succeeded: 'Complete',
  failed: 'Failed',
  cancelled: 'Cancelled',
  expired: 'Expired',
};

/**
 * Merges Managed and External Resources into one list. When Soldeck manages a
 * resource that discovery also found in GCP (same kind, native name, and region),
 * only the Managed row is kept so nothing is listed twice.
 */
export function unifyResources(
  managed: readonly ManagedResource[],
  external: readonly ExternalResource[],
  changes: readonly StructuralChange[],
  defaultRegion: string,
  ownershipChanges: readonly OwnershipChange[] = [],
): WorkspaceResource[] {
  const latestChange = new Map<string, StructuralChange>();
  const latestSucceeded = new Map<string, StructuralChange>();
  // `changes` arrives newest first.
  for (const change of changes) {
    if (!latestChange.has(change.resourceId)) latestChange.set(change.resourceId, change);
    if (change.status === 'succeeded' && !latestSucceeded.has(change.resourceId)) latestSucceeded.set(change.resourceId, change);
  }

  const activeOwnershipByIdentity = new Map<string, OwnershipChange>();
  for (const change of ownershipChanges) {
    if (!isActiveOwnershipChange(change)) continue;
    const key = `service/${change.identity.nativeName}/${change.identity.region}`;
    if (!activeOwnershipByIdentity.has(key)) activeOwnershipByIdentity.set(key, change);
  }

  const managedRows = managed
    .filter((resource): resource is ManagedResource & { resourceType: ResourceKind } => !resource.releasedAt)
    .map((resource): WorkspaceResource => {
      const change = latestChange.get(resource.id);
      const adopted = Boolean(resource.adoption);
      const region = resource.adoption?.identity.region ?? defaultRegion;
      const nativeName = resource.adoption?.identity.nativeName ?? resource.name;
      const activeOwnership = resource.resourceType === 'service'
        ? activeOwnershipByIdentity.get(`service/${nativeName}/${region}`)
        : undefined;
      const structuralBusy = !!change && isActiveChange(change);
      const busy = structuralBusy || !!activeOwnership;
      const provisioned = adopted || resource.status === 'healthy' || latestSucceeded.get(resource.id)?.action === 'plan_apply';
      const statusInfo = statusFromStructuralResource({
        status: resource.status,
        provisioned,
        activeChange: structuralBusy ? change : null,
        activeOwnership: activeOwnership ?? null,
      });
      return {
        key: 'managed:' + resource.id,
        id: resource.id,
        origin: 'managed',
        kind: resource.resourceType,
        name: resource.name,
        region,
        status: resource.status,
        tone: statusInfo.tone,
        statusLabel: statusInfo.label,
        statusInfo,
        consoleUrl: resource.consoleUrl,
        updatedAt: resource.updatedAt,
        provisioned,
        busy,
        lastError: resource.status === 'failed' && change?.status === 'failed' ? plainMessage(change.errorMessage) : null,
        ...(structuralBusy && provisioned && change.action !== 'destroy' ? { pendingChange: change.status } : {}),
        adopted,
        managed: resource,
      };
    });

  const identity = (kind: ResourceKind, name: string, region: string) =>
    `${kind}/${name}/${kind === 'service' || kind === 'job' || kind === 'database' ? region : ''}`;
  const managedIdentities = new Set(
    managedRows.map(row => identity(row.kind, row.managed?.adoption?.identity.nativeName ?? row.name, row.region)),
  );
  const externalRows = external
    .filter(resource => !managedIdentities.has(identity(resource.resourceType, resource.nativeName, resource.region)))
    .map((resource): WorkspaceResource => {
      const activeOwnership = resource.resourceType === 'service'
        ? activeOwnershipByIdentity.get(`service/${resource.nativeName}/${resource.region}`)
        : undefined;
      const activationPolicy = typeof resource.metadata?.activationPolicy === 'string'
        ? resource.metadata.activationPolicy
        : undefined;
      const statusInfo = statusFromExternalResource({
        resourceType: resource.resourceType,
        status: resource.status,
        activeOwnership: activeOwnership ?? null,
        activationPolicy,
      });
      return {
        key: 'external:' + resource.id,
        id: resource.id,
        origin: 'external',
        kind: resource.resourceType,
        name: resource.nativeName,
        region: resource.region,
        status: resource.status,
        tone: statusInfo.tone,
        statusLabel: statusInfo.label,
        statusInfo,
        consoleUrl: resource.consoleUrl,
        updatedAt: resource.lastSyncedAt,
        provisioned: true,
        busy: Boolean(activeOwnership),
        lastError: null,
        external: resource,
      };
    });

  return [...managedRows, ...externalRows].sort((a, b) =>
    a.name.localeCompare(b.name) || a.origin.localeCompare(b.origin));
}

export const SOLDECK_ENV_LABEL = 'soldeck-env';

/** Collects External Resource IDs explicitly bound by any active Managed Resource in an environment. */
export function boundExternalResourceIds(managed: readonly ManagedResource[]): Set<string> {
  const ids = new Set<string>();
  const collect = (value: unknown) => {
    if (!Array.isArray(value)) return;
    for (const item of value) {
      if (typeof item === 'string' && item.trim()) ids.add(item.trim());
    }
  };
  for (const resource of managed) {
    if (resource.releasedAt) continue;
    collect(resource.spec?.externalDatabaseIds);
    collect(resource.appliedSpec?.externalDatabaseIds);
    collect(resource.appliedTopology?.externalDatabaseIds);
  }
  return ids;
}

/** The Cloud Run job a discovered schedule starts, as discovery recorded it, or null. */
function scheduleTargetJob(resource: ExternalResource): { projectId: string; region: string; name: string } | null {
  if (resource.resourceType !== 'schedule') return null;
  const job = resource.metadata?.targetJob;
  if (!job || typeof job !== 'object' || Array.isArray(job)) return null;
  const { projectId, region, name } = job as Record<string, unknown>;
  return typeof projectId === 'string' && typeof region === 'string' && typeof name === 'string' ? { projectId, region, name } : null;
}

/**
 * True when a discovered External Resource is explicitly associated with `environmentId`:
 * either bound by a Managed Resource in that environment (e.g. `externalDatabaseIds`),
 * carrying the GCP label `soldeck-env: <environmentId>`, or (a schedule made outside Soldeck)
 * starting a Job this environment manages.
 */
export function isExternalLinkedToEnvironment(
  resource: ExternalResource,
  environmentId: string,
  boundExternalIds: ReadonlySet<string>,
  /** `<region>/<name>` of the Jobs this environment manages. */
  managedJobs: ReadonlySet<string> = new Set(),
): boolean {
  if (boundExternalIds.has(resource.id)) return true;
  const job = scheduleTargetJob(resource);
  if (job && job.projectId === resource.projectId && managedJobs.has(`${job.region}/${job.name}`)) return true;
  const labels = resource.metadata?.labels;
  if (labels && typeof labels === 'object' && !Array.isArray(labels)) {
    const tag = (labels as Record<string, unknown>)[SOLDECK_ENV_LABEL];
    if (typeof tag === 'string' && tag.trim() === environmentId) return true;
  }
  return false;
}

/**
 * Partitions a project's Managed and External resources into:
 * - `environment`: Managed resources of this environment + External resources explicitly linked to it.
 * - `unassigned`: External resources belonging to no environment (shown at project level only).
 * - `all`: Combined unified list for project-wide views.
 */
export function splitResourcesByEnvironment(
  managed: readonly ManagedResource[],
  external: readonly ExternalResource[],
  changes: readonly StructuralChange[],
  defaultRegion: string,
  environmentId: string,
  ownershipChanges: readonly OwnershipChange[] = [],
): {
  environment: WorkspaceResource[];
  unassigned: WorkspaceResource[];
  all: WorkspaceResource[];
} {
  const all = unifyResources(managed, external, changes, defaultRegion, ownershipChanges);
  const boundIds = boundExternalResourceIds(managed);
  const managedJobs = new Set(managed
    .filter(resource => resource.resourceType === 'job' && !resource.releasedAt)
    .map(resource => `${defaultRegion}/${resource.name}`));
  const environment: WorkspaceResource[] = [];
  const unassigned: WorkspaceResource[] = [];
  for (const row of all) {
    if (row.origin === 'managed') {
      environment.push(row);
    } else if (row.external && isExternalLinkedToEnvironment(row.external, environmentId, boundIds, managedJobs)) {
      environment.push(row);
    } else {
      unassigned.push(row);
    }
  }
  return { environment, unassigned, all };
}

/* ------------------------------------------------------------------ */
/* Live work: one shape for everything that progresses over time.      */
/* ------------------------------------------------------------------ */

export type LiveSource = 'change' | 'ownership' | 'deployment' | 'operation' | 'teardown' | 'audit' | 'sync';
export type LivePhase = 'active' | 'needs_confirmation' | 'recovery_required' | 'succeeded' | 'failed';
export type StepState = 'done' | 'current' | 'failed' | 'upcoming';

export interface ProgressStep {
  key: string;
  label: string;
  state: StepState;
}

export interface LiveItem {
  /** Unique across sources, e.g. `change:<uuid>`. */
  id: string;
  source: LiveSource;
  /** Raw record id for API calls. */
  recordId: string;
  /** Sentence-style headline: `Create Secret api-key`, `Deploy web`, `Run Job migrate`. */
  title: string;
  /** Resource or subject name, when there is one. */
  subject: string | null;
  /** Raw API status. */
  status: string;
  /** Human status: `Planning`, `Awaiting approval`, `Live`, `Failed`. */
  statusLabel: string;
  phase: LivePhase;
  tone: Tone;
  steps: ProgressStep[];
  startedAt: string;
  completedAt: string | null;
  errorMessage: string | null;
  /** Structural diff counts, when known. */
  diff: StructuralChangeDiff | null;
  /** Monospace detail: OpenTofu plan, destroy preview, or operation/deployment logs. */
  detail: string | null;
  detailLabel: string | null;
  /** Present when the item is waiting for the operator to type a phrase. */
  /** `phrase` is null when one click approves (a Standard environment that reviews its changes). */
  confirmation: {
    phrase: string | null; prompt: string; actionLabel: string; destructive: boolean;
    /**
     * A structural change: the step the page shows and its token. Approving and discarding send
     * them back, so a stale page or a second tab cannot answer a step it did not show.
     */
    approval?: { step: 'records_bucket' | 'change'; previewToken: string | null };
    /** A teardown: the digest of the destroy preview shown, sent with an approval or a discard. */
    planDigest?: string | null;
  } | null;
  /** Who started it, for Deployments and Operations. */
  startedBy?: StartedBy | null;
  /** A structural change that stopped and needs a decision: what broke, in plain words. */
  recovery?: RecoverySummary | null;
  /** Plain words shown with the status while nothing is needed from the user (a teardown finishing by itself). */
  note?: string | null;
}

export function isLiveActive(item: LiveItem): boolean {
  return item.phase === 'active' || item.phase === 'needs_confirmation' || item.phase === 'recovery_required';
}

function buildSteps(labels: readonly (readonly [string, string])[], currentIndex: number, outcome: 'active' | 'succeeded' | 'failed' | 'stopped'): ProgressStep[] {
  return labels.map(([key, label], index) => ({
    key,
    label,
    state: outcome === 'succeeded' ? 'done'
      : index < currentIndex ? 'done'
        // A run that stopped and needs a decision is not still in progress: its step failed.
        : index === currentIndex ? (outcome === 'failed' || outcome === 'stopped' ? 'failed' : 'current')
          : 'upcoming',
  }));
}

/** Resolves a Managed Resource id to its name, even after the resource was removed. */
export interface ResourceNameLookup {
  (resourceId: string): { name: string; kind: ResourceKind | null } | undefined;
}

/** Best-effort resource kind from plan text such as `+ Create Service web` or `- Delete Bucket 0`. */
function kindFromPlan(planOutput: string | null): ResourceKind | null {
  const match = planOutput?.match(/^[+~-]\s*(?:Create |Update |Delete )?(Service|Job|Database|Secret|Bucket|Topic|Alert)\b(?! Account)/im);
  return match ? (match[1].toLowerCase() as ResourceKind) : null;
}

const PLAN_VERBS: Record<string, string> = { Create: 'Create', Update: 'Update', Delete: 'Remove', Replace: 'Replace' };

/** One resource line of a change preview, as the worker writes it: `+ Create Service web`, `- Delete Bucket media`. */
export interface PlanResourceLine {
  verb: 'Create' | 'Update' | 'Delete' | 'Replace';
  /** Kind and name: `Service web`, `Private service range`. */
  label: string;
}

const PLAN_RESOURCE_LINE = /^(?:[+~-]|-\/\+)\s+(Create|Update|Delete|Replace)\s+(.+)$/;

export function planResourceLines(planOutput: string | null): PlanResourceLine[] {
  return (planOutput ?? '').split('\n').flatMap(line => {
    const match = PLAN_RESOURCE_LINE.exec(line.trim());
    return match ? [{ verb: match[1] as PlanResourceLine['verb'], label: match[2] }] : [];
  });
}

/**
 * The headline of a change. A preview that touches more than one resource says so, with what it does
 * to the others: "Create Service shop-web and 3 other resources", "Create Bucket media and update 1
 * other resource". The heading never reads as one resource when the preview has more.
 */
function changeTitle(change: StructuralChange, verb: string, kindLabel: string, subject: string | null): string {
  const single = `${verb} ${kindLabel}${subject ? ' ' + subject : ''}`;
  const lines = planResourceLines(change.planOutput);
  if (lines.length < 2) return single;
  const own = subject ? lines.findIndex(line => line.label === `${kindLabel} ${subject}`) : -1;
  const resources = (count: number) => `${count} other ${count === 1 ? 'resource' : 'resources'}`;
  if (own < 0) {
    const verbs = new Set(lines.map(line => PLAN_VERBS[line.verb]));
    return `${verbs.size === 1 ? [...verbs][0] : 'Change'} ${lines.length} resources`;
  }
  const others = new Map<string, number>();
  for (const line of lines.filter((_, index) => index !== own)) {
    const other = PLAN_VERBS[line.verb];
    others.set(other, (others.get(other) ?? 0) + 1);
  }
  const total = lines.length - 1;
  if (others.size === 1 && others.has(verb)) return `${single} and ${resources(total)}`;
  const parts = [...others].map(([other, count]) => `${other.toLowerCase()} ${count}`);
  const last = parts.pop()!;
  return `${single}${parts.length ? ', ' + parts.join(', ') : ''} and ${last.replace(/\d+$/, count => resources(Number(count)))}`;
}

/**
 * The headline verb. The plan line for the change's own resource wins (`+ Create Bucket media`
 * makes "Create", even when the same plan also updates other resources); the diff counts are the
 * fallback when that line is not there.
 */
function changeVerb(change: StructuralChange, kindLabel: string, subject: string | null): string {
  if (change.action === 'destroy') return 'Remove';
  if (subject && change.planOutput) {
    for (const line of change.planOutput.split('\n')) {
      const match = /^(?:[+~-]|-\/\+)\s+(Create|Update|Delete|Replace)\s+(.+)$/.exec(line.trim());
      if (match && match[2] === `${kindLabel} ${subject}`) return PLAN_VERBS[match[1]];
    }
  }
  const diff = change.diffSummary;
  if (!diff) return 'Apply';
  if (diff.toAdd > 0 && diff.toChange === 0 && diff.toDestroy === 0) return 'Create';
  if (diff.toAdd === 0 && diff.toChange === 0 && diff.toDestroy === 0) return 'Apply';
  return 'Update';
}

/** Supporting infrastructure has no name of its own; the worker once appended a count index (`Private service range 0`). */
const NAMELESS_PLAN_LABELS = /^((?:[+~-]|-\/\+)\s+(?:Create|Update|Delete|Replace)\s+(?:Private service range|Private service connection|VPC network|VPC subnet|Cloud SQL IAM login grant))\s+\d+$/;
const PLAN_UUID = /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi;

/** Plan text as the operator reads it: resource ids become names, nameless infrastructure loses its index. */
export function readablePlan(planOutput: string | null, lookup: ResourceNameLookup): string | null {
  if (!planOutput) return planOutput;
  return planOutput.split('\n').map(line => line
    .replace(NAMELESS_PLAN_LABELS, '$1')
    .replace(PLAN_UUID, id => lookup(id)?.name ?? id)).join('\n');
}

export function liveItemFromOwnershipChange(
  change: OwnershipChange,
  environment: { name: string; protectionTier: 'standard' | 'protected' },
): LiveItem {
  const isRelease = change.action === 'release';
  const labels: (readonly [string, string])[] = [
    ['planning', 'Preview'],
    ['approval', 'Confirm'],
    ['executing', isRelease ? 'Release' : 'Import'],
    ['done', isRelease ? 'Released' : 'Adopted'],
  ];
  const indexOf = (key: string) => labels.findIndex(([step]) => step === key);
  const failed = change.status === 'failed' || change.status === 'cancelled' || change.status === 'expired';
  const recoveryRequired = change.status === 'recovery_required';
  const needsConfirmation = change.status === 'awaiting_confirmation' && Boolean(change.preview?.canConfirm);
  const current = change.status === 'planning' ? indexOf('planning')
    : change.status === 'awaiting_confirmation' ? indexOf('approval')
      : change.status === 'executing' || recoveryRequired ? indexOf('executing')
        : failed ? (change.preview ? indexOf('executing') : indexOf('planning'))
          : labels.length;
  const preview = change.preview;
  const detailLines = preview ? [
    isRelease
      ? `Forget ${preview.forgets} · Destroy 0`
      : `Import ${preview.imports} · Create ${preview.diff.toCreate} · Update ${preview.diff.toUpdate} · Destroy ${preview.diff.toDestroy}`,
    ...preview.limitations.map(item => `[${item.severity}] ${item.field}: ${item.explanation}`),
    ...(preview.setupOnConfirm ? [preview.setupOnConfirm] : []),
  ] : [];
  const statusLabel = change.status === 'succeeded'
    ? (isRelease ? 'Released' : 'Adopted')
    : change.status === 'executing'
      ? (isRelease ? 'Releasing' : 'Importing')
      : change.status === 'awaiting_confirmation' && preview && !preview.canConfirm
        ? 'Blocked'
        : OWNERSHIP_STATUS_LABEL[change.status];
  return {
    id: 'ownership:' + change.id,
    source: 'ownership',
    recordId: change.id,
    title: `${isRelease ? 'Release' : 'Adopt'} Service ${change.identity.nativeName}`,
    subject: change.identity.nativeName,
    status: change.status,
    statusLabel,
    phase: failed ? 'failed'
      : change.status === 'succeeded' ? 'succeeded'
        : recoveryRequired ? 'recovery_required'
          : needsConfirmation ? 'needs_confirmation'
            : 'active',
    tone: failed ? 'danger'
      : change.status === 'succeeded' ? 'success'
        : change.status === 'awaiting_confirmation' || recoveryRequired ? 'warning'
          : 'progress',
    steps: buildSteps(labels, current, failed ? 'failed' : recoveryRequired ? 'stopped' : change.status === 'succeeded' ? 'succeeded' : 'active'),
    startedAt: change.createdAt,
    completedAt: change.completedAt,
    errorMessage: recoveryRequired
      ? (plainMessage(change.errorMessage) ?? 'Soldeck could not confirm whether its record of this resource changed. Check it before making another change.')
      : plainMessage(change.errorMessage),
    diff: preview ? {
      toAdd: preview.diff.toCreate,
      toChange: preview.diff.toUpdate,
      toDestroy: preview.diff.toDestroy,
    } : null,
    detail: detailLines.length > 0 ? detailLines.join('\n') : null,
    detailLabel: preview ? (isRelease ? 'Release preview' : 'Adoption preview') : null,
    confirmation: needsConfirmation && environment.protectionTier === 'protected' ? {
      phrase: environment.name,
      prompt: `This is a Protected Environment. Type the Environment name (${environment.name}) to confirm ${isRelease ? 'releasing' : 'adopting'} this Service.`,
      actionLabel: isRelease ? 'Release ownership' : 'Adopt Service',
      destructive: false,
    } : null,
  };
}

/**
 * How a waiting structural change is approved: Protected types the name, Standard clicks. The prompt
 * says why it waits: Protected, the environment reviews changes to resources, or (in any environment) the
 * change undoes something changed outside Soldeck.
 */
function approvalFor(environment: { name: string; reviewChanges?: boolean }, isProtected: boolean, awaitingSetup: boolean, destructive: boolean,
  undoesOutside = false): NonNullable<LiveItem['confirmation']> {
  if (awaitingSetup) {
    return {
      phrase: isProtected ? environment.name : null,
      prompt: 'Soldeck needs its private records bucket in this project before it can preview this change. '
        + 'Nothing has changed in Google Cloud. Approving creates only the bucket; the preview of the change then waits for you again.'
        + (isProtected ? ' Type the Environment name to approve.' : ''),
      actionLabel: 'Create records bucket and preview',
      destructive: false,
    };
  }
  const outside = 'This change sets back or removes settings that were changed outside Soldeck, so it waits for you in every environment. ';
  return {
    phrase: isProtected ? environment.name : null,
    prompt: isProtected
      ? `${undoesOutside ? outside : ''}This is a Protected Environment. Review the change preview, then type the Environment name to apply it.`
      : environment.reviewChanges === true
        ? `${undoesOutside ? outside : ''}This environment reviews changes to resources. Nothing has changed in Google Cloud yet. Review the change preview, then apply it.`
        : undoesOutside
          ? `${outside}The preview names each one. Review it, then apply the change, or discard it to keep what was changed outside Soldeck.`
          : 'This change waits for you. Review the change preview, then apply it.',
    actionLabel: destructive ? 'Apply destructive change' : 'Apply change',
    destructive,
  };
}

export function liveItemFromChange(
  change: StructuralChange,
  lookup: ResourceNameLookup,
  environment: { name: string; protectionTier: 'standard' | 'protected'; reviewChanges?: boolean },
): LiveItem {
  const resource = lookup(change.resourceId);
  const isProtected = environment.protectionTier === 'protected';
  const needsApproval = isProtected || environment.reviewChanges === true || change.status === 'awaiting_confirmation' || change.status === 'discarded' || !!change.confirmedAt;
  const awaitingSetup = change.status === 'awaiting_confirmation' && change.awaitingSetup === true;
  const labels: (readonly [string, string])[] = [
    ['queued', 'Queued'],
    ['planning', 'Planning'],
    ...(needsApproval ? [['approval', 'Approval'] as const] : []),
    ['applying', change.action === 'destroy' ? 'Removing' : 'Applying'],
    ['done', change.action === 'destroy' ? 'Removed' : 'Live'],
  ];
  const indexOf = (key: string) => labels.findIndex(([step]) => step === key);
  const failed = change.status === 'failed';
  const discarded = change.status === 'discarded';
  const recoveryRequired = change.status === 'recovery_required';
  const heldForCutover = change.status === 'awaiting_confirmation' && change.heldForDatabaseCutover === true;
  const current = change.status === 'draft' ? indexOf('queued')
    : change.status === 'planning' ? indexOf('planning')
      : change.status === 'awaiting_confirmation' ? indexOf('approval')
        : change.status === 'applying' || recoveryRequired ? indexOf('applying')
          : failed ? (change.planOutput ? indexOf('applying') : indexOf('planning'))
            : discarded ? indexOf('approval')
              : labels.length;
  const subject = resource?.name ?? null;
  const kind = resource?.kind ?? kindFromPlan(change.planOutput);
  const kindLabel = kind ? RESOURCE_KINDS[kind].label : 'resource';
  const destructive = change.action === 'destroy' || (change.diffSummary?.toDestroy ?? 0) > 0;
  const verb = changeVerb(change, kindLabel, subject);
  const recovery = recoveryRequired ? recoverySummary({
    errorMessage: change.errorMessage,
    subject: subject ? `the ${kindLabel} ${subject}` : `this ${kindLabel}`,
    verbing: gerund(verb),
    lookup: id => {
      const found = lookup(id);
      return found ? { name: found.name, kindLabel: found.kind ? RESOURCE_KINDS[found.kind].label : null } : undefined;
    },
  }) : null;
  return {
    id: 'change:' + change.id,
    source: 'change',
    recordId: change.id,
    title: changeTitle(change, verb, kindLabel, subject),
    subject,
    status: change.status,
    statusLabel: change.status === 'succeeded' && change.action === 'destroy'
      ? 'Removed'
      : heldForCutover
        ? 'Waiting for switch-over approval'
        : CHANGE_STATUS_LABEL[change.status],
    phase: failed ? 'failed'
      : change.status === 'succeeded' || discarded ? 'succeeded'
        : recoveryRequired ? 'recovery_required'
          : change.status === 'awaiting_confirmation' && !heldForCutover ? 'needs_confirmation'
            : 'active',
    tone: failed ? 'danger'
      : change.status === 'succeeded' ? 'success'
        : discarded ? 'neutral'
          : change.status === 'awaiting_confirmation' || recoveryRequired ? 'warning'
            : 'progress',
    steps: buildSteps(labels, current, failed ? 'failed' : recoveryRequired || discarded ? 'stopped' : change.status === 'succeeded' ? 'succeeded' : 'active'),
    startedAt: change.createdAt,
    completedAt: change.completedAt,
    errorMessage: recoveryRequired
      ? (recovery?.fullError ?? 'Soldeck could not tell whether the last change finished. Choose what to do below.')
      : plainMessage(change.errorMessage),
    recovery,
    diff: change.diffSummary,
    detail: readablePlan(change.planOutput, lookup),
    detailLabel: heldForCutover
      ? 'Prepared switch-over (approve it on the database page)'
      : awaitingSetup ? 'Setup needed before the preview'
        : change.planOutput ? 'Preview of changes' : null,
    confirmation: change.status === 'awaiting_confirmation' && !heldForCutover ? {
      ...approvalFor(environment, isProtected, awaitingSetup, destructive, undoesOutsideChanges(change.planOutput)),
      approval: { step: awaitingSetup ? 'records_bucket' : 'change', previewToken: change.previewToken ?? null },
    } : null,
  };
}

const DEPLOYMENT_LABEL: Record<Deployment['status'], string> = {
  queued: 'Queued', building: 'Building', migrating: 'Migrating', rolling_out: 'Rolling out',
  succeeded: 'Succeeded', failed: 'Failed', rolled_back: 'Rolled back',
};

export function liveItemFromDeployment(
  deployment: Deployment,
  lookup: ResourceNameLookup,
  source?: DeploymentSourceConfig,
): LiveItem {
  const hasMigration = !!source?.preDeployMigrationJobId || !!deployment.migrationLogs || deployment.status === 'migrating';
  const labels: (readonly [string, string])[] = [
    ['queued', 'Queued'],
    ['building', 'Build'],
    ...(hasMigration ? [['migrating', 'Migrate'] as const] : []),
    ['rolling_out', 'Rollout'],
    ['done', 'Live'],
  ];
  const indexOf = (key: string) => labels.findIndex(([step]) => step === key);
  const failed = deployment.status === 'failed';
  const finished = deployment.status === 'succeeded' || deployment.status === 'rolled_back';
  const current = finished ? labels.length
    : failed
      ? (deployment.rolloutLogs ? indexOf('rolling_out')
        : deployment.migrationLogs ? indexOf('migrating')
          : deployment.buildLogs ? indexOf('building') : indexOf('queued'))
      : indexOf(deployment.status);
  const subject = lookup(deployment.managedResourceId)?.name ?? null;
  const logs = [
    deployment.buildLogs && `# Build\n${deployment.buildLogs.trimEnd()}`,
    deployment.migrationLogs && `# Migration\n${deployment.migrationLogs.trimEnd()}`,
    deployment.rolloutLogs && `# Rollout\n${deployment.rolloutLogs.trimEnd()}`,
  ].filter(Boolean).join('\n\n');
  return {
    id: 'deployment:' + deployment.id,
    source: 'deployment',
    recordId: deployment.id,
    title: deployment.commitSha || !recordedImageReference(deployment)
      ? `Deploy ${subject ?? 'resource'} @ ${deployment.commitSha.slice(0, 7)}`
      : `Deploy ${subject ?? 'resource'} from ${recordedImageReference(deployment)}`,
    subject,
    status: deployment.status,
    statusLabel: DEPLOYMENT_LABEL[deployment.status],
    phase: failed ? 'failed' : finished ? 'succeeded' : 'active',
    tone: failed ? 'danger' : deployment.status === 'rolled_back' ? 'neutral' : finished ? 'success' : 'progress',
    steps: buildSteps(labels, Math.max(current, 0), failed ? 'failed' : finished ? 'succeeded' : 'active'),
    startedAt: deployment.createdAt,
    completedAt: deployment.completedAt,
    errorMessage: plainMessage(deployment.errorMessage),
    diff: null,
    detail: logs || null,
    detailLabel: logs ? 'Deployment logs' : null,
    confirmation: null,
    startedBy: deployment.startedBy ?? null,
  };
}

/** Operation headlines live with the Activity model so history and live work read the same. */
const OPERATION_TITLE = OPERATION_TITLES;

export function liveItemFromOperation(operation: OperationRecord, environmentName: string): LiveItem {
  const needsApproval = operation.status === 'awaiting_confirmation' || !!operation.confirmedAt;
  const labels: (readonly [string, string])[] = [
    ...(needsApproval ? [['approval', 'Approval'] as const] : []),
    ['queued', 'Queued'],
    ['running', 'Running'],
    ['done', 'Done'],
  ];
  const indexOf = (key: string) => labels.findIndex(([step]) => step === key);
  const failed = operation.status === 'failed';
  const succeeded = operation.status === 'succeeded';
  const current = succeeded ? labels.length
    : failed ? indexOf('running')
      : operation.status === 'awaiting_confirmation' ? indexOf('approval')
        : indexOf(operation.status);
  const logs = operation.logs.join('\n').trimEnd();
  const cleanupNote =
    operation.transferIamCleanup &&
    (operation.transferIamCleanup.status === 'pending' || operation.transferIamCleanup.status === 'failed')
      ? `Transfer IAM cleanup (${operation.transferIamCleanup.status}): ${operation.transferIamCleanup.warning ?? `${operation.transferIamCleanup.pendingGrantCount} temporary grant(s) remaining.`}`
      : '';
  const detailText = [cleanupNote, logs || operation.previewSummary || ''].filter(Boolean).join('\n\n') || null;
  return {
    id: 'operation:' + operation.id,
    source: 'operation',
    recordId: operation.id,
    title: `${OPERATION_TITLE[operation.operationType]} ${operation.resourceName}`,
    subject: operation.resourceName,
    status: operation.status,
    statusLabel: operation.status === 'awaiting_confirmation' ? 'Awaiting approval' : humanizeStatus(operation.status),
    phase: failed ? 'failed' : succeeded ? 'succeeded'
      : operation.status === 'awaiting_confirmation' ? 'needs_confirmation' : 'active',
    tone: failed ? 'danger' : succeeded ? 'success'
      : operation.status === 'awaiting_confirmation' ? 'warning' : 'progress',
    steps: buildSteps(labels, Math.max(current, 0), failed ? 'failed' : succeeded ? 'succeeded' : 'active'),
    startedAt: operation.createdAt,
    completedAt: operation.completedAt,
    errorMessage: plainMessage(operation.errorMessage),
    diff: null,
    detail: detailText,
    detailLabel: logs ? 'Operation output' : cleanupNote ? 'Cleanup warning' : operation.previewSummary ? 'Preview' : null,
    confirmation: operation.status === 'awaiting_confirmation' ? {
      phrase: typeof operation.parameters.confirmationEnvironmentName === 'string'
        ? operation.parameters.confirmationEnvironmentName : operation.targetEnvironmentName ?? environmentName,
      prompt: 'This Operation affects a Protected Environment. Review the preview, then type the Environment name to run it.',
      actionLabel: 'Confirm Operation',
      destructive: operation.operationType === 'db_restore' || operation.operationType === 'db_import' ||
        operation.operationType === 'db_backup_delete',
    } : null,
    startedBy: operation.startedBy ?? null,
  };
}

const TEARDOWN_LABEL: Record<EnvironmentTeardownRun['status'], string> = {
  planning: 'Preparing teardown',
  awaiting_confirmation: 'Awaiting approval',
  destroying: 'Destroying',
  auditing: 'Auditing',
  destroyed: 'Destroyed',
  failed: 'Failed',
  recovery_required: 'Needs recovery',
  discarded: 'Discarded',
};

export function liveItemFromTeardown(
  run: EnvironmentTeardownRun,
  environment: { name: string; protectionTier: 'standard' | 'protected' },
): LiveItem {
  const needsApproval = environment.protectionTier === 'protected' || run.status === 'awaiting_confirmation' || run.status === 'discarded';
  // Waiting for Google Cloud to release the free network: Soldeck finishes by itself, nothing for the user to do.
  const finishing = isTeardownFinishing(run);
  const labels: (readonly [string, string])[] = [
    ['planning', 'Planning'],
    ...(needsApproval ? [['awaiting_confirmation', 'Approval'] as const] : []),
    ['destroying', finishing ? 'Waiting for Google' : 'Destroying'],
    ['auditing', 'Auditing'],
    ['done', 'Destroyed'],
  ];
  const indexOf = (key: string) => labels.findIndex(([step]) => step === key);
  const failed = run.status === 'failed';
  const recovery = run.status === 'recovery_required' && !finishing;
  const destroyed = run.status === 'destroyed';
  // Discarded: nothing was destroyed; it ended at the approval step.
  const discarded = run.status === 'discarded';
  const current = destroyed ? labels.length
    : discarded ? indexOf('awaiting_confirmation')
    : failed ? (run.postAuditItems.length > 0 ? indexOf('auditing') : indexOf('destroying'))
      : recovery || finishing ? indexOf('destroying')
        : indexOf(run.status);
  return {
    id: 'teardown:' + run.id,
    source: 'teardown',
    recordId: run.id,
    title: `Tear down Environment ${environment.name}`,
    subject: environment.name,
    status: run.status,
    statusLabel: finishing ? 'Finishing teardown' : TEARDOWN_LABEL[run.status],
    phase: failed ? 'failed' : destroyed || discarded ? 'succeeded'
      : run.status === 'awaiting_confirmation' || recovery ? 'needs_confirmation' : 'active',
    tone: failed ? 'danger' : destroyed ? 'success' : discarded ? 'neutral' : run.status === 'awaiting_confirmation' || recovery ? 'warning' : 'progress',
    steps: buildSteps(labels, Math.max(current, 0), failed ? 'failed' : destroyed ? 'succeeded' : discarded ? 'stopped' : 'active'),
    startedAt: run.createdAt,
    completedAt: run.completedAt,
    // While planning, the message is why the preview is made again; the new preview starts with it.
    errorMessage: run.status === 'planning' || finishing ? null : plainMessage(run.recoveryReason ?? run.errorMessage),
    diff: null,
    detail: run.destroyPreview,
    detailLabel: run.destroyPreview ? 'Teardown preview' : null,
    confirmation: run.status === 'awaiting_confirmation' ? {
      phrase: environment.name,
      prompt: `This permanently destroys every Managed Resource in this ${environment.protectionTier === 'protected' ? 'Protected ' : ''}Environment as listed in the teardown preview. Type the Environment name to confirm.`,
      actionLabel: 'Destroy Managed Resources',
      destructive: true,
      planDigest: run.planDigest ?? null,
    } : null,
    // The same words as the Danger zone's teardown history.
    note: finishing ? plainMessage(run.recoveryReason) : null,
  };
}

export function liveItemFromAudit(audit: CloudAuditReport): LiveItem {
  const labels = [['queued', 'Queued'], ['running', 'Scanning'], ['done', 'Report ready']] as const;
  const failed = audit.status === 'failed';
  const succeeded = audit.status === 'succeeded';
  const current = succeeded ? labels.length : failed ? 1 : audit.status === 'running' ? 1 : 0;
  return {
    id: 'audit:' + audit.id,
    source: 'audit',
    recordId: audit.id,
    title: 'Billable resource audit',
    subject: null,
    status: audit.status,
    statusLabel: succeeded ? `${audit.billableCount} billable` : failed ? 'Failed' : audit.status === 'running' ? 'Scanning' : 'Queued',
    phase: failed ? 'failed' : succeeded ? 'succeeded' : 'active',
    tone: failed ? 'danger' : succeeded ? 'success' : 'progress',
    steps: buildSteps(labels, current, failed ? 'failed' : succeeded ? 'succeeded' : 'active'),
    startedAt: audit.createdAt,
    completedAt: audit.completedAt,
    errorMessage: plainMessage(audit.errorMessage),
    diff: null,
    detail: null,
    detailLabel: null,
    confirmation: null,
  };
}

export function liveItemForSync(startedAt: string): LiveItem {
  return {
    id: 'sync:' + startedAt,
    source: 'sync',
    recordId: startedAt,
    title: 'Sync from GCP',
    subject: null,
    status: 'running',
    statusLabel: 'Syncing',
    phase: 'active',
    tone: 'progress',
    steps: buildSteps([['queued', 'Queued'], ['running', 'Syncing'], ['done', 'Synced']], 1, 'active'),
    startedAt,
    completedAt: null,
    errorMessage: null,
    diff: null,
    detail: null,
    detailLabel: null,
    confirmation: null,
  };
}

/**
 * Recovers `resourceId → name` for resources that no longer exist, from the
 * Audit Log entries written when their plans were requested.
 */
export function resourceNamesFromAudit(entries: readonly AuditLogEntry[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const entry of entries) {
    const details = entry.details as { resourceId?: unknown; name?: unknown; spec?: { name?: unknown } };
    const name = typeof details.spec?.name === 'string' ? details.spec.name
      : typeof details.name === 'string' ? details.name : null;
    if (typeof details.resourceId === 'string' && name && !names.has(details.resourceId)) {
      names.set(details.resourceId, name);
    }
  }
  return names;
}

/** `structural_change_applied` → `Structural change applied`. */
export function humanizeAction(action: string): string {
  const text = action.replaceAll('_', ' ').trim();
  return text ? text[0].toUpperCase() + text.slice(1) : 'Activity';
}

/** `+1 to add`, `~2 to change`, `-1 to destroy` chips; omits zero counts. */
export function diffParts(diff: StructuralChangeDiff | null): { key: 'add' | 'change' | 'destroy'; text: string }[] {
  if (!diff) return [];
  const parts: { key: 'add' | 'change' | 'destroy'; text: string }[] = [];
  if (diff.toAdd > 0) parts.push({ key: 'add', text: `+${diff.toAdd} to add` });
  if (diff.toChange > 0) parts.push({ key: 'change', text: `~${diff.toChange} to change` });
  if (diff.toDestroy > 0) parts.push({ key: 'destroy', text: `-${diff.toDestroy} to destroy` });
  return parts;
}
