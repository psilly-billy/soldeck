import { createHash } from 'node:crypto';
import {
  environmentStatePrefix, runtimeIamLedgerObjectKey, structuralPlanScopePrefix,
  type EnvironmentStateArtifactScope,
} from './audit-teardown';

/**
 * Where each connected project (cloud target) keeps its OpenTofu state, locks, saved plans and
 * runtime IAM ledger.
 *
 * - `project`: a private bucket inside that same GCP project, created by Soldeck as the signed-in
 *   Google account, lazily, when the first change in the project needs it.
 * - `legacy`: the shared bucket named by `SOLDECK_STATE_BUCKET`. Only targets connected before
 *   per-project buckets existed are put there (once, by the worker's startup backfill). Soldeck
 *   never creates a bucket for a target on the legacy location.
 *
 * The location is recorded in the database and always wins over the environment variable. A newly
 * connected target always gets its own bucket, even while `SOLDECK_STATE_BUCKET` is set.
 */
export const STATE_BUCKET_SOURCES = ['project', 'legacy'] as const;
export type StateBucketSource = (typeof STATE_BUCKET_SOURCES)[number];

/** Operation type of "Move state to this project". */
export const STATE_BUCKET_MOVE_OPERATION = 'state_bucket_move';

/** Label set on a state bucket Soldeck creates. Never `managed-by=soldeck` (the audit reports those as orphans). */
export const STATE_BUCKET_LABEL_KEY = 'soldeck-system';
export const STATE_BUCKET_LABEL_VALUE = 'true';
/** Noncurrent object versions kept per object before the lifecycle rule deletes older ones. */
export const STATE_BUCKET_NONCURRENT_VERSIONS_KEPT = 20;
/** Base name plus a few deterministic fallbacks when the base name is taken by someone else. */
export const STATE_BUCKET_NAME_ATTEMPTS = 4;

export type StateLocationErrorCode =
  | 'permission_denied' | 'api_disabled' | 'name_unavailable' | 'unsafe_existing' | 'region_rejected' | 'failed';

export class StateLocationError extends Error {
  constructor(readonly code: StateLocationErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'StateLocationError';
  }
}

/** Refusal of a state location request (API status included). */
export class StateLocationRequestError extends Error {
  constructor(readonly code: string, message: string, readonly status: 400 | 403 | 404 | 409 | 415 = 409) {
    super(message);
    this.name = 'StateLocationRequestError';
  }
}

/** Shown when any change is attempted while a target's state is being moved. */
export const STATE_MOVE_IN_PROGRESS_MESSAGE =
  'This project is moving its OpenTofu state to a bucket inside the project. Try again when the move finishes.';

/** What the database records for one cloud target. */
export interface RecordedStateLocation {
  bucket: string | null;
  source: StateBucketSource | null;
}

export type StateLocationDecision =
  | { kind: 'recorded'; bucket: string; source: StateBucketSource }
  /** No recorded location: create (or reuse) the bucket inside the project. */
  | { kind: 'ensure' };

/** `SOLDECK_STATE_BUCKET`, the legacy shared location of targets connected before per-project buckets. */
export function legacyStateBucketFromEnv(env: Record<string, string | undefined> = process.env): string | null {
  return env.SOLDECK_STATE_BUCKET?.trim() || null;
}

/**
 * The resolution rule. A recorded location always wins; otherwise the project gets its own bucket.
 * `SOLDECK_STATE_BUCKET` plays no part here: targets that keep using it were recorded as `legacy`
 * by the one-time startup backfill, so an unrecorded target is a new one with no state anywhere.
 */
export function decideStateLocation(recorded: RecordedStateLocation | null | undefined): StateLocationDecision {
  if (recorded?.bucket) {
    return { kind: 'recorded', bucket: recorded.bucket, source: recorded.source === 'project' ? 'project' : 'legacy' };
  }
  return { kind: 'ensure' };
}

const BUCKET_NAME = /^[a-z0-9][a-z0-9_-]{1,61}[a-z0-9]$/;

export function isValidStateBucketName(name: string): boolean {
  return BUCKET_NAME.test(name) && !name.startsWith('goog') && !name.includes('google');
}

const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

/**
 * Bucket names tried, in order: `<projectId>-soldeck-state`, then
 * `<projectId>-soldeck-state-<8 hex>` where the hex comes from the project number and attempt, so
 * every worker picks the same names. Project ids are at most 30 characters, so every name stays
 * within the 63-character bucket name limit.
 */
export function stateBucketNameCandidates(projectId: string, projectNumber: string): string[] {
  if (!PROJECT_ID.test(projectId)) throw new StateLocationError('failed', 'Enter a valid GCP Project ID.');
  if (!/^[1-9][0-9]*$/.test(projectNumber)) throw new StateLocationError('failed', 'Google Cloud did not return a valid project number.');
  const base = `${projectId}-soldeck-state`;
  const names = [base];
  for (let attempt = 1; attempt < STATE_BUCKET_NAME_ATTEMPTS; attempt++) {
    const suffix = createHash('sha256').update(`${projectNumber}/${attempt}`).digest('hex').slice(0, 8);
    names.push(`${base}-${suffix}`);
  }
  for (const name of names) {
    if (name.length > 63 || !isValidStateBucketName(name)) {
      throw new StateLocationError('failed', `The state bucket name "${name}" is not a valid Cloud Storage bucket name.`);
    }
  }
  return names;
}

/** The state location shown in the UI and returned by the API. */
export interface CloudTargetStateLocation {
  cloudTargetId: string;
  projectId: string;
  /** `null` until the bucket is created (or the legacy location recorded). */
  bucket: string | null;
  source: StateBucketSource | null;
  /** The shared bucket the state was moved from. Its originals are kept, never deleted. */
  previousBucket: string | null;
  ensuredAt: string | null;
  movedAt: string | null;
  /** Why the bucket has not been created yet. */
  error: { code: StateLocationErrorCode; message: string; at: string } | null;
  /** The active or most recent "Move state to this project" operation. */
  move: { operationId: string; status: string; errorMessage: string | null; createdAt: string; completedAt: string | null } | null;
}

/** One live object in a state bucket. */
export interface StateObjectMetadata {
  name: string;
  generation: string;
  size: string;
  crc32c?: string;
  md5Hash?: string;
}

/**
 * The note a state move leaves in the shared bucket next to each environment's records copy
 * (`soldeck/<org>/<env>/moved.json`). The move never deletes or changes the originals (the install
 * marker and the records copy stay as they were), so without it an install reading only the shared
 * bucket would find a records copy that looks current and is not. The note names the generation of
 * the copy it covers: a copy written there again later (a newer generation) counts again.
 */
export const STATE_MOVED_MARKER_FILE = 'moved.json';
export const STATE_MOVED_MARKER_KIND = 'soldeck-state-moved';

export interface StateMovedMarker {
  kind: typeof STATE_MOVED_MARKER_KIND;
  environmentId: string;
  /** The bucket the environment's state was moved to. */
  movedTo: string;
  movedAt: string;
  /** Generation of `records.json` beside the note when the move switched the location. */
  recordsGeneration: string;
}

export function buildStateMovedMarker(marker: Omit<StateMovedMarker, 'kind'>): Buffer {
  return Buffer.from(`${JSON.stringify({ kind: STATE_MOVED_MARKER_KIND, ...marker }, null, 2)}
`, 'utf8');
}

/** The note, or null when the bytes are not one. */
export function parseStateMovedMarker(bytes: Buffer | string): StateMovedMarker | null {
  try {
    const value = JSON.parse(typeof bytes === 'string' ? bytes : bytes.toString('utf8')) as Record<string, unknown>;
    if (!value || typeof value !== 'object' || value.kind !== STATE_MOVED_MARKER_KIND) return null;
    const { environmentId, movedTo, movedAt, recordsGeneration } = value;
    if (typeof environmentId !== 'string' || typeof movedTo !== 'string' || !isValidStateBucketName(movedTo)) return null;
    if (typeof movedAt !== 'string' || !Number.isFinite(Date.parse(movedAt))) return null;
    if (typeof recordsGeneration !== 'string' || !/^[1-9][0-9]*$/.test(recordsGeneration)) return null;
    return { kind: STATE_MOVED_MARKER_KIND, environmentId, movedTo, movedAt, recordsGeneration };
  } catch {
    return null;
  }
}

/**
 * Whether the records copy at `recordsGeneration` is the one a state move left behind. A note that
 * cannot be read counts as one (the copy is not offered: a stale copy offered is worse than one
 * held back, and the copy at the new location is read anyway).
 */
export function recordsCopyLeftByMove(markerBytes: Buffer | null, recordsGeneration: string): StateMovedMarker | 'unreadable' | null {
  if (markerBytes === null) return null;
  const marker = parseStateMovedMarker(markerBytes);
  if (!marker) return 'unreadable';
  return marker.recordsGeneration === recordsGeneration ? marker : null;
}

/** Why a records copy left behind by a state move is not offered, rebuilt or counted. */
export function recordsCopyMovedRefusal(left: StateMovedMarker | 'unreadable'): string {
  if (left === 'unreadable') {
    return 'This records copy has a state-move note beside it that Soldeck cannot read, so Soldeck does not use the copy.';
  }
  return `This environment's state was moved to gs://${left.movedTo} on ${left.movedAt.slice(0, 10)}. ` +
    'This records copy was left behind by that move and is not kept up to date, so Soldeck does not use it.';
}

/** Cloud Storage access the move needs, as the signed-in Google account. */
export interface StateStoragePort {
  /** Creates (or reuses) the per-project state bucket and returns its name. */
  ensureProjectBucket(target: { projectId: string; region: string }): Promise<{ bucket: string }>;
  /** Live generation of every object under the prefix (noncurrent versions are not listed). */
  listObjects(bucket: string, prefix: string): Promise<StateObjectMetadata[]>;
  readObject(bucket: string, name: string): Promise<StateObjectMetadata | null>;
  /** Server-side copy of exactly `source.generation`. Never deletes or changes the source. */
  copyObject(sourceBucket: string, source: StateObjectMetadata, destinationBucket: string): Promise<StateObjectMetadata>;
  /**
   * Writes the state-move note (`STATE_MOVED_MARKER_FILE`) only while the object's generation is
   * `ifGenerationMatch` (`'0'`: only when there is none). Throws when it was not written. The move
   * writes nothing else into the bucket it moves from.
   */
  writeMovedMarker(bucket: string, name: string, bytes: Buffer, ifGenerationMatch: string): Promise<StateObjectMetadata>;
}

/** Object keys belonging to a set of Environments: their prefixes and exact keys. */
export function stateObjectSelectors(scopes: readonly EnvironmentStateArtifactScope[]): { prefixes: string[]; exact: string[] } {
  const prefixes = new Set<string>();
  const exact = new Set<string>();
  for (const scope of scopes) {
    // State, lock and adopted-service state (`soldeck/<org>/<env>/adopted-services/...`).
    prefixes.add(`${environmentStatePrefix(scope)}/`);
    prefixes.add(structuralPlanScopePrefix(scope));
    exact.add(runtimeIamLedgerObjectKey(scope));
  }
  return { prefixes: [...prefixes].sort(), exact: [...exact].sort() };
}

/** Byte-for-byte identity as Cloud Storage reports it: size, CRC32C and MD5 must all be present and equal. */
export function sameStateObjectContent(source: StateObjectMetadata, copy: StateObjectMetadata | null): boolean {
  return Boolean(copy && source.name === copy.name && source.size === copy.size &&
    source.crc32c && source.md5Hash && source.crc32c === copy.crc32c && source.md5Hash === copy.md5Hash);
}

/** Plain-language line for the UI. */
export function describeStateLocation(location: Pick<CloudTargetStateLocation, 'bucket' | 'source'>): string {
  if (!location.bucket) return 'Not created yet';
  return location.source === 'project' ? `In this project: gs://${location.bucket}` : `Shared legacy bucket gs://${location.bucket}`;
}
