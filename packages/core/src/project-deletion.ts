/**
 * Deleting a Google Cloud project from Soldeck, and restoring it (round 21).
 *
 * Soldeck asks Google to delete the project as the signed-in Google account (Resource Manager v3
 * `projects.delete`). Google marks the project `DELETE_REQUESTED`: everything in it stops working
 * at once, and Google keeps the project for about 30 days before it deletes it for good. During
 * that time `projects.undelete` restores it.
 *
 * Deleting is allowed only when nothing Soldeck manages is left in the project and no work is
 * running or queued there. That is a data-integrity rule (Soldeck's records would point at
 * nothing), so it is a hard refusal, not a warning that can be confirmed.
 *
 * This file holds what the browser, the API, the database layer and the worker adapter share. It
 * is pure: no fetching.
 */

import { PROJECT_DELETE_CHECKED_PERMISSION } from './gcp-permissions';

export const PROJECT_DELETE_PERMISSION = PROJECT_DELETE_CHECKED_PERMISSION;
export const PROJECT_UNDELETE_PERMISSION = 'resourcemanager.projects.undelete';
/** How long Google keeps a deleted project before it deletes it for good. */
export const PROJECT_RESTORE_DAYS = 30;

export const PROJECT_NOT_EMPTY_CODE = 'project_not_empty';
export const PROJECT_DELETION_REFUSED_CODE = 'project_deletion_refused';
export const PROJECT_RESTORE_REFUSED_CODE = 'project_restore_refused';

/** The last moment Google promises the project can still be restored. */
export function projectRestorableUntil(deletedAt: Date | string): Date {
  const time = typeof deletedAt === 'string' ? Date.parse(deletedAt) : deletedAt.getTime();
  return new Date(time + PROJECT_RESTORE_DAYS * 24 * 60 * 60_000);
}

/** What Google says about a project right now. */
export type GoogleProjectState =
  /** In use. */
  | 'ACTIVE'
  /** Deleted, and Google still keeps it: it can be restored. */
  | 'DELETE_REQUESTED'
  /** Google no longer shows it to this account: deleted for good, or the account lost its access. */
  | 'NOT_VISIBLE'
  /** Google could not be asked. */
  | 'UNKNOWN';

export interface GoogleProjectLifecycle {
  state: GoogleProjectState;
  /** When the deletion was asked for (Google's `deleteTime`), when Google says so. */
  deleteTime: string | null;
}

export type ProjectLifecycleRefusalKind = 'permission' | 'lien' | 'org_policy' | 'not_active' | 'not_restorable' | 'unavailable' | 'other';

/** Google refused to delete or restore the project (or could not be asked). `message` is Google's own reason in plain words. */
export class ProjectLifecycleRefused extends Error {
  readonly code = 'project_lifecycle_refused';
  constructor(message: string, readonly kind: ProjectLifecycleRefusalKind, readonly status = 400) {
    super(message);
    this.name = 'ProjectLifecycleRefused';
  }
}

export function isProjectLifecycleRefused(error: unknown): error is ProjectLifecycleRefused {
  return error instanceof ProjectLifecycleRefused ||
    (error instanceof Error && error.name === 'ProjectLifecycleRefused' &&
      (error as { code?: unknown }).code === 'project_lifecycle_refused');
}

/**
 * The Google calls behind "Delete project" and "Restore project", as the signed-in account. The
 * real adapter is apps/worker/src/gcp-project-lifecycle.ts. `readProject` and `canRestore` never throw.
 */
export interface ProjectLifecyclePort {
  readProject(projectId: string, signal?: AbortSignal): Promise<GoogleProjectLifecycle>;
  /** Asks Google to delete the project. Throws `ProjectLifecycleRefused` with Google's reason. */
  deleteProject(projectId: string, signal?: AbortSignal): Promise<void>;
  /** Asks Google to restore the project. Throws `ProjectLifecycleRefused` with Google's reason. */
  restoreProject(projectId: string, signal?: AbortSignal): Promise<void>;
  /** Whether the account holds `resourcemanager.projects.undelete` on the deleted project. Null: Google could not say. */
  canRestore(projectId: string, signal?: AbortSignal): Promise<boolean | null>;
}

/** In-memory adapter for SOLDECK_USE_FAKE_CLOUD and tests of the callers. It never calls Google. */
export class FakeProjectLifecycleAdapter implements ProjectLifecyclePort {
  readonly states = new Map<string, GoogleProjectLifecycle>();
  readonly deleted: string[] = [];
  readonly restored: string[] = [];
  /** Thrown by the matching call, once set. */
  refuseDelete: Error | null = null;
  refuseRestore: Error | null = null;
  restoreAllowed: boolean | null = true;
  now: () => Date = () => new Date();

  async readProject(projectId: string): Promise<GoogleProjectLifecycle> {
    return structuredClone(this.states.get(projectId) ?? { state: 'ACTIVE', deleteTime: null });
  }

  async deleteProject(projectId: string): Promise<void> {
    if (this.refuseDelete) throw this.refuseDelete;
    this.deleted.push(projectId);
    this.states.set(projectId, { state: 'DELETE_REQUESTED', deleteTime: this.now().toISOString() });
  }

  async restoreProject(projectId: string): Promise<void> {
    if (this.refuseRestore) throw this.refuseRestore;
    this.restored.push(projectId);
    this.states.set(projectId, { state: 'ACTIVE', deleteTime: null });
  }

  async canRestore(): Promise<boolean | null> {
    return this.restoreAllowed;
  }
}

/** One thing that must be gone before the project can be deleted. */
export interface ProjectDeletionBlocker {
  kind: 'resources' | 'work';
  /** A plain sentence: what is left and what to do about it. */
  message: string;
  /** Where to deal with it, as a path in Soldeck. */
  href: string;
  /** The link's words. */
  linkLabel: string;
}

/** The project still has something Soldeck manages, or work that is running or queued. */
export class ProjectNotEmptyError extends Error {
  readonly code = PROJECT_NOT_EMPTY_CODE;
  constructor(readonly blockers: ProjectDeletionBlocker[]) {
    super('This project still has things Soldeck manages. Remove them first, then delete the project.');
    this.name = 'ProjectNotEmptyError';
  }
}

export function isProjectNotEmptyError(error: unknown): error is ProjectNotEmptyError {
  return error instanceof ProjectNotEmptyError ||
    (error instanceof Error && error.name === 'ProjectNotEmptyError' && (error as { code?: unknown }).code === PROJECT_NOT_EMPTY_CODE);
}

export class InvalidProjectDeletion extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidProjectDeletion';
  }
}

/** The body of `POST /api/cloud-targets/{id}/deletion`: the project ID, typed by the user. */
export function parseProjectDeletionRequest(value: unknown): { confirmProjectId: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidProjectDeletion('Send the project ID to confirm as a JSON object.');
  }
  if (Object.keys(value).some(key => key !== 'confirmProjectId')) {
    throw new InvalidProjectDeletion('Send only confirmProjectId.');
  }
  const { confirmProjectId } = value as { confirmProjectId?: unknown };
  if (typeof confirmProjectId !== 'string' || !confirmProjectId) {
    throw new InvalidProjectDeletion('Type the project ID to confirm.');
  }
  return { confirmProjectId };
}

/** How many things Soldeck did not create it found in the project, by kind, at the last sync. */
export interface UnmanagedResourceCount {
  /** `service`, `job`, `database`, `secret`, `bucket`, `schedule`. */
  resourceType: string;
  count: number;
}

/** What "Delete project" shows before the user confirms. */
export interface ProjectDeletionPreview {
  cloudTargetId: string;
  projectId: string;
  displayName: string;
  /** Empty when the project can be deleted. */
  blockers: ProjectDeletionBlocker[];
  /** What else goes with the project: things Soldeck found there and did not create. */
  unmanaged: UnmanagedResourceCount[];
  /** When Soldeck last looked (ISO), or null when it never finished a sync. */
  lastSyncedAt: string | null;
  /** Soldeck's records bucket in the project, when there is one. It is deleted with the project. */
  recordsBucket: string | null;
  restoreDays: number;
}

/**
 * - `restorable`: Google keeps the project; it can be restored until `restorableUntil`.
 * - `active_again`: somebody restored it outside Soldeck: it only has to be added back.
 * - `permanently_deleted`: the 30 days are over, or Google no longer shows the project.
 */
export type DeletedProjectStatus = 'restorable' | 'active_again' | 'permanently_deleted';

/** A project that was deleted in Google Cloud, as Soldeck lists it. */
export interface DeletedProject {
  id: string;
  projectId: string;
  displayName: string;
  status: DeletedProjectStatus;
  /** When the deletion was asked for (ISO). */
  deletedAt: string;
  /** `soldeck`: deleted from Soldeck. `outside`: Soldeck found it deleted. */
  deletedFrom: 'soldeck' | 'outside';
  /** Who deleted it from Soldeck; null when it was deleted outside. */
  deletedBy: string | null;
  /** The end of Google's 30 days (ISO). */
  restorableUntil: string;
  /** Why "Restore" is disabled ("Your Google account doesn't have …"), or null. */
  restoreDisabledReason: string | null;
  /** A plain sentence when Google could not be asked about the project just now. */
  note: string | null;
}

/** The status of a deleted project from what Soldeck recorded and what Google says now. */
export function deletedProjectStatus(input: {
  deletedAt: Date | string; purgedAt: Date | string | null; google: GoogleProjectState; now: Date;
}): DeletedProjectStatus {
  if (input.google === 'ACTIVE') return 'active_again';
  if (input.google === 'DELETE_REQUESTED') return 'restorable';
  if (input.purgedAt || input.google === 'NOT_VISIBLE') return 'permanently_deleted';
  return input.now.getTime() >= projectRestorableUntil(input.deletedAt).getTime() ? 'permanently_deleted' : 'restorable';
}
