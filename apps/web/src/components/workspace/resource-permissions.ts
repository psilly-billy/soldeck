/**
 * The GCP permission each workspace action needs, for `useProjectAccess().gate(...)`.
 * Only permissions Soldeck checks (`ALL_CHECKED_PERMISSIONS` in packages/core/src/gcp-permissions.ts)
 * appear here: an unchecked one would always read as missing. `null` means Soldeck can't tell in
 * advance (for example bucket settings, which Google decides per bucket), so nothing is disabled.
 */
import {
  ALERT_DELETE_PERMISSION, NETWORK_CLEANUP_PERMISSION, PUBSUB_TOPIC_PERMISSION, TOPIC_DELETE_PERMISSION,
} from '../../../../../packages/core/src/gcp-permissions';
import { ALERT_PERMISSION } from '../../../../../packages/core/src/alerts';
import type { ManageableKind, ResourceKind } from './model';

export { ALERT_PERMISSION, NETWORK_CLEANUP_PERMISSION, PUBSUB_TOPIC_PERMISSION };

export const CREATE_PERMISSION: Record<ManageableKind, string> = {
  service: 'run.services.create',
  job: 'run.jobs.create',
  database: 'cloudsql.instances.create',
  secret: 'secretmanager.secrets.create',
  bucket: 'storage.buckets.create',
  topic: PUBSUB_TOPIC_PERMISSION,
  alert: ALERT_PERMISSION,
};

export const UPDATE_PERMISSION: Record<ResourceKind, string | null> = {
  service: 'run.services.update',
  job: 'run.jobs.update',
  database: 'cloudsql.instances.update',
  secret: null,
  bucket: null,
  topic: PUBSUB_TOPIC_PERMISSION,
  alert: ALERT_PERMISSION,
  // Soldeck never changes a schedule made outside it.
  schedule: null,
};

export const DELETE_PERMISSION: Record<ResourceKind, string> = {
  service: 'run.services.delete',
  job: 'run.jobs.delete',
  database: 'cloudsql.instances.delete',
  secret: 'secretmanager.secrets.delete',
  bucket: 'storage.buckets.delete',
  topic: TOPIC_DELETE_PERMISSION,
  alert: ALERT_DELETE_PERMISSION,
  // A Cloud Scheduler job made outside Soldeck: listed, and deleted through "Delete from Google Cloud".
  schedule: 'cloudscheduler.jobs.delete',
};

/** What these helpers need to know about a Managed Resource of the environment. */
type ManagedLike = { id: string; resourceType: string; adoption?: unknown };

const createdDatabase = (resource: ManagedLike) => resource.resourceType === 'database' && !resource.adoption;

/**
 * What removing one resource needs. A database Soldeck created has a private address through a
 * private service connection on the environment's network. When the last such database of the
 * environment goes, Soldeck removes that connection as the signed-in account, which needs
 * `compute.networks.removePeering` as well. `managed` is every Managed Resource of the environment.
 */
export function deletePermissions(
  resource: { id: string; kind: ResourceKind; origin: string; adopted?: boolean },
  managed: readonly ManagedLike[],
): string | readonly string[] {
  const base = DELETE_PERMISSION[resource.kind];
  const lastCreatedDatabase = resource.kind === 'database' && resource.origin === 'managed' && !resource.adopted
    && !managed.some(other => createdDatabase(other) && other.id !== resource.id);
  return lastCreatedDatabase ? [base, NETWORK_CLEANUP_PERMISSION] : base;
}

/**
 * What tearing down an environment needs that Soldeck can tell in advance: the network cleanup when
 * the environment has a database Soldeck created. Everything else Google checks when the teardown runs.
 */
export function teardownPermissions(managed: readonly ManagedLike[]): readonly string[] {
  return managed.some(createdDatabase) ? [NETWORK_CLEANUP_PERMISSION] : [];
}

/** Back up a database now. */
export const DATABASE_BACKUP_PERMISSION = 'cloudsql.backupRuns.create';
/** Add a new version of a secret (set value, rotate). */
export const SECRET_VERSION_PERMISSION = 'secretmanager.versions.add';
/** Run a job now. */
export const JOB_RUN_PERMISSION = 'run.jobs.run';

/** `gate` applied to a permission that may be null (not checked in advance). */
export function gateOptional(gate: (permission: string) => string | null, permission: string | null): string | null {
  return permission ? gate(permission) : null;
}
