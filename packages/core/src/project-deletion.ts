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

const DAY_IN_WORDS = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/** "7 January 2027": the same on the server and in every browser; empty for a time that cannot be read. */
export function dayInWords(value: Date | string): string {
  const time = typeof value === 'string' ? Date.parse(value) : value.getTime();
  return Number.isNaN(time) ? '' : DAY_IN_WORDS.format(new Date(time));
}

const TIME_IN_WORDS = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC' });

/**
 * "7 January 2027 at 10:00 UTC": a deadline as the moment it is, with its time zone, the same on
 * the server and in every browser. A date alone would be read as the reader's own day, which can
 * be a day off; empty for a time that cannot be read.
 */
export function momentInWords(value: Date | string): string {
  const time = typeof value === 'string' ? Date.parse(value) : value.getTime();
  return Number.isNaN(time) ? '' : `${DAY_IN_WORDS.format(new Date(time))} at ${TIME_IN_WORDS.format(new Date(time))} UTC`;
}

/** The sentences for a deleted project Google does not show to the signed-in account (`not_visible`). */
export const notVisibleProject = {
  note: (restorableUntil: Date | string) => 'Google Cloud does not show this project to your Google account. Google gives the same '
    + 'answer when the project was deleted for good and when your account no longer has a role in it, so Soldeck cannot tell '
    + `which. Soldeck counts it as deleted for good from ${momentInWords(restorableUntil)}.`,
  restoreDisabledReason: (restorableUntil: Date | string) => 'Google Cloud does not show this project to your Google account, so '
    + `your account cannot restore it. An account with a role in the project can restore it until ${momentInWords(restorableUntil)}.`,
  removeRefused: (restorableUntil: Date | string) => 'Google Cloud does not show this project to your Google account, but it may '
    + `still be restorable by an account that has a role in it. It stays on the list until ${momentInWords(restorableUntil)}.`,
};

/** The sentences for a deleted project past its 30 days that Google could not be asked about (`unknown`). */
export const unansweredProject = {
  note: 'Soldeck could not ask Google Cloud about this project just now, so it cannot tell whether Google has deleted it for good. '
    + 'Reload the page to ask again.',
  removeRefused: 'Soldeck could not ask Google Cloud about this project just now, so it cannot tell whether Google has deleted it '
    + 'for good. It stays on the list. Try again in a moment.',
};

/**
 * When the deletion that counts was asked for: Google's own `deleteTime` when Google reports the
 * project as deleted (the latest deletion, also after a restore and a second deletion outside
 * Soldeck), otherwise the time Soldeck stored. Pure: a read uses it and stores nothing.
 */
export function effectiveDeletedAt(storedDeletedAt: Date | string, google: Pick<GoogleProjectLifecycle, 'state' | 'deleteTime'>): Date {
  const stored = typeof storedDeletedAt === 'string' ? new Date(storedDeletedAt) : storedDeletedAt;
  if (google.state !== 'DELETE_REQUESTED' || !google.deleteTime) return stored;
  const reported = Date.parse(google.deleteTime);
  return Number.isNaN(reported) ? stored : new Date(reported);
}

/**
 * Whether Google's deletion time names a later deletion than the one Soldeck stored: the project
 * was restored and deleted again outside Soldeck. Soldeck stores Google's own time when it deletes
 * a project (or its clock when Google does not say), so a few minutes apart is the same deletion.
 */
export function isLaterDeletion(storedDeletedAt: Date | string, effective: Date): boolean {
  const stored = typeof storedDeletedAt === 'string' ? Date.parse(storedDeletedAt) : storedDeletedAt.getTime();
  return effective.getTime() - stored > 10 * 60_000;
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

/** How many resources of one kind were found in the project. */
export interface UnmanagedResourceCount {
  /** `service`, `job`, `database`, `secret`, `bucket`, `schedule`. */
  resourceType: string;
  count: number;
}

/**
 * What the "Delete project" row shows: what still blocks the deletion. What goes with the project
 * is read live when the dialog opens (`ProjectContents`).
 */
export interface ProjectDeletionPreview {
  cloudTargetId: string;
  projectId: string;
  displayName: string;
  /** Empty when the project can be deleted. */
  blockers: ProjectDeletionBlocker[];
  restoreDays: number;
}

/*
 * What is in the project, read live from Google Cloud as the signed-in account when the user opens
 * the "Delete project" dialog. Everything listed goes with the project, whoever made it: this
 * install, another Soldeck install, or somebody outside Soldeck.
 */

/** A bucket in the project that holds Soldeck's records (this install's, an older location, or another install's). */
export interface RecordsBucketInProject {
  name: string;
  /** True when this install keeps this project's records in it now. */
  current: boolean;
}

/** One of Soldeck's own system resources in the project that is not a records bucket (GitHub source bucket, webhook receiver, labelled). */
export interface SoldeckSystemResourceInProject {
  resourceType: string;
  name: string;
}

export interface ProjectContents {
  cloudTargetId: string;
  projectId: string;
  /** `google`: read just now from Google Cloud. `last_sync`: Google could not be read, so this is the latest sync. */
  source: 'google' | 'last_sync';
  /** When it was read (ISO): now, or the end of the latest sync; null when the project was never synced. */
  readAt: string | null;
  /** A plain sentence when Google could not be read just now, else null. */
  readProblem: string | null;
  /** Google could not be read because the account is signed out: the dialog asks the user to sign in again. */
  signInRequired: boolean;
  /**
   * Kinds Google did not show completely (`bucket`, `database`, ...): there may be more of them. For
   * these kinds the list also holds what the latest sync and Soldeck's records knew.
   */
  incomplete: string[];
  /** When `incomplete` is not empty: the end of the latest sync whose findings were added (ISO), or null. */
  lastSyncAt: string | null;
  /** Buckets Soldeck could not look into for its records. */
  uncheckedBuckets: number;
  /** Resources this install made, by kind (they also block the deletion while Soldeck manages them). */
  thisInstall: UnmanagedResourceCount[];
  /** Resources another Soldeck install made, by kind. */
  otherInstalls: UnmanagedResourceCount[];
  /** Every bucket in the project that holds Soldeck's records. */
  recordsBuckets: RecordsBucketInProject[];
  /** Soldeck's own other system resources in the project. */
  soldeckSystem: SoldeckSystemResourceInProject[];
  /** Resources made outside Soldeck, by kind. */
  notSoldeck: UnmanagedResourceCount[];
}

/** One resource found in the project, already classified by the caller. */
export interface ClassifiedProjectResource {
  resourceType: string;
  nativeName: string;
  /** Which Soldeck install made it, from its labels (or Soldeck's records); `none` when no Soldeck install did. */
  owner: 'this_install' | 'other_install' | 'none';
  /** The system role from `classifySystemResource`, or null. */
  systemRole: string | null;
}

/** System roles of buckets that hold Soldeck's records. */
const RECORDS_ROLES = new Set(['state_bucket', 'holds_state', 'former_state_bucket']);

function countByKind(items: readonly { resourceType: string }[]): UnmanagedResourceCount[] {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item.resourceType, (counts.get(item.resourceType) ?? 0) + 1);
  return [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([resourceType, count]) => ({ resourceType, count }));
}

/**
 * Sorts what was found into the groups the dialog shows. A bucket holding Soldeck's records is
 * always listed by name, whoever made it. `currentRecordsBucket`: this project's records bucket
 * as this install recorded it.
 */
export function summarizeProjectContents(resources: readonly ClassifiedProjectResource[], currentRecordsBucket: string | null):
Pick<ProjectContents, 'thisInstall' | 'otherInstalls' | 'recordsBuckets' | 'soldeckSystem' | 'notSoldeck'> {
  const records: RecordsBucketInProject[] = [];
  const system: SoldeckSystemResourceInProject[] = [];
  const thisInstall: ClassifiedProjectResource[] = [];
  const otherInstalls: ClassifiedProjectResource[] = [];
  const notSoldeck: ClassifiedProjectResource[] = [];
  for (const resource of resources) {
    const isRecords = resource.resourceType === 'bucket' &&
      ((resource.systemRole !== null && RECORDS_ROLES.has(resource.systemRole)) || resource.nativeName === currentRecordsBucket);
    if (isRecords) records.push({ name: resource.nativeName, current: resource.nativeName === currentRecordsBucket });
    else if (resource.owner === 'this_install') thisInstall.push(resource);
    else if (resource.owner === 'other_install') otherInstalls.push(resource);
    else if (resource.systemRole !== null) system.push({ resourceType: resource.resourceType, name: resource.nativeName });
    else notSoldeck.push(resource);
  }
  return {
    thisInstall: countByKind(thisInstall),
    otherInstalls: countByKind(otherInstalls),
    recordsBuckets: records.sort((a, b) => Number(b.current) - Number(a.current) || a.name.localeCompare(b.name)),
    soldeckSystem: system.sort((a, b) => a.resourceType.localeCompare(b.resourceType) || a.name.localeCompare(b.name)),
    notSoldeck: countByKind(notSoldeck),
  };
}

/**
 * - `restorable`: Google keeps the project; it can be restored until `restorableUntil`.
 * - `not_visible`: inside the 30 days, Google does not show the project to the signed-in account.
 *   Google answers a project deleted for good and one the account lost its role in alike (403 or
 *   404, on purpose), so Soldeck cannot tell which. Decided per account from Google's answer of the
 *   moment; nothing is stored, so another account that still sees the project is not affected.
 * - `active_again`: somebody restored it outside Soldeck: it only has to be added back.
 * - `permanently_deleted`: the 30 days are over and Google answered without reporting the project
 *   as kept. That is the only evidence Soldeck counts as certain: before then a project that is not
 *   shown may still be restorable by an account that has a role in it.
 * - `unknown`: the 30 days are over, but Google could not be asked just now. Neither restore nor
 *   remove is offered until Google answers.
 *
 * The 30 days count from Google's own `deleteTime` when Google reports the project as deleted, and
 * otherwise from the deletion Soldeck stored (`effectiveDeletedAt`).
 */
export type DeletedProjectStatus = 'restorable' | 'not_visible' | 'active_again' | 'permanently_deleted' | 'unknown';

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

/**
 * The status of a deleted project from when it was deleted and what Google says now to the
 * signed-in account. Pure: a read decides it again each time and stores nothing.
 */
export function deletedProjectStatus(input: {
  deletedAt: Date | string; google: GoogleProjectState; now: Date;
}): DeletedProjectStatus {
  if (input.google === 'ACTIVE') return 'active_again';
  if (input.google === 'DELETE_REQUESTED') return 'restorable';
  if (input.now.getTime() >= projectRestorableUntil(input.deletedAt).getTime()) {
    return input.google === 'UNKNOWN' ? 'unknown' : 'permanently_deleted';
  }
  return input.google === 'NOT_VISIBLE' ? 'not_visible' : 'restorable';
}
