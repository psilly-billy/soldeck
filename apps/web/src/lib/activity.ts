/**
 * Activity: the one history model shared by the org-wide /activity page, the project
 * workspace Activity tab, and GET /api/activity.
 *
 * An `ActivityEvent` is one row in the timeline. By default the audit entries written
 * for the same Operation, Deployment, structural change, teardown, or request are
 * merged into one event that shows the latest state. In raw mode every audit entry is
 * its own event.
 *
 * Pure module: no React, no fetching, no Node APIs, so both the server and the client use it.
 */
import { parseStartedBy, startedByFromActor, type AuditLogEntry, type AuditLogFilter, type OperationRecord, type StartedBy } from '@soldeck/core';
import {
  ACTIVITY_CATEGORIES, actionsForCategory, auditActionCategory, auditActionLabel, auditOutcomeLabel,
  type ActivityCategory, type ActivityEventCategory,
} from './audit-labels';
import { inspectHref } from './inspect-url';
import { deployedImageLabel } from './image-reference';
import {
  legacyEnvironmentHref, projectHref, resolveProjectLocation, RESOURCE_DETAIL_SEGMENTS, resourceDetailHref, workspaceHref,
  type ResourceDetailKind, type ResourceDetailOrigin, type WorkspaceHrefOptions,
} from './workspace-urls';

/** Same tones as the workspace status pills. */
export type ActivityTone = 'success' | 'progress' | 'warning' | 'danger' | 'neutral' | 'info';

/** What an event is about. `entry` is a single audit entry that belongs to no larger record. */
export type ActivityEventKind = 'operation' | 'deployment' | 'teardown' | 'change' | 'ownership' | 'sync' | 'request' | 'entry';

export interface ActivityProject {
  cloudTargetId: string;
  /** GCP project ID, when known. */
  projectId: string | null;
  /** Display name, when known. */
  name: string | null;
}

export interface ActivityEnvironment {
  id: string;
  name: string | null;
  /** True when the entry references an environment that has since been deleted. */
  deleted?: boolean;
}

export interface ActivityEvent {
  /** Stable across polls, e.g. `operation:<uuid>` or `audit:<entry id>`. */
  id: string;
  kind: ActivityEventKind;
  category: ActivityEventCategory;
  /** Raw action of the latest audit entry; empty for events that have no audit entry yet. */
  action: string;
  /** Sentence-style headline, e.g. `Run Job` or `Deployment completed`. */
  title: string;
  /** Resource or subject name, when there is one. */
  subject: string | null;
  /** Raw outcome or status of the latest state. */
  outcome: string;
  statusLabel: string;
  tone: ActivityTone;
  actor: string;
  /** Who started it: a signed-in user, a scheduled sync, a GitHub push, or Soldeck itself. */
  startedBy: StartedBy | null;
  /** When the latest state was recorded (ISO). The timeline sorts on this. */
  occurredAt: string;
  /** When the first entry was recorded (ISO). */
  startedAt: string;
  project: ActivityProject | null;
  environment: ActivityEnvironment | null;
  operationId?: string;
  deploymentId?: string;
  changeId?: string;
  teardownId?: string;
  /** Canonical workspace URL of the project and environment, when known. */
  href: string | null;
  /** Link to the resource or record the event is about, when it can be derived. */
  resourceHref: string | null;
  /**
   * Set by the server when the page `href` would open no longer exists (the project was
   * disconnected with nothing left to show, or removed). The UI shows the name as plain text.
   */
  hrefRemoved?: 'removed' | 'disconnected';
  /** Set by the server when the page `resourceHref` would open no longer exists. */
  resourceRemoved?: boolean;
  /**
   * Keys (`activityTargetKey`) of every link target of this event that no longer exists, so the
   * inspector can show those links as plain text too. Set by the server.
   */
  removedTargets?: string[];
  /** The audit entries behind the event, newest first. */
  entries: AuditLogEntry[];
}

export interface ActivityPage {
  events: ActivityEvent[];
  nextCursor: string | null;
}

/* ------------------------------------------------------------------ */
/* Labels                                                              */
/* ------------------------------------------------------------------ */

export const OPERATION_TITLES: Record<OperationRecord['operationType'], string> = {
  job_run: 'Run Job',
  db_backup: 'Back up Database',
  db_restore: 'Restore Database',
  db_backup_delete: 'Delete Database backup',
  db_clone: 'Clone Database',
  db_start: 'Start Database',
  db_stop: 'Stop Database',
  db_restart: 'Restart Database',
  db_failover: 'Fail over Database',
  db_export: 'Export Database',
  db_import: 'Import Database',
  db_promote_replica: 'Promote Replica',
  external_revision_rollback: 'Roll back Service',
  service_traffic_update: 'Update Service traffic',
  service_rollback: 'Roll back Service',
  external_secret_rotate: 'Rotate Secret',
  bucket_delete: 'Delete Bucket',
  bucket_empty_and_delete: 'Empty and Delete Bucket',
  state_bucket_move: 'Move Soldeck records to project bucket',
  external_resource_delete: 'Delete from Google Cloud',
};

export function operationTitle(operationType: string | null | undefined): string {
  return (operationType && OPERATION_TITLES[operationType as OperationRecord['operationType']]) || 'Operation';
}

const SUCCESS = new Set(['succeeded', 'healthy', 'accepted', 'completed', 'destroyed', 'adopted', 'released', 'live', 'resolved', 'moved']);
const PROGRESS = new Set(['queued', 'requested', 'running', 'pending', 'planning', 'applying', 'building', 'migrating', 'rolling_out', 'destroying', 'auditing', 'executing']);
const WARNING = new Set(['awaiting_confirmation', 'recovery_required', 'blocked', 'partial', 'unknown', 'not_ready', 'not_moved']);
const DANGER = new Set(['failed', 'error', 'rejected', 'unhealthy']);

export function toneForOutcome(outcome: string | null | undefined): ActivityTone {
  const key = (outcome ?? '').trim().toLowerCase();
  if (SUCCESS.has(key)) return 'success';
  if (DANGER.has(key)) return 'danger';
  if (WARNING.has(key)) return 'warning';
  if (PROGRESS.has(key)) return 'progress';
  return 'neutral';
}

/* ------------------------------------------------------------------ */
/* Grouping                                                            */
/* ------------------------------------------------------------------ */

/** Detail keys, strongest first, that tie audit entries to one record. */
const REF_KINDS = [
  ['operationId', 'operation'],
  ['deploymentId', 'deployment'],
  ['teardownId', 'teardown'],
  ['changeId', 'change'],
  ['ownershipChangeId', 'ownership'],
  ['discoveryId', 'sync'],
  // A cost scan or connection check: the request and its completion are one row.
  ['auditId', 'request'],
  ['verificationId', 'request'],
  ['mutationId', 'request'],
  ['correlationId', 'request'],
] as const;

export type ActivityRefKey = typeof REF_KINDS[number][0];

export interface ActivityRef {
  key: ActivityRefKey;
  kind: Exclude<ActivityEventKind, 'entry'>;
  value: string;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** The record an audit entry belongs to, or null when it stands alone. */
export function activityRefOf(entry: Pick<AuditLogEntry, 'details'>): ActivityRef | null {
  const details = entry.details ?? {};
  for (const [key, kind] of REF_KINDS) {
    const value = text(details[key]);
    if (value) return { key, kind, value };
  }
  return null;
}

const REF_PREFIX: Partial<Record<ActivityRefKey, string>> = {
  correlationId: 'c', mutationId: 'm', auditId: 'a', verificationId: 'v',
};

/** Group id of an entry: `operation:<id>` for grouped entries, `audit:<entry id>` otherwise. */
export function activityGroupId(entry: AuditLogEntry): string {
  const ref = activityRefOf(entry);
  return ref ? `${ref.kind}:${REF_PREFIX[ref.key] ?? ''}${ref.value}` : `audit:${entry.id}`;
}

function entryTime(entry: AuditLogEntry): number {
  const time = Date.parse(entry.occurredAt);
  return Number.isNaN(time) ? 0 : time;
}

/** Newest first: by time, then by id (ids grow monotonically). */
export function compareEntriesNewestFirst(a: AuditLogEntry, b: AuditLogEntry): number {
  const byTime = entryTime(b) - entryTime(a);
  if (byTime !== 0) return byTime;
  const idA = /^\d+$/.test(a.id) ? BigInt(a.id) : 0n;
  const idB = /^\d+$/.test(b.id) ? BigInt(b.id) : 0n;
  return idA === idB ? 0 : idB > idA ? 1 : -1;
}

/**
 * Splits entries (newest first) into groups that belong to the same record. Groups keep
 * the order of their newest entry; entries inside a group are newest first.
 */
export function groupAuditEntries(entries: readonly AuditLogEntry[]): AuditLogEntry[][] {
  const groups = new Map<string, AuditLogEntry[]>();
  for (const entry of entries) {
    const id = activityGroupId(entry);
    const group = groups.get(id);
    if (group) group.push(entry);
    else groups.set(id, [entry]);
  }
  return [...groups.values()].map(group => [...group].sort(compareEntriesNewestFirst));
}

/* ------------------------------------------------------------------ */
/* Events                                                              */
/* ------------------------------------------------------------------ */

function subjectOf(entries: readonly AuditLogEntry[]): string | null {
  for (const entry of entries) {
    const details = entry.details as {
      spec?: { name?: unknown }; name?: unknown; resourceName?: unknown; jobName?: unknown; serviceName?: unknown;
      bucketName?: unknown; nativeName?: unknown; secretName?: unknown; databaseName?: unknown; topicName?: unknown; agentName?: unknown;
    };
    const name = text(details.resourceName) ?? text(details.spec?.name) ?? text(details.name) ?? text(details.jobName)
      ?? text(details.serviceName) ?? text(details.bucketName) ?? text(details.secretName) ?? text(details.topicName) ?? text(details.nativeName)
      ?? text(details.agentName);
    if (name) return name;
  }
  return null;
}

function firstDetail(entries: readonly AuditLogEntry[], key: string): string | null {
  for (const entry of entries) {
    const value = text(entry.details?.[key]);
    if (value) return value;
  }
  return null;
}

const KIND_TITLE_WORDS: Record<ResourceDetailKind, string> = {
  service: 'Service', job: 'Job', database: 'Database', secret: 'Secret', bucket: 'Bucket', topic: 'Topic',
};

/**
 * Display names for the automatic parts of Soldeck that write to the log. People and API
 * actors keep their own names.
 */
const SYSTEM_ACTOR_LABELS: Record<string, string> = {
  'audit worker': 'Soldeck (automatic check)',
  'discovery worker': 'Soldeck (automatic sync)',
  'discovery scheduler': 'Soldeck (scheduled sync)',
  'verification worker': 'Soldeck (automatic check)',
  'verification reconciler': 'Soldeck (automatic check)',
  'operations worker': 'Soldeck',
  'structural worker': 'Soldeck',
  'teardown worker': 'Soldeck',
  system: 'Soldeck',
};

/**
 * Who started the record behind an entry: the `startedBy` stored with the request (Deployments
 * add the GitHub repository there), otherwise read from the entry's actor.
 */
export function activityStartedBy(entry: Pick<AuditLogEntry, 'actor' | 'details'>): StartedBy | null {
  return parseStartedBy(entry.details?.startedBy) ?? startedByFromActor(entry.actor);
}

/** Who did it, in plain words: "Soldeck (automatic check)" instead of "audit worker". */
export function activityActorLabel(actor: string | null | undefined): string {
  const raw = (actor ?? '').trim();
  return SYSTEM_ACTOR_LABELS[raw.toLowerCase()] ?? raw;
}

function isDestroyChange(entries: readonly AuditLogEntry[]): boolean {
  return entries.some(entry => entry.details?.action === 'destroy');
}

/**
 * The one event title, used for the org timeline, the environment timeline and the inspector.
 * The subject (resource name) is shown next to it, never inside it.
 */
export function activityEventTitle(kind: ActivityEventKind, entries: readonly AuditLogEntry[], latest: AuditLogEntry): string {
  return titleFor(kind, entries, latest);
}

/**
 * Entries whose stored outcome "succeeded" only means they were recorded: an AI agent's proposal
 * waits for the person, so it reads "Proposed" in a neutral tone, not a green "Succeeded".
 */
const RECORDED_ONLY: Readonly<Record<string, { label: string; tone: ActivityTone }>> = {
  agent_proposal_left: { label: 'Proposed', tone: 'neutral' },
};

/** How an entry's outcome reads for its action, when that differs from the outcome alone; else null. */
export function actionOutcome(entry: Pick<AuditLogEntry, 'action' | 'outcome'>): { label: string; tone: ActivityTone } | null {
  return entry.outcome === 'succeeded' ? RECORDED_ONLY[entry.action] ?? null : null;
}

/** The status shown for an event: a removal that succeeded reads "Removed". */
export function activityEventStatusLabel(kind: ActivityEventKind, entries: readonly AuditLogEntry[], latest: AuditLogEntry): string {
  if (kind === 'change' && latest.outcome === 'succeeded' && isDestroyChange(entries)) return 'Removed';
  return actionOutcome(latest)?.label ?? auditOutcomeLabel(latest.outcome);
}

function titleFor(kind: ActivityEventKind, entries: readonly AuditLogEntry[], latest: AuditLogEntry): string {
  switch (kind) {
    case 'operation':
      return operationTitle(firstDetail(entries, 'operationType')) === 'Operation'
        ? auditActionLabel(latest.action)
        : operationTitle(firstDetail(entries, 'operationType'));
    case 'deployment': {
      const sha = firstDetail(entries, 'commitSha');
      if (sha) return `Deploy @ ${sha.slice(0, 7)}`;
      // An image deploy by tag: the tag the user gave and the digest it was pinned to.
      const label = deployedImageLabel({ image: firstDetail(entries, 'image'), imageReference: firstDetail(entries, 'imageReference') });
      return label && firstDetail(entries, 'imageReference') ? `Deploy ${label}` : 'Deployment';
    }
    case 'change': {
      const resourceKind = inferResourceKind(entries);
      const noun = resourceKind ? KIND_TITLE_WORDS[resourceKind] : 'resource';
      return isDestroyChange(entries) ? `Remove ${noun}` : resourceKind ? `Change ${noun}` : 'Resource change';
    }
    case 'request':
      if (firstDetail(entries, 'auditId')) return 'Run cost scan';
      if (firstDetail(entries, 'verificationId')) return 'Check connection';
      return auditActionLabel(latest.action);
    case 'teardown':
      return 'Environment teardown';
    case 'sync':
      return 'Sync project';
    default:
      return auditActionLabel(latest.action);
  }
}

/**
 * True when an audit entry references an environment that has been deleted.
 * `audit_log` left-joins `environments`, where `name` is NOT NULL, so a present
 * `environmentId` with a null/blank `environmentName` means the environment row is gone.
 */
export function isDeletedEnvironment(entry: Pick<AuditLogEntry, 'environmentId' | 'environmentName'>): boolean {
  return Boolean(entry.environmentId && !entry.environmentName?.trim());
}

export interface ScopeHrefOptions extends WorkspaceHrefOptions {
  /** When true, the environment no longer exists; fall back to the project URL (or null). */
  environmentDeleted?: boolean;
}

/** Workspace URL for the scope an entry was recorded in. */
export function scopeHref(
  cloudTargetId: string | null | undefined,
  environmentId: string | null | undefined,
  options?: ScopeHrefOptions,
): string | null {
  const liveEnvironmentId = options?.environmentDeleted ? null : environmentId;
  if (cloudTargetId) return workspaceHref(cloudTargetId, liveEnvironmentId, options);
  if (liveEnvironmentId) return legacyEnvironmentHref(liveEnvironmentId, options);
  return null;
}

function inferResourceKind(entries: readonly AuditLogEntry[]): ResourceDetailKind | null {
  for (const entry of entries) {
    const rt = text(entry.details?.resourceType) ?? text(entry.details?.kind);
    if (rt && rt in RESOURCE_DETAIL_SEGMENTS) return rt as ResourceDetailKind;
    const op = text(entry.details?.operationType);
    if (op) {
      if (op.startsWith('db_')) return 'database';
      if (op.startsWith('job_')) return 'job';
      if (op.startsWith('bucket_')) return 'bucket';
      if (op.startsWith('service_') || op === 'external_revision_rollback') return 'service';
      if (op.includes('secret')) return 'secret';
    }
    const action = entry.action;
    if (action.startsWith('service_') || action.startsWith('managed_service_') || action.startsWith('deployment_') || action.startsWith('git_deployment_')) return 'service';
    if (action.startsWith('job_') || action.startsWith('managed_job_')) return 'job';
    if (action.startsWith('database_') || action.startsWith('managed_database_') || action.startsWith('db_')) return 'database';
    if (action.startsWith('secret_') || action.startsWith('managed_secret_')) return 'secret';
    if (action.startsWith('bucket_') || action.startsWith('managed_bucket_')) return 'bucket';
    if (action.startsWith('topic_') || action.startsWith('managed_topic_')) return 'topic';
  }
  return null;
}

function resourceDetailFromEntries(entries: readonly AuditLogEntry[]): {
  kind: ResourceDetailKind;
  origin: ResourceDetailOrigin;
  id: string;
} | null {
  const kind = inferResourceKind(entries);
  if (!kind) return null;
  const managedId = firstDetail(entries, 'managedResourceId');
  const externalId = firstDetail(entries, 'externalResourceId');
  const rawOrigin = firstDetail(entries, 'origin') ?? firstDetail(entries, 'ownership');
  // Database administration entries carry `databaseId` for Managed and GCP-only instances alike,
  // without saying which. Use it only when the entry states the origin, so the link never 404s.
  const databaseId = rawOrigin === 'managed' || rawOrigin === 'external' ? firstDetail(entries, 'databaseId') : undefined;
  const genericId = firstDetail(entries, 'resourceId') ?? databaseId ?? firstDetail(entries, 'serviceId');
  const origin: ResourceDetailOrigin = rawOrigin === 'external'
    ? 'external'
    : rawOrigin === 'managed'
      ? 'managed'
      : managedId ? 'managed' : externalId ? 'external' : 'managed';
  const id = origin === 'external' ? (externalId ?? genericId) : (managedId ?? genericId);
  if (!id) return null;
  return { kind, origin, id };
}

function resourceHrefFor(
  kind: ActivityEventKind,
  ref: ActivityRef | null,
  entry: AuditLogEntry,
  entries: readonly AuditLogEntry[],
  environmentDeleted: boolean,
): string | null {
  if (!entry.environmentId && !entry.cloudTargetId) return null;
  if (kind === 'operation' && ref) {
    const href = scopeHref(entry.cloudTargetId, entry.environmentId, { tab: 'activity', environmentDeleted });
    return href && inspectHref(href, { kind: 'operation', id: ref.value });
  }
  if (kind === 'deployment' && entry.environmentId) {
    const href = scopeHref(entry.cloudTargetId, entry.environmentId, { tab: 'deployments', environmentDeleted });
    return href && ref ? inspectHref(href, { kind: 'deployment', id: ref.value }) : href;
  }
  if (auditActionCategory(entry.action) === 'billing' && entry.cloudTargetId) {
    return projectHref(entry.cloudTargetId, {
      tab: 'billing',
      env: environmentDeleted ? undefined : entry.environmentId,
    });
  }
  // Agent keys live in Settings, not on the project's Access tab.
  if (auditActionCategory(entry.action) === 'access' && entry.cloudTargetId && !entry.action.startsWith('agent_key_')) {
    return projectHref(entry.cloudTargetId, {
      tab: entry.action.startsWith('gcp_api_') ? 'apis' : 'access',
      env: environmentDeleted ? undefined : entry.environmentId,
    });
  }
  const detail = resourceDetailFromEntries(entries);
  if (detail) {
    if (environmentDeleted && detail.origin === 'managed') return null;
    return resourceDetailHref(detail, { environmentId: environmentDeleted ? null : entry.environmentId });
  }
  return null;
}

/**
 * Builds one event from audit entries that belong together. `raw` events are single
 * entries keyed by their audit id, even when they reference a record.
 */
export function activityEventFromEntries(
  group: readonly AuditLogEntry[],
  options: { raw?: boolean; missing?: ActivityMissingTargets | null } = {},
): ActivityEvent {
  if (group.length === 0) throw new Error('An activity event needs at least one audit entry.');
  const entries = [...group].sort(compareEntriesNewestFirst);
  const latest = entries[0];
  const first = entries[entries.length - 1];
  const ref = activityRefOf(latest) ?? entries.map(activityRefOf).find(Boolean) ?? null;
  const kind: ActivityEventKind = options.raw || !ref ? 'entry' : ref.kind;
  const scoped = entries.find(entry => entry.cloudTargetId) ?? entries.find(entry => entry.environmentId) ?? latest;
  const envDeleted = isDeletedEnvironment(scoped);
  const operationId = firstDetail(entries, 'operationId');
  const deploymentId = firstDetail(entries, 'deploymentId');
  const changeId = firstDetail(entries, 'changeId');
  const teardownId = firstDetail(entries, 'teardownId');
  const missing = options.missing ?? null;
  const linkKind: ActivityEventKind = kind === 'entry' && operationId ? 'operation' : kind;
  const builtHref = scopeHref(scoped.cloudTargetId, scoped.environmentId, { environmentDeleted: envDeleted });
  const builtResourceHref = resourceHrefFor(linkKind, ref, scoped, entries, envDeleted);
  const hrefGone = builtHref && missing ? scopeTargetMissing(scoped, envDeleted, missing) : null;
  // A Managed resource goes with its deleted environment: its page is gone too.
  const detailForLink = linkKind === 'operation' || linkKind === 'deployment' ? null : resourceDetailFromEntries(entries);
  const goneWithEnvironment = !builtResourceHref && envDeleted && detailForLink?.origin === 'managed'
    && !['billing', 'access'].includes(auditActionCategory(scoped.action));
  const resourceGone = goneWithEnvironment || Boolean(builtResourceHref && missing
    && resourceTargetMissing(linkKind, ref, scoped, entries, envDeleted, missing));
  const removedTargets = missing ? activityLinkTargetKeys(entries).filter(key => missing.has(key)) : [];
  return {
    id: kind === 'entry' ? `audit:${latest.id}` : activityGroupId(latest),
    kind,
    category: auditActionCategory(kind === 'entry' ? latest.action : first.action),
    action: latest.action,
    title: options.raw ? auditActionLabel(latest.action) : activityEventTitle(kind, entries, latest),
    subject: subjectOf(entries),
    outcome: latest.outcome,
    statusLabel: options.raw ? actionOutcome(latest)?.label ?? auditOutcomeLabel(latest.outcome) : activityEventStatusLabel(kind, entries, latest),
    tone: actionOutcome(latest)?.tone ?? toneForOutcome(latest.outcome),
    actor: activityActorLabel((kind === 'entry' ? latest : first).actor),
    startedBy: activityStartedBy(kind === 'entry' ? latest : first),
    occurredAt: latest.occurredAt,
    startedAt: first.occurredAt,
    project: scoped.cloudTargetId
      ? { cloudTargetId: scoped.cloudTargetId, projectId: scoped.cloudTargetProjectId, name: scoped.cloudTargetName }
      : null,
    environment: scoped.environmentId
      ? { id: scoped.environmentId, name: scoped.environmentName, ...(envDeleted ? { deleted: true } : {}) }
      : null,
    ...(operationId ? { operationId } : {}),
    ...(deploymentId ? { deploymentId } : {}),
    ...(changeId ? { changeId } : {}),
    ...(teardownId ? { teardownId } : {}),
    href: hrefGone ? null : builtHref,
    resourceHref: resourceGone ? null : builtResourceHref,
    ...(hrefGone ? { hrefRemoved: hrefGone } : {}),
    ...(resourceGone ? { resourceRemoved: true } : {}),
    ...(removedTargets.length ? { removedTargets } : {}),
    entries,
  };
}

/* ------------------------------------------------------------------ */
/* Links whose target is gone                                          */
/* ------------------------------------------------------------------ */

/**
 * One page an Activity link can open, as a stable key:
 * `project:<id>`, `environment:<id>`, `deployment:<id>`, `operation:<id>`,
 * `resource:<kind>:<origin>:<id>` (kind `*` for "a Managed resource of any kind").
 */
export type ActivityTarget =
  | { type: 'project' | 'environment' | 'deployment' | 'operation'; id: string }
  | { type: 'resource'; kind: ResourceDetailKind | '*'; origin: ResourceDetailOrigin; id: string };

export function activityTargetKey(target: ActivityTarget): string {
  return target.type === 'resource'
    ? `resource:${target.kind}:${target.origin}:${target.id}`
    : `${target.type}:${target.id}`;
}

/**
 * The link targets the server found missing for a page of events: `has(key)` for any key,
 * plus why a project has no page (`disconnected` when it was disconnected and owns no Environment).
 */
export interface ActivityMissingTargets {
  has(key: string): boolean;
  projectState(cloudTargetId: string): 'removed' | 'disconnected' | null;
}

/** Shape returned by the database lookup (`findMissingLinkTargets`). */
export interface ActivityMissingTargetLists {
  projects: Record<string, 'removed' | 'disconnected'>;
  environments: readonly string[];
  deployments: readonly string[];
  operations: readonly string[];
  resources: readonly string[];
}

export function activityMissingTargets(lists: ActivityMissingTargetLists): ActivityMissingTargets {
  const keys = new Set<string>([
    ...Object.keys(lists.projects).map(id => `project:${id}`),
    ...lists.environments.map(id => `environment:${id}`),
    ...lists.deployments.map(id => `deployment:${id}`),
    ...lists.operations.map(id => `operation:${id}`),
    ...lists.resources.map(key => `resource:${key}`),
  ]);
  return {
    has: key => keys.has(key),
    projectState: id => lists.projects[id] ?? null,
  };
}

/** A missing-targets view built from the keys stored on an event (`removedTargets`). */
export function missingTargetsFromKeys(keys: readonly string[] | null | undefined): ActivityMissingTargets {
  const set = new Set(keys ?? []);
  return { has: key => set.has(key), projectState: id => (set.has(`project:${id}`) ? 'removed' : null) };
}

/** Every page the links of these entries (event row, inspector, entry links) can open. */
export function activityLinkTargets(entries: readonly AuditLogEntry[]): ActivityTarget[] {
  const targets = new Map<string, ActivityTarget>();
  const add = (target: ActivityTarget | null) => { if (target) targets.set(activityTargetKey(target), target); };
  for (const entry of entries) {
    if (entry.cloudTargetId) add({ type: 'project', id: entry.cloudTargetId });
    if (entry.environmentId) add({ type: 'environment', id: entry.environmentId });
    const deploymentId = text(entry.details?.deploymentId);
    if (deploymentId) add({ type: 'deployment', id: deploymentId });
    const operationId = text(entry.details?.operationId);
    if (operationId) add({ type: 'operation', id: operationId });
    const managedResourceId = text(entry.details?.managedResourceId);
    if (managedResourceId) add({ type: 'resource', kind: '*', origin: 'managed', id: managedResourceId });
    const detail = resourceDetailFromEntries([entry]);
    if (detail) add({ type: 'resource', ...detail });
  }
  const combined = resourceDetailFromEntries(entries);
  if (combined) add({ type: 'resource', ...combined });
  return [...targets.values()];
}

function activityLinkTargetKeys(entries: readonly AuditLogEntry[]): string[] {
  return activityLinkTargets(entries).map(activityTargetKey);
}

/** Why the workspace page of a scope has gone, or null while it is still there. */
function scopeTargetMissing(
  scoped: Pick<AuditLogEntry, 'cloudTargetId' | 'environmentId'>,
  environmentDeleted: boolean,
  missing: ActivityMissingTargets,
): 'removed' | 'disconnected' | null {
  const environmentLive = Boolean(scoped.environmentId) && !environmentDeleted
    && !missing.has(`environment:${scoped.environmentId}`);
  if (environmentLive) return null;
  if (scoped.cloudTargetId) return missing.projectState(scoped.cloudTargetId);
  return scoped.environmentId ? 'removed' : null;
}

function resourceTargetMissing(
  kind: ActivityEventKind,
  ref: ActivityRef | null,
  entry: AuditLogEntry,
  entries: readonly AuditLogEntry[],
  environmentDeleted: boolean,
  missing: ActivityMissingTargets,
): boolean {
  if (kind === 'operation' && ref) {
    return Boolean(scopeTargetMissing(entry, environmentDeleted, missing)) || missing.has(`operation:${ref.value}`);
  }
  if (kind === 'deployment' && entry.environmentId) {
    return Boolean(scopeTargetMissing(entry, environmentDeleted, missing))
      || Boolean(ref && missing.has(`deployment:${ref.value}`));
  }
  const category = auditActionCategory(entry.action);
  if ((category === 'billing' || category === 'access') && entry.cloudTargetId) {
    return missing.projectState(entry.cloudTargetId) !== null;
  }
  const detail = resourceDetailFromEntries(entries);
  return Boolean(detail && missing.has(activityTargetKey({ type: 'resource', ...detail })));
}

/** The database lookup behind `lookupMissingTargets` (`findMissingLinkTargets` in packages/db). */
export type ActivityTargetFinder = (targets: {
  cloudTargetIds: string[]; environmentIds: string[]; deploymentIds: string[]; operationIds: string[];
  resources: Array<{ kind: string; origin: 'managed' | 'external'; id: string }>;
}) => Promise<ActivityMissingTargetLists>;

/** Looks up every link target of a page of events at once. */
export async function lookupMissingTargets(
  find: ActivityTargetFinder | undefined,
  targets: readonly ActivityTarget[],
): Promise<ActivityMissingTargets> {
  const lists = {
    cloudTargetIds: [] as string[], environmentIds: [] as string[], deploymentIds: [] as string[], operationIds: [] as string[],
    resources: [] as Array<{ kind: string; origin: 'managed' | 'external'; id: string }>,
  };
  for (const target of targets) {
    if (target.type === 'project') lists.cloudTargetIds.push(target.id);
    else if (target.type === 'environment') lists.environmentIds.push(target.id);
    else if (target.type === 'deployment') lists.deploymentIds.push(target.id);
    else if (target.type === 'operation') lists.operationIds.push(target.id);
    else if (target.type === 'resource') lists.resources.push({ kind: target.kind, origin: target.origin, id: target.id });
  }
  if (!find || targets.length === 0) {
    return activityMissingTargets({ projects: {}, environments: [], deployments: [], operations: [], resources: [] });
  }
  return activityMissingTargets(await find(lists));
}

/** Text shown in place of a link whose page is gone. */
export function removedSuffix(state: 'removed' | 'disconnected' | boolean | null | undefined): string {
  return state === 'disconnected' ? '(disconnected)' : '(removed)';
}

/**
 * Rebuilds events with the links whose pages are gone turned into plain text. `lookup` gets every
 * link target of the page in one call (one database query), so the cost does not grow per row.
 */
export async function withRemovedLinks(
  events: readonly ActivityEvent[],
  lookup: (targets: ActivityTarget[]) => Promise<ActivityMissingTargets>,
  options: { raw?: boolean } = {},
): Promise<ActivityEvent[]> {
  if (events.length === 0) return [];
  const targets = new Map<string, ActivityTarget>();
  for (const event of events) for (const target of activityLinkTargets(event.entries)) targets.set(activityTargetKey(target), target);
  const missing = await lookup([...targets.values()]);
  return events.map(event => (event.entries.length
    ? { ...activityEventFromEntries(event.entries, { raw: options.raw, missing }), id: event.id }
    : event));
}

/** Merges entries (newest first) into events, or one event per entry when `raw`. */
export function buildActivityEvents(entries: readonly AuditLogEntry[], options: { raw?: boolean } = {}): ActivityEvent[] {
  if (options.raw) return entries.map(entry => activityEventFromEntries([entry], { raw: true }));
  return groupAuditEntries(entries).map(group => activityEventFromEntries(group));
}

/** Newest activity first. */
export function compareEventsNewestFirst(a: Pick<ActivityEvent, 'occurredAt'>, b: Pick<ActivityEvent, 'occurredAt'>): number {
  return (Date.parse(b.occurredAt) || 0) - (Date.parse(a.occurredAt) || 0);
}

/** Display label of the project an event belongs to. */
export function projectLabel(project: ActivityProject | null): string | null {
  if (!project) return null;
  return project.projectId ?? project.name ?? project.cloudTargetId;
}

/**
 * Keeps the current workspace environment in links for project-scoped events (such as
 * billing, access, or API changes) when rendered inside an environment's Activity tab, so clicking
 * "Open" preserves `?env={environmentId}` on the project area instead of losing the visitor's environment.
 * Environment-level links on `/projects/{id}` are rewritten to `/projects/{id}/environments/{envId}`.
 */
export function scopeHrefToEnvironment(
  href: string | null,
  cloudTargetId: string,
  environmentId: string,
): string | null {
  if (!href) return null;
  const base = `/projects/${encodeURIComponent(cloudTargetId)}`;
  if (href === base) return workspaceHref(cloudTargetId, environmentId);
  if (href.startsWith(`${base}?`)) {
    const rest = href.slice(base.length + 1);
    const hashIndex = rest.indexOf('#');
    const queryPart = hashIndex >= 0 ? rest.slice(0, hashIndex) : rest;
    const hashPart = hashIndex >= 0 ? rest.slice(hashIndex) : '';
    const params = new URLSearchParams(queryPart);
    if (resolveProjectLocation({ tab: params.get('tab'), view: params.get('view') })) {
      params.set('env', environmentId);
      return `${base}?${params.toString()}${hashPart}`;
    }
    return `${base}/environments/${encodeURIComponent(environmentId)}?${queryPart}${hashPart}`;
  }
  if (href.startsWith(`${base}#`)) {
    return `${base}/environments/${encodeURIComponent(environmentId)}${href.slice(base.length)}`;
  }
  return href;
}

export function withWorkspaceEnvironment<T extends ActivityEvent>(
  event: T,
  cloudTargetId: string,
  environmentId: string,
): T {
  const nextHref = scopeHrefToEnvironment(event.href, cloudTargetId, environmentId);
  const nextResourceHref = scopeHrefToEnvironment(event.resourceHref, cloudTargetId, environmentId);
  if (nextHref === event.href && nextResourceHref === event.resourceHref) return event;
  return { ...event, href: nextHref, resourceHref: nextResourceHref };
}

/**
 * A link in the detail sheet of one audit entry. `removed` links have no page any more: show
 * the label as plain text followed by `removedSuffix(removed)`; `href` is empty then.
 */
export interface AuditEntryLink {
  label: string;
  href: string;
  removed?: 'removed' | 'disconnected';
}

/**
 * Links shown in the detail sheet of one audit entry. Pass the event's missing targets
 * (`missingTargetsFromKeys(event.removedTargets)`) so links to pages that are gone come back
 * as `removed` instead of a link that 404s.
 */
export function auditEntryLinks(entry: AuditLogEntry, missing?: ActivityMissingTargets | null): AuditEntryLink[] {
  const links: AuditEntryLink[] = [];
  const envDeleted = isDeletedEnvironment(entry) || Boolean(entry.environmentId && missing?.has(`environment:${entry.environmentId}`));
  const projectGone = entry.cloudTargetId ? missing?.projectState(entry.cloudTargetId) ?? null : null;
  const scopeGone = missing ? scopeTargetMissing(entry, envDeleted, missing) : null;
  if (entry.cloudTargetId) {
    const label = `Project: ${entry.cloudTargetProjectId ?? entry.cloudTargetName ?? entry.cloudTargetId}`;
    links.push(projectGone ? { label, href: '', removed: projectGone } : { label, href: workspaceHref(entry.cloudTargetId) });
  }
  if (entry.environmentId && !envDeleted) {
    links.push({
      label: `Environment: ${entry.environmentName ?? entry.environmentId}`,
      href: scopeHref(entry.cloudTargetId, entry.environmentId)!,
    });
  }
  const deploymentId = text(entry.details.deploymentId);
  if (deploymentId && entry.environmentId && !envDeleted) {
    links.push(missing?.has(`deployment:${deploymentId}`)
      ? { label: 'Deployment', href: '', removed: 'removed' }
      : {
        label: 'Deployment',
        href: inspectHref(scopeHref(entry.cloudTargetId, entry.environmentId, { tab: 'deployments' })!, { kind: 'deployment', id: deploymentId }),
      });
  }
  const operationId = text(entry.details.operationId);
  if (operationId) {
    const activityTab = scopeHref(entry.cloudTargetId, entry.environmentId, { tab: 'activity', environmentDeleted: envDeleted });
    const operationHref = activityTab && inspectHref(activityTab, { kind: 'operation', id: operationId });
    if (operationHref && (entry.environmentId || entry.cloudTargetId)) {
      links.push(scopeGone || missing?.has(`operation:${operationId}`)
        ? { label: 'Operation', href: '', removed: scopeGone ?? 'removed' }
        : { label: 'Operation', href: operationHref });
    }
  }
  const detail = resourceDetailFromEntries([entry]);
  if (detail) {
    const labelName = subjectOf([entry]);
    const label = labelName ? `Resource: ${labelName}` : 'Open resource';
    const goneWithEnvironment = envDeleted && detail.origin === 'managed';
    links.push(goneWithEnvironment || missing?.has(activityTargetKey({ type: 'resource', ...detail }))
      ? { label: labelName ? `Resource: ${labelName}` : 'Resource', href: '', removed: 'removed' }
      : { label, href: resourceDetailHref(detail, { environmentId: envDeleted ? null : entry.environmentId }) });
  }
  return links;
}

/* ------------------------------------------------------------------ */
/* Filters                                                             */
/* ------------------------------------------------------------------ */

/** The audit-explorer filter that narrows entries to one category. */
export function categoryAuditFilter(category: ActivityCategory): Pick<AuditLogFilter, 'actions' | 'excludeActions'> {
  if (category === 'all') return {};
  if (category === 'infrastructure') {
    // Unknown actions count as infrastructure changes, so exclude every other category instead.
    const others = ACTIVITY_CATEGORIES.filter(item => item !== 'all' && item !== 'infrastructure');
    return { excludeActions: others.flatMap(item => actionsForCategory(item)) };
  }
  return { actions: actionsForCategory(category) };
}

/**
 * True when an entry passes the same filter the audit explorer applies (cursor and limit aside).
 * The explorer's project filter spans every connection of the same GCP project: pass that
 * project ID as `filterProjectId` so entries recorded before a reconnect match too.
 */
export function entryMatchesFilter(entry: AuditLogEntry, filter: AuditLogFilter, filterProjectId?: string | null): boolean {
  if (filter.cloudTargetId && entry.cloudTargetId !== filter.cloudTargetId &&
      !(filterProjectId && entry.cloudTargetProjectId === filterProjectId)) return false;
  if (filter.environmentId && entry.environmentId !== filter.environmentId) return false;
  if (filter.applicationId && entry.applicationId !== filter.applicationId) return false;
  if (filter.action && entry.action !== filter.action) return false;
  if (filter.outcome && entry.outcome !== filter.outcome) return false;
  if (filter.actions && !filter.actions.includes(entry.action)) return false;
  if (filter.excludeActions && filter.excludeActions.includes(entry.action)) return false;
  const time = Date.parse(entry.occurredAt);
  if (filter.from && time < Date.parse(filter.from)) return false;
  if (filter.to && time > Date.parse(filter.to)) return false;
  return true;
}

/* ------------------------------------------------------------------ */
/* URL contract                                                        */
/* ------------------------------------------------------------------ */

/**
 * Query of the /activity page. Fixed contract, other pages redirect to it:
 * `/activity?projectId=&environmentId=&category=&outcome=&action=&from=&to=&raw=1&operationId=`.
 * Legacy `cloudTargetId` is also accepted on input.
 */
export interface ActivityFilters {
  cloudTargetId: string;
  environmentId: string;
  category: ActivityCategory;
  outcome: string;
  action: string;
  from: string;
  to: string;
  raw: boolean;
  operationId: string;
}

export const EMPTY_ACTIVITY_FILTERS: ActivityFilters = {
  cloudTargetId: '', environmentId: '', category: 'all', outcome: '', action: '', from: '', to: '', raw: false, operationId: '',
};

type QuerySource = URLSearchParams | Record<string, string | string[] | undefined>;

function readQuery(source: QuerySource, key: string): string {
  const value = source instanceof URLSearchParams ? source.get(key) : source[key];
  const single = Array.isArray(value) ? value[0] : value;
  return typeof single === 'string' ? single.trim() : '';
}

export function parseActivityFilters(source: QuerySource): ActivityFilters {
  const category = readQuery(source, 'category');
  const raw = readQuery(source, 'raw');
  return {
    cloudTargetId: readQuery(source, 'projectId') || readQuery(source, 'cloudTargetId'),
    environmentId: readQuery(source, 'environmentId'),
    category: (ACTIVITY_CATEGORIES as readonly string[]).includes(category) ? category as ActivityCategory : 'all',
    outcome: readQuery(source, 'outcome'),
    action: readQuery(source, 'action'),
    from: readQuery(source, 'from'),
    to: readQuery(source, 'to'),
    raw: raw === '1' || raw === 'true',
    operationId: readQuery(source, 'operationId'),
  };
}

/** Converts a `datetime-local` or ISO value to ISO; empty when it does not parse. */
export function toIsoTimestamp(value: string): string {
  if (!value) return '';
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? '' : new Date(parsed).toISOString();
}

/** Query string for the /activity page, leaving out empty values. */
export function activityPageQuery(filters: Partial<ActivityFilters>): string {
  const params = new URLSearchParams();
  const set = (key: string, value: string | undefined) => { if (value) params.set(key, value); };
  set('projectId', filters.cloudTargetId);
  set('environmentId', filters.environmentId);
  if (filters.category && filters.category !== 'all') params.set('category', filters.category);
  set('outcome', filters.outcome);
  set('action', filters.action);
  set('from', filters.from);
  set('to', filters.to);
  if (filters.raw) params.set('raw', '1');
  set('operationId', filters.operationId);
  return params.toString();
}

/** The /activity page, optionally filtered. */
export function activityHref(filters: Partial<ActivityFilters> = {}): string {
  const query = activityPageQuery(filters);
  return query ? `/activity?${query}` : '/activity';
}

/** Query string for GET /api/activity. */
export function activityApiQuery(
  filters: Partial<Omit<ActivityFilters, 'operationId'>>,
  options: { cursor?: string | null; limit?: number } = {},
): string {
  const params = new URLSearchParams();
  if (options.limit) params.set('limit', String(options.limit));
  const set = (key: string, value: string | undefined) => { if (value) params.set(key, value); };
  set('cloudTargetId', filters.cloudTargetId);
  set('environmentId', filters.environmentId);
  if (filters.category && filters.category !== 'all') params.set('category', filters.category);
  set('outcome', filters.outcome);
  set('action', filters.action);
  set('from', toIsoTimestamp(filters.from ?? ''));
  set('to', toIsoTimestamp(filters.to ?? ''));
  if (filters.raw) params.set('raw', '1');
  if (options.cursor) params.set('cursor', options.cursor);
  return params.toString();
}
