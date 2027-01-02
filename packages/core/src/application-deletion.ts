/**
 * Deleting an Application.
 *
 * "We remove the Soldeck records and anything that shows also in Google Cloud related to that
 * application." Deleting an Application tears down every Google Cloud resource of its Environments
 * (the existing Environment teardown does the work), deletes the resources that were added from
 * Google Cloud one by one as the signed-in account, then removes Soldeck's records.
 *
 * - `GET  /api/applications/{id}/deletion` returns exactly what will be deleted (the preview).
 * - `POST /api/applications/{id}/deletion` starts it. It is refused unless it carries the typed
 *   Application name, every warning in `confirmOverrides`, the final-backup choice when databases
 *   are involved, the bucket-objects acknowledgement when a bucket may hold objects, and the digest
 *   of the preview the user looked at.
 * - The run is tracked (`application_deletions`), advanced by the worker, and can be retried or
 *   cancelled after a partial failure.
 */
import type { ProtectionTier } from './applications';
import type { DatabaseDeletionBackup } from './database-deletion';
import type { OverridableWarning } from './overrides';
import { ALERT_DELETE_PERMISSION, TOPIC_DELETE_PERMISSION } from './gcp-permissions';

export type ApplicationDeletionStatus = 'running' | 'incomplete' | 'cancelled' | 'completed';

/** What one line of the list is. A schedule belongs to its job and is deleted with it. */
export type ApplicationDeletionItemKind = 'service' | 'job' | 'schedule' | 'database' | 'bucket' | 'secret' | 'topic' | 'alert';

export const APPLICATION_DELETION_KIND_LABELS: Record<ApplicationDeletionItemKind, { one: string; many: string }> = {
  service: { one: 'service', many: 'services' },
  job: { one: 'job', many: 'jobs' },
  schedule: { one: 'schedule', many: 'schedules' },
  database: { one: 'database', many: 'databases' },
  bucket: { one: 'bucket', many: 'buckets' },
  secret: { one: 'secret', many: 'secrets' },
  topic: { one: 'topic', many: 'topics' },
  alert: { one: 'alert', many: 'alerts' },
};

export const APPLICATION_DELETION_KIND_ORDER: readonly ApplicationDeletionItemKind[] =
  ['service', 'job', 'schedule', 'database', 'bucket', 'secret', 'topic', 'alert'];

/**
 * What goes from Google Cloud with the listed resources Soldeck created in one environment, apart
 * from its records. `domains` and `firewall`: whether one of its services answers on domains, or has
 * firewall rules for them.
 */
export function deletedWithResources(kinds: readonly ApplicationDeletionItemKind[], has: { domains: boolean; firewall: boolean; privateCalls?: boolean }): string[] {
  return [
    ...(kinds.includes('service') || kinds.includes('job') ? [
      'The service accounts Soldeck created for these services and jobs',
      'The container images built for them',
      'The uploaded source archives of their builds',
    ] : []),
    // A database gets a private address on a network Soldeck creates for the environment.
    ...(kinds.includes('database') ? ['The private network Soldeck created for its databases'] : []),
    // The services' domains are served by one load balancer per environment (main.tf); it goes with them.
    ...(has.domains ? ['The load balancer that serves their domains, with its address, certificates and caching'] : []),
    ...(has.firewall ? ['The firewall rules of their domains'] : []),
    // Callers reach an Internal service through a private network and a private DNS zone for run.app.
    ...(has.privateCalls ? ['The private network and private DNS zone that carry calls to their Internal services'] : []),
    ...(kinds.includes('topic') ? ['The subscriptions of their topics'] : []),
    ...(kinds.includes('alert') ? ['The uptime checks and email notification channels of their alerts'] : []),
  ];
}

/**
 * - `waiting`: not started yet;
 * - `deleting`: Soldeck is deleting it in Google Cloud now;
 * - `deleted`: gone from Google Cloud;
 * - `failed`: still in Google Cloud, with the reason.
 */
export type ApplicationDeletionItemState = 'waiting' | 'deleting' | 'deleted' | 'failed';

export interface ApplicationDeletionItem {
  /** The Managed Resource id (a schedule carries its job's id with a `:schedule` suffix). */
  id: string;
  kind: ApplicationDeletionItemKind;
  name: string;
  /** Added from Google Cloud (adopted), not created by Soldeck. */
  adopted: boolean;
  state: ApplicationDeletionItemState;
  reason: string | null;
}

export type ApplicationDeletionEnvironmentState = 'waiting' | 'deleting' | 'deleted' | 'failed';

export interface ApplicationDeletionEnvironment {
  id: string;
  name: string;
  protectionTier: ProtectionTier;
  cloudTargetId: string;
  /** The GCP project id and the name Soldeck shows for it. */
  projectId: string;
  projectName: string;
  /** False when nothing of this Environment exists in Google Cloud: only its record is removed. */
  hasCloudResources: boolean;
  state: ApplicationDeletionEnvironmentState;
  reason: string | null;
  /** True once Soldeck's records of this Environment are removed. */
  recordsRemoved: boolean;
  items: ApplicationDeletionItem[];
}

/** A final backup that outlives its database. Listed under "Backups of deleted databases" in the project. */
export interface ApplicationDeletionRetainedBackup {
  instanceName: string;
  cloudTargetId: string;
  projectId: string;
  retentionDays: number;
}

export interface ApplicationDeletionRun {
  id: string;
  applicationId: string;
  applicationName: string;
  status: ApplicationDeletionStatus;
  requestedBy: string;
  attempt: number;
  databaseBackup: DatabaseDeletionBackup | null;
  confirmedOverrides: string[];
  /** Why the run stopped, when `status` is `incomplete`. */
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  environments: ApplicationDeletionEnvironment[];
  retainedBackups: ApplicationDeletionRetainedBackup[];
  summary: { deleted: number; failed: number; remaining: number };
}

export type BucketContents = 'empty' | 'has_objects' | 'unknown';

export interface ApplicationDeletionPreviewGroup {
  kind: ApplicationDeletionItemKind;
  count: number;
  names: string[];
}

export interface ApplicationDeletionPreviewEnvironment {
  id: string;
  name: string;
  protectionTier: ProtectionTier;
  cloudTargetId: string;
  projectId: string;
  projectName: string;
  connected: boolean;
  hasCloudResources: boolean;
  /** Created by Soldeck: deleted from Google Cloud. */
  groups: ApplicationDeletionPreviewGroup[];
  /** Added from Google Cloud, not created by Soldeck: their own group. Deleted from Google Cloud too. */
  addedFromGoogleCloud: { names: string[]; note: string } | null;
  /** Things deleted with the resources that have no line of their own. */
  alsoDeleted: string[];
  /** The Google permissions the deletion needs in this Environment's project. */
  requiredPermissions: string[];
}

export interface ApplicationDeletionPreview {
  application: { id: string; name: string };
  /** Sent back with the delete request: a changed list means "review again". */
  digest: string;
  /** Nothing of this Application exists in Google Cloud: a simple confirmation deletes it. */
  empty: boolean;
  environments: ApplicationDeletionPreviewEnvironment[];
  totals: { environments: number; resources: number; byKind: Partial<Record<ApplicationDeletionItemKind, number>> };
  databases: { name: string; environmentName: string }[];
  buckets: { name: string; environmentName: string; contents: BucketContents; objectCount: number | null; moreObjects: boolean }[];
  kept: { what: string; why: string }[];
  /** Hard refusals: the delete cannot start until these are gone. */
  blockers: { environmentId: string | null; message: string }[];
  /** The "Are you sure?" warnings the delete request must confirm (`confirmOverrides`). */
  warnings: OverridableWarning[];
  requires: { applicationName: boolean; databaseBackup: boolean; bucketObjects: boolean };
  /** The deletion already running or waiting for Retry / Cancel, if any. */
  deletion: ApplicationDeletionRun | null;
}

/** The delete request, after `confirmOverrides` was split off. */
export interface ApplicationDeletionRequest {
  applicationName: string | null;
  previewDigest: string | null;
  databaseBackup: unknown;
  deleteBucketObjects: boolean;
}

function plainObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function parseApplicationDeletionRequest(input: unknown): ApplicationDeletionRequest {
  const body = plainObject(input);
  return {
    applicationName: typeof body.applicationName === 'string' ? body.applicationName : null,
    previewDigest: typeof body.previewDigest === 'string' ? body.previewDigest : null,
    databaseBackup: body.databaseBackup,
    deleteBucketObjects: body.deleteBucketObjects === true,
  };
}

/** A request the server refuses with a plain sentence and a machine-readable `code`. */
export class ApplicationDeletionError extends Error {
  constructor(
    readonly code:
      | 'application_name_required'
      | 'backup_choice_required'
      | 'invalid_backup_choice'
      | 'bucket_objects_acknowledgement_required'
      | 'preview_changed'
      | 'deletion_blocked'
      | 'deletion_active'
      | 'deletion_not_found'
      | 'deletion_not_retryable',
    readonly status: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = 'ApplicationDeletionError';
  }
}

export function countNoun(count: number, kind: ApplicationDeletionItemKind): string {
  const label = APPLICATION_DELETION_KIND_LABELS[kind];
  return `${count} ${count === 1 ? label.one : label.many}`;
}

/** "2 services, 1 database and 1 bucket". */
export function describeDeletionCounts(byKind: Partial<Record<ApplicationDeletionItemKind, number>>): string {
  const parts = APPLICATION_DELETION_KIND_ORDER
    .filter(kind => (byKind[kind] ?? 0) > 0)
    .map(kind => countNoun(byKind[kind]!, kind));
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/** The Google permission that deletes one kind of resource. */
export const APPLICATION_DELETION_PERMISSIONS: Record<ApplicationDeletionItemKind, string> = {
  service: 'run.services.delete',
  job: 'run.jobs.delete',
  schedule: 'cloudscheduler.jobs.delete',
  database: 'cloudsql.instances.delete',
  bucket: 'storage.buckets.delete',
  secret: 'secretmanager.secrets.delete',
  topic: TOPIC_DELETE_PERMISSION,
  alert: ALERT_DELETE_PERMISSION,
};

/** Shared project things an Application deletion never touches, with the reason shown in the dialog. */
export const APPLICATION_DELETION_KEPT: readonly { what: string; why: string }[] = [
  { what: 'The connected project', why: 'It stays connected to Soldeck. Other applications can use it.' },
  { what: "The project's Soldeck records bucket", why: 'It is shared by everything Soldeck manages in the project. Only this application\'s entries are removed from it.' },
  { what: 'The container image repository', why: 'It is shared by the project. Only the images built for this application are removed.' },
  { what: 'Enabled Google Cloud APIs', why: 'Other things in the project may use them.' },
  { what: 'The GitHub connection', why: 'It belongs to the project, not to this application.' },
  { what: 'Resources of other applications', why: 'They are not part of this application.' },
];

export function summarizeDeletionRun(environments: readonly ApplicationDeletionEnvironment[]): ApplicationDeletionRun['summary'] {
  const items = environments.flatMap(environment => environment.items);
  return {
    deleted: items.filter(item => item.state === 'deleted').length,
    failed: items.filter(item => item.state === 'failed').length,
    remaining: items.filter(item => item.state !== 'deleted').length,
  };
}
