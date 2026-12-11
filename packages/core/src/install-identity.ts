import { environmentStatePrefix } from './audit-teardown';
import { EnvironmentLockedError } from './managed-resources';
import type { OverridableWarning } from './overrides';

/*
 * The install id: one random id per Soldeck database, created at first start.
 *
 * It tells two Soldeck installs apart even when one runs from a copy (or restored backup) of the
 * other's database: such a copy has the same environment ids, but at startup it sees a different
 * Postgres fingerprint and takes a new install id. Its existing environments keep the original
 * install's id, so Soldeck knows they came from a copied database.
 *
 * Since round 17 that is an overridable warning (`copied_database`), not a lock: work on such an
 * environment asks "Are you sure?" first and proceeds once the user confirms (the confirmation is
 * recorded). "This install replaces the original" (take-over) stays the permanent fix. What stays
 * hard is the OpenTofu state lock in the state bucket: two installs never run OpenTofu against the
 * same state at the same moment.
 *
 * Every resource Soldeck creates carries `soldeck-install=<id>`, and each environment's state
 * prefix holds a marker object (`soldeck/<org>/<env>/install.json`) naming the install that
 * applies it.
 */

export const SOLDECK_INSTALL_LABEL_KEY = 'soldeck-install';
/** Error code of the guard trigger's refusal (a request path that did not check first); see `InstallConflictError`. */
export const INSTALL_CONFLICT_CODE = 'install_conflict';
/** Settings / Activity wording for the take-over action. */
export const INSTALL_TAKE_OVER_LABEL = 'This install replaces the original';
/** Activity wording for the "No, this is a copy" answer. */
export const INSTALL_COPY_ANSWER_LABEL = 'This is a copy';
/**
 * SQLSTATE the install-conflict guard trigger raises (custom class "SD"). Same value as
 * `INSTALL_CONFLICT_SQLSTATE` in migration 047 (a test keeps them equal); repeated here so the web
 * app can translate the trigger's error without importing the database package.
 */
export const INSTALL_CONFLICT_TRIGGER_SQLSTATE = 'SD409';
/**
 * How recently another install must have been seen running on one of the environments to take
 * over for the one-click take-over to be refused. Within this window the original install may still
 * be running, so the user must type its id instead.
 *
 * "Seen running" means something only a running install does, timed by Google (see
 * `seenRunningAt`): its OpenTofu lock object present, its install marker's heartbeat
 * (`lastSeenAt`, rewritten every few hours by a running install), the Cloud Storage update time of
 * its marker, records copy or state, or a resource labelled with its id that Google created within
 * the window. A label alone is not: labels stay on resources after an install stops, so they say
 * only that resources labelled for that install exist.
 */
export const LIVE_INSTALL_WINDOW_HOURS = 24;

export type InstallConflictKind =
  /** The environment was created under another install id: this database is a copy of another install's. */
  | 'copied_database'
  /** The environment's state marker names another install. */
  | 'state_marker'
  /** Discovery found a resource labelled with this environment's id and another install's id. */
  | 'resource_label'
  /**
   * The environment's records copy in its bucket is newer than this database (a restore, or another
   * database wrote it). Not a warning that can be confirmed: nothing changes until the user decides.
   */
  | 'records_copy_newer'
  /**
   * Another database runs under this same install id (the marker or the copy names another instance
   * id). Not a warning that can be confirmed: nothing changes until the user says the other one stopped.
   */
  | 'another_running_copy';

/** The kinds that hold every change until the user decides (no "Are you sure?" lets work through). */
export const RECORDS_COPY_HOLD_KINDS: readonly InstallConflictKind[] = ['records_copy_newer', 'another_running_copy'];

export function isRecordsCopyHold(kind: InstallConflictKind): boolean {
  return RECORDS_COPY_HOLD_KINDS.includes(kind);
}

export interface InstallConflict {
  kind: InstallConflictKind;
  /** The other install's id (full). */
  otherInstallId: string;
  /** Its first 8 characters, as shown on screen. */
  otherInstallShortId: string;
  /** The one refusal sentence. */
  reason: string;
  /**
   * When Google's own times last showed that install running (ISO), when the evidence has such a
   * time; see `LIVE_INSTALL_WINDOW_HOURS`. Absent or null: the evidence says nothing about whether it runs.
   */
  seenRunningAt?: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isInstallId(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

/** First 8 characters, enough to recognise an install on screen. */
export function shortInstallId(installId: string): string {
  return installId.slice(0, 8);
}

/**
 * Where an environment of another install came from, in one sentence. True for both ways it gets
 * here: a copy (or restore) of that install's database, and a rebuild from that install's records copy.
 */
export function otherInstallOriginText(otherInstallId: string): string {
  return `This environment was made by another Soldeck install (install ${shortInstallId(otherInstallId)}): ` +
    'it came from a copy of its database or was rebuilt from its records.';
}

/** The sentence of a records-copy hold: what Soldeck found, and that changes wait for the user's decision. */
export function recordsCopyHoldText(kind: 'records_copy_newer' | 'another_running_copy', otherId: string): string {
  if (kind === 'records_copy_newer') {
    return 'The records copy of this environment in its bucket is newer than this database: this database was probably restored ' +
      'from an older backup. Soldeck changes nothing in this environment until you decide what to do (see the notice at the top of the page), ' +
      'so nothing made since that backup is deleted by mistake.';
  }
  return `Another running copy of this install (database ${shortInstallId(otherId)}) works on this environment. ` +
    'Two databases with one install id would undo each other\'s work, so Soldeck changes nothing here until you stop one of them ' +
    'and say so (see the notice at the top of the page).';
}

/** The refusal sentence of `InstallConflictError` (the guard trigger and the worker's marker check). */
export function installConflictRefusal(otherInstallId: string, kind: InstallConflictKind = 'copied_database'): string {
  if (kind === 'records_copy_newer' || kind === 'another_running_copy') return recordsCopyHoldText(kind, otherInstallId);
  return `${otherInstallOriginText(otherInstallId)} ` +
    'Soldeck will not change or delete its resources from here, because the original install may still be running them.';
}

export function installConflict(kind: InstallConflictKind, otherInstallId: string, seenRunningAt?: string | null): InstallConflict {
  return {
    kind, otherInstallId, otherInstallShortId: shortInstallId(otherInstallId), reason: installConflictRefusal(otherInstallId, kind),
    ...(seenRunningAt !== undefined ? { seenRunningAt } : {}),
  };
}

/**
 * The "Are you sure?" warning for starting work on an environment in conflict (round 17). Accepting
 * it lets that one request proceed; taking over makes it permanent.
 */
export function installConflictWarning(conflict: Pick<InstallConflict, 'kind' | 'otherInstallId'>): OverridableWarning {
  const other = `install ${shortInstallId(conflict.otherInstallId)}`;
  const message = conflict.kind === 'copied_database'
    ? `${otherInstallOriginText(conflict.otherInstallId)} If that install still runs, both may change the same resources.`
    : conflict.kind === 'resource_label'
      ? `Resources of this environment are labelled with another Soldeck install's id (${other}). If that install still runs, both may change the same resources.`
      : `The state marker of this environment names another Soldeck install (${other}). If that install still runs, both may change the same resources.`;
  return {
    code: 'copied_database',
    message: `${message} To stop this question, choose "${INSTALL_TAKE_OVER_LABEL}" in Settings.`,
  };
}

/**
 * Refusal for an environment in conflict when no confirmation could be asked for: the guard trigger
 * (a request path that did not check first) and the worker's marker check of a run the user did not
 * confirm. Extends `EnvironmentLockedError`, so every API route
 * that already answers "environment locked" with HTTP 409 answers this one the same way.
 */
export class InstallConflictError extends EnvironmentLockedError {
  readonly code = INSTALL_CONFLICT_CODE;
  readonly status = 409;
  constructor(readonly conflict: InstallConflict) {
    super(conflict.reason);
    this.name = 'InstallConflictError';
  }
}

export function isInstallConflictError(error: unknown): error is InstallConflictError {
  return error instanceof InstallConflictError ||
    (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === INSTALL_CONFLICT_CODE);
}

/**
 * The guard trigger's Postgres error (SQLSTATE SD409, detail `<kind>:<other install id>`) as the
 * same `InstallConflictError` the explicit checks throw; null for any other error.
 */
export function installConflictFromDatabaseError(error: unknown): InstallConflictError | null {
  const pg = error as { code?: unknown; detail?: unknown } | null;
  if (!pg || typeof pg !== 'object' || pg.code !== INSTALL_CONFLICT_TRIGGER_SQLSTATE || typeof pg.detail !== 'string') return null;
  const [kind, otherInstallId] = pg.detail.split(':');
  const known: InstallConflictKind[] = ['copied_database', 'state_marker', 'resource_label', 'records_copy_newer', 'another_running_copy'];
  return new InstallConflictError(installConflict(known.includes(kind as InstallConflictKind)
    ? kind as InstallConflictKind : 'copied_database', otherInstallId ?? ''));
}

/* ------------------------------------------------------------------------------------------------
 * Ownership classification
 * --------------------------------------------------------------------------------------------- */

export type ResourceOwner = 'this_install' | 'other_install' | 'unknown';

export type ResourceOwnershipReason =
  /** `soldeck-install` names this install (or an earlier id of it). */
  | 'install_label_matches'
  /** `soldeck-install` names this install, but no environment of this install has that `soldeck-env`. */
  | 'install_label_matches_unrecorded_environment'
  /** `soldeck-install` names another install. */
  | 'install_label_other'
  /** `soldeck-install` names another install, and `soldeck-env` is one of this install's environments: a copied database. */
  | 'install_label_other_known_environment'
  /** No install label (made before install ids existed); `soldeck-env` is one of this install's environments. */
  | 'known_environment'
  /** No install label; `managed-by=soldeck` for an environment this install has never had (or no `soldeck-env`). */
  | 'unknown_environment'
  /** Not labelled as managed by Soldeck. */
  | 'not_soldeck_managed';

export interface ResourceInstallOwnership {
  owner: ResourceOwner;
  reason: ResourceOwnershipReason;
  /** The `soldeck-env` label, lowercased, or null. */
  environmentId: string | null;
  /** The `soldeck-install` label, lowercased, or null. */
  installId: string | null;
  /** Whether `environmentId` is one of this install's environments. */
  environmentKnown: boolean;
  /**
   * Another install's label on one of this install's environments (the copied-database case). The
   * environment must be refused, not only this resource.
   */
  conflict: boolean;
}

export interface OwnershipContext {
  /** This install's current id. Null while unknown (never in practice after startup). */
  installId: string | null;
  /**
   * Earlier ids of this same install that still count as its own: the id it gave up in a take-over,
   * and any other previous install ids taken over in the same one-click take-over. Never the id of
   * an install this database was copied from until an admin takes it over.
   */
  ownPreviousInstallIds?: readonly string[];
  /** Environment ids this install has (or still has a record of), lowercased. */
  knownEnvironmentIds: ReadonlySet<string>;
}

function stringLabel(labels: Readonly<Record<string, unknown>> | null | undefined, key: string): string | null {
  const value = labels?.[key];
  return typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : null;
}

/** Ids that count as this install's own. */
export function ownInstallIds(context: Pick<OwnershipContext, 'installId' | 'ownPreviousInstallIds'>): Set<string> {
  return new Set([context.installId, ...context.ownPreviousInstallIds ?? []]
    .filter((id): id is string => typeof id === 'string' && id.length > 0).map(id => id.toLowerCase()));
}

/**
 * Which install a resource belongs to, from its GCP labels. The one rule every caller uses:
 * - `soldeck-install` present: it decides (ours, or another install's even when `soldeck-env` is
 *   one of ours, which is a copied database and must also raise a conflict on that environment).
 * - No install label (resources made before install ids existed): the round-13 rule. A known
 *   `soldeck-env` is ours; `managed-by=soldeck` with an unknown or missing `soldeck-env` is another
 *   install's; anything else is not Soldeck's (`unknown`).
 */
export function classifyResourceOwnership(
  labels: Readonly<Record<string, unknown>> | null | undefined,
  context: OwnershipContext,
): ResourceInstallOwnership {
  const environmentId = stringLabel(labels, 'soldeck-env');
  const installId = stringLabel(labels, SOLDECK_INSTALL_LABEL_KEY);
  const environmentKnown = environmentId !== null && context.knownEnvironmentIds.has(environmentId);
  const base = { environmentId, installId, environmentKnown };
  if (installId !== null) {
    if (ownInstallIds(context).has(installId)) {
      return { ...base, owner: 'this_install', conflict: false,
        reason: environmentKnown || environmentId === null ? 'install_label_matches' : 'install_label_matches_unrecorded_environment' };
    }
    return { ...base, owner: 'other_install', conflict: environmentKnown,
      reason: environmentKnown ? 'install_label_other_known_environment' : 'install_label_other' };
  }
  if (environmentKnown) return { ...base, owner: 'this_install', reason: 'known_environment', conflict: false };
  if (stringLabel(labels, 'managed-by') === 'soldeck') {
    return { ...base, owner: 'other_install', reason: 'unknown_environment', conflict: false };
  }
  return { ...base, owner: 'unknown', reason: 'not_soldeck_managed', conflict: false };
}

/* ------------------------------------------------------------------------------------------------
 * The per-environment state marker
 * --------------------------------------------------------------------------------------------- */

export interface InstallMarker {
  installId: string;
  environmentId: string;
  writtenAt: string;
  lastAppliedAt: string;
}

/**
 * The heartbeat of a marker: a running install rewrites its markers every few hours with
 * `lastSeenAt` (apps/worker/src/install-marker.ts). Null when the marker has none (older markers).
 */
export function installMarkerHeartbeat(bytes: Buffer | string): string | null {
  try {
    const value = JSON.parse(typeof bytes === 'string' ? bytes : bytes.toString('utf8')) as { lastSeenAt?: unknown } | null;
    return value && typeof value.lastSeenAt === 'string' && Number.isFinite(Date.parse(value.lastSeenAt)) ? value.lastSeenAt : null;
  } catch {
    return null;
  }
}

export const INSTALL_MARKER_FILE = 'install.json';

/**
 * `soldeck/<org>/<env>/install.json`, next to `default.tfstate` in the environment's state bucket.
 * The OpenTofu GCS backend only reads `<name>.tfstate` / `<name>.tflock` under the prefix, so this
 * object is invisible to it.
 */
export function environmentInstallMarkerKey(scope: { organizationId: string; environmentId: string }): string {
  return `${environmentStatePrefix(scope)}/${INSTALL_MARKER_FILE}`;
}

/** Parses a marker object; null when it is not a usable marker. */
export function parseInstallMarker(bytes: Buffer | string): InstallMarker | null {
  try {
    const value = JSON.parse(typeof bytes === 'string' ? bytes : bytes.toString('utf8')) as Record<string, unknown>;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const installId = typeof value.installId === 'string' ? value.installId.toLowerCase() : null;
    const environmentId = typeof value.environmentId === 'string' ? value.environmentId.toLowerCase() : null;
    if (!installId || !environmentId) return null;
    return {
      installId,
      environmentId,
      writtenAt: typeof value.writtenAt === 'string' ? value.writtenAt : '',
      lastAppliedAt: typeof value.lastAppliedAt === 'string' ? value.lastAppliedAt : '',
    };
  } catch {
    return null;
  }
}

export type MarkerOwnership =
  /** No marker yet: treated as this install's (lazy backfill writes it after the next apply). */
  | { owner: 'this_install'; marker: null }
  | { owner: 'this_install'; marker: InstallMarker }
  | { owner: 'other_install'; marker: InstallMarker }
  /** The object exists but is not a marker Soldeck can read: never overwritten, never trusted. */
  | { owner: 'unknown'; marker: null };

export function classifyInstallMarker(
  marker: InstallMarker | null, present: boolean, context: Pick<OwnershipContext, 'installId' | 'ownPreviousInstallIds'>,
): MarkerOwnership {
  if (!present) return { owner: 'this_install', marker: null };
  if (!marker) return { owner: 'unknown', marker: null };
  return ownInstallIds(context).has(marker.installId) ? { owner: 'this_install', marker } : { owner: 'other_install', marker };
}

/** Install identity as the web app and doctor show it. */
export interface InstallIdentitySummary {
  installId: string;
  shortId: string;
  createdAt: string;
  /** Whether this database's physical fingerprint could be read (copy detection works). */
  fingerprintKnown: boolean;
  /** Install ids this database had before, newest last. */
  history: { installId: string; reason: 'database_copied' | 'take_over'; until: string }[];
  /** Environments of this install that are in conflict, with why. */
  conflicts: (InstallConflict & { environmentId: string; environmentName: string; cloudTargetId: string; projectId: string })[];
  /**
   * Previous install ids the user may take back ("This install replaces the original"): those
   * that environments here were created under (copied-database conflicts), with those environments.
   */
  takeOverCandidates: InstallTakeOverCandidate[];
  /**
   * Another install was seen running recently (within `LIVE_INSTALL_WINDOW_HOURS`, by Google's
   * times: see `LIVE_INSTALL_WINDOW_HOURS`) on one of the environments to take over. The one-click
   * take-over is refused; the user must type the previous install id. Null otherwise.
   */
  liveInstall: { lastSeenAt: string; environmentCount: number; windowHours: number } | null;
  /**
   * Environments whose changes are held because of their records copy (`records_copy_newer`,
   * `another_running_copy`), shown on every page until the user decides. Only environments of
   * projects the account reaches.
   */
  recordsCopyHolds?: RecordsCopyHold[];
  /** The "No, this is a copy" answer, when it still covers every candidate. */
  copyAnswer: { answeredAt: string; actor: string } | null;
  /** Whether the user should be asked "Is this install replacing the original?" on every page. */
  askTakeOver: boolean;
}

export interface InstallTakeOverCandidate {
  installId: string;
  shortId: string;
  environmentCount: number;
  environments: { environmentId: string; environmentName: string; cloudTargetId: string; projectId: string }[];
}

/** One environment held because of its records copy, as every page shows it. */
export interface RecordsCopyHold {
  kind: 'records_copy_newer' | 'another_running_copy';
  environmentId: string;
  environmentName: string;
  cloudTargetId: string;
  projectId: string;
  /** The plain sentence (`recordsCopyHoldText`). */
  message: string;
  /** `records_copy_newer`: the copy in the bucket (its generation is what the decision names). */
  bucketGeneration?: string | null;
  bucketWrittenAt?: string | null;
  /** `another_running_copy`: the other database's instance id and when it was last seen writing. */
  otherInstanceId?: string | null;
  seenAt?: string | null;
}

/** The two answers to a records-copy hold. */
export const RECORDS_COPY_REPLACE_LABEL = 'Replace the copy in the bucket with this database';
export const OTHER_COPY_STOPPED_LABEL = 'The other copy is stopped for good';
