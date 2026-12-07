/**
 * The GCP permission each workspace action needs, for `useProjectAccess().gate(...)` (round 17).
 * Only permissions Soldeck checks (`ALL_CHECKED_PERMISSIONS` in packages/core/src/gcp-permissions.ts)
 * appear here: an unchecked one would always read as missing. `null` means Soldeck can't tell in
 * advance (for example bucket settings, which Google decides per bucket), so nothing is disabled.
 */
import type { ManageableKind, ResourceKind } from './model';

export const CREATE_PERMISSION: Record<ManageableKind, string> = {
  service: 'run.services.create',
  job: 'run.jobs.create',
  database: 'cloudsql.instances.create',
  secret: 'secretmanager.secrets.create',
  bucket: 'storage.buckets.create',
};

export const UPDATE_PERMISSION: Record<ResourceKind, string | null> = {
  service: 'run.services.update',
  job: 'run.jobs.update',
  database: 'cloudsql.instances.update',
  secret: null,
  bucket: null,
  // Soldeck never changes a schedule made outside it.
  schedule: null,
};

export const DELETE_PERMISSION: Record<ResourceKind, string> = {
  service: 'run.services.delete',
  job: 'run.jobs.delete',
  database: 'cloudsql.instances.delete',
  secret: 'secretmanager.secrets.delete',
  bucket: 'storage.buckets.delete',
  // A Cloud Scheduler job made outside Soldeck: listed, and deleted through "Delete from Google Cloud".
  schedule: 'cloudscheduler.jobs.delete',
};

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
