import {
  classifyInstallMarker, environmentInstallMarkerKey, installConflict, InstallConflictError, isUuid, parseInstallMarker,
  shortInstallId, type InstallMarker, type MarkerOwnership, type OwnershipContext,
} from '@soldeck/core';
import type { StructuralArtifactStore } from '@soldeck/gcp/structural-artifact-store';

/*
 * The per-environment install marker, `soldeck/<org>/<env>/install.json` in the environment's
 * state bucket (next to `default.tfstate`). The OpenTofu GCS backend lists only `*.tfstate` under
 * the prefix (and locks `*.tflock`), so the marker never looks like a workspace to it.
 *
 * Fields: `installId`, `environmentId`, `writtenAt`, `lastAppliedAt`, and since the records
 * writer: `instanceId` (the database that wrote it: a random id of one database, never moved by a
 * take-over) and `lastSeenAt` (the heartbeat: the records writer rewrites the marker of every
 * environment it holds every few hours, so a running install is seen even when it applies nothing).
 */

export interface EnvironmentMarkerScope {
  organizationId: string;
  environmentId: string;
}

export interface EnvironmentInstallMarkerRead {
  key: string;
  /** Whether an object exists at the key. */
  present: boolean;
  /** The parsed marker, or null when absent or unreadable. */
  marker: InstallMarker | null;
  generation: string | null;
  /** The database that last wrote it (null: written before instance ids, or unreadable). */
  instanceId: string | null;
  /** Its heartbeat time (ISO), or null. */
  lastSeenAt: string | null;
  /** When Cloud Storage wrote this generation (RFC 3339), when the store says. */
  updated: string | null;
}

/** The marker fields core's `parseInstallMarker` does not read. */
function markerExtras(bytes: Buffer): { instanceId: string | null; lastSeenAt: string | null } {
  try {
    const value = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
    return {
      instanceId: isUuid(value?.instanceId) ? value.instanceId.toLowerCase() : null,
      lastSeenAt: typeof value?.lastSeenAt === 'string' && !Number.isNaN(Date.parse(value.lastSeenAt)) ? value.lastSeenAt : null,
    };
  } catch {
    return { instanceId: null, lastSeenAt: null };
  }
}

/** Reads one environment's marker from its state bucket (a storage error is thrown, never read as "absent"). */
export async function readEnvironmentInstallMarker(
  store: StructuralArtifactStore, scope: EnvironmentMarkerScope,
): Promise<EnvironmentInstallMarkerRead> {
  const key = environmentInstallMarkerKey(scope);
  const result = await store.get(key);
  if (result.kind === 'storage_error') throw result.error;
  if (result.kind === 'not_found') {
    return { key, present: false, marker: null, generation: null, instanceId: null, lastSeenAt: null, updated: null };
  }
  const marker = parseInstallMarker(result.value.bytes);
  return {
    key, present: true, marker, generation: result.value.generation,
    ...(marker ? markerExtras(result.value.bytes) : { instanceId: null, lastSeenAt: null }),
    updated: result.value.updated ?? null,
  };
}

/**
 * Which database of this install may write. `instanceId`: this database's. `replaceOthersBefore`:
 * an object another database of this install wrote before this time was left by the original that
 * this database replaced (its last take-over, or when the user said the other copy is stopped);
 * null when this database never replaced another, so any other database is a running copy.
 */
export interface InstanceScope {
  instanceId: string;
  replaceOthersBefore: Date | null;
}

export type InstanceOwnership =
  | { kind: 'this_instance' }
  /** Written before instance ids, or by the original this database replaced: may be replaced. */
  | { kind: 'replaceable'; instanceId: string | null }
  /** Another database of this install wrote it since: another running copy. */
  | { kind: 'other_running_copy'; instanceId: string; seenAt: string | null };

/**
 * Who of this install's databases wrote an object that names this install. `times`: the object's
 * Cloud Storage `updated` time first (Google's clock), else the times written in it.
 */
export function classifyInstance(
  objectInstanceId: string | null, times: readonly (string | null | undefined)[], scope: InstanceScope,
): InstanceOwnership {
  if (!objectInstanceId) return { kind: 'replaceable', instanceId: null };
  if (objectInstanceId === scope.instanceId.toLowerCase()) return { kind: 'this_instance' };
  const seenAt = times.find((time): time is string => typeof time === 'string' && !Number.isNaN(Date.parse(time))) ?? null;
  if (scope.replaceOthersBefore && seenAt && Date.parse(seenAt) < scope.replaceOthersBefore.getTime()) {
    return { kind: 'replaceable', instanceId: objectInstanceId };
  }
  return { kind: 'other_running_copy', instanceId: objectInstanceId, seenAt };
}

/** A marker's instance ownership (for a marker that names this install). */
export function markerInstanceOwnership(read: EnvironmentInstallMarkerRead, scope: InstanceScope): InstanceOwnership {
  return classifyInstance(read.instanceId, [read.updated, read.lastSeenAt, read.marker?.lastAppliedAt, read.marker?.writtenAt], scope);
}

/** The refusal when another running copy of this install holds the environment. */
export class AnotherRunningCopyError extends Error {
  readonly code = 'another_running_copy';
  constructor(readonly otherInstanceId: string, readonly seenAt: string | null) {
    super(`Another running copy of this Soldeck install (database ${shortInstallId(otherInstanceId)}) works on this environment` +
      `${seenAt ? ` (last seen ${seenAt})` : ''}. Two databases with one install id would undo each other's changes, ` +
      'so this one does not change it. Stop the other copy, then say so in Settings.');
    this.name = 'AnotherRunningCopyError';
  }
}

type InstallScope = EnvironmentMarkerScope & Pick<OwnershipContext, 'installId' | 'ownPreviousInstallIds'> & {
  /** This database's instance (records-copy-writer / environment-records). Without it, instances are not compared. */
  instance?: InstanceScope;
};

/** Who the marker says applies this environment. No marker yet counts as this install's. */
export async function environmentMarkerOwnership(store: StructuralArtifactStore, scope: InstallScope): Promise<MarkerOwnership> {
  const read = await readEnvironmentInstallMarker(store, scope);
  return classifyInstallMarker(read.marker, read.present, scope);
}

/**
 * The worker's last check before planning, applying or destroying: refuses when the marker names
 * another install (this database is a copy of that install's), unless the user accepted the
 * `copied_database` warning for this run (`confirmedOverrides`, carried in the operation payload).
 * Skipped when the caller did not say which install it is (tests and one-off tools). The OpenTofu
 * state lock stays hard either way: two installs never apply the same state at the same moment.
 */
export async function assertInstallMarkerAllows(store: StructuralArtifactStore, scope: Partial<InstallScope> & EnvironmentMarkerScope,
  confirmedOverrides: Iterable<string> = []) {
  if (!scope.installId) return;
  const read = await readEnvironmentInstallMarker(store, scope);
  const ownership = classifyInstallMarker(read.marker, read.present, { installId: scope.installId, ownPreviousInstallIds: scope.ownPreviousInstallIds ?? [] });
  if (ownership.owner === 'other_install' && !new Set(confirmedOverrides).has('copied_database')) {
    throw new InstallConflictError(installConflict('state_marker', ownership.marker.installId));
  }
  // Same install id, another database that wrote since this one took over: never applied from here.
  if (ownership.owner === 'this_install' && ownership.marker && scope.instance) {
    const instance = markerInstanceOwnership(read, scope.instance);
    if (instance.kind === 'other_running_copy') throw new AnotherRunningCopyError(instance.instanceId, instance.seenAt);
  }
}

export type MarkerRefreshOutcome = 'written' | 'refreshed' | 'other_install' | 'other_running_copy' | 'unreadable' | 'skipped';

/** The marker's bytes: what it had, with this install's ids and the given times. Keys in a fixed order. */
function markerBytes(scope: InstallScope, previous: EnvironmentInstallMarkerRead, times: { lastAppliedAt?: string; lastSeenAt?: string }, at: string) {
  const instanceId = scope.instance?.instanceId.toLowerCase() ?? previous.instanceId;
  const next = {
    installId: scope.installId,
    ...(instanceId ? { instanceId } : {}),
    environmentId: scope.environmentId.toLowerCase(),
    writtenAt: previous.marker?.writtenAt || at,
    lastAppliedAt: times.lastAppliedAt ?? previous.marker?.lastAppliedAt ?? '',
    lastSeenAt: times.lastSeenAt ?? previous.lastSeenAt ?? at,
  };
  return Buffer.from(JSON.stringify(next, null, 2) + '\n');
}

/**
 * Writes the marker with this install's ids and the given times, if it is this install's (or
 * absent). Never overwrites another install's marker, an unreadable object, or one another running
 * copy of this install wrote. Concurrent writers are resolved by Cloud Storage preconditions.
 */
async function writeOwnMarker(
  store: StructuralArtifactStore, scope: InstallScope, times: { lastAppliedAt?: string; lastSeenAt?: string }, at: string,
): Promise<{ outcome: MarkerRefreshOutcome; generation?: string; otherInstanceId?: string; seenAt?: string | null }> {
  const context = { installId: scope.installId, ownPreviousInstallIds: scope.ownPreviousInstallIds ?? [] };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const read = await readEnvironmentInstallMarker(store, scope);
    const ownership = classifyInstallMarker(read.marker, read.present, context);
    if (ownership.owner === 'other_install') return { outcome: 'other_install' };
    if (ownership.owner === 'unknown') return { outcome: 'unreadable' };
    if (ownership.marker && scope.instance) {
      const instance = markerInstanceOwnership(read, scope.instance);
      if (instance.kind === 'other_running_copy') {
        return { outcome: 'other_running_copy', otherInstanceId: instance.instanceId, seenAt: instance.seenAt };
      }
    }
    const bytes = markerBytes(scope, read, times, at);
    const result = read.present && read.generation
      ? await store.put(read.key, bytes, read.generation)
      : await store.putImmutable(read.key, bytes);
    if (result.kind === 'storage_error') throw result.error;
    if (result.kind === 'ok') return { outcome: read.present ? 'refreshed' : 'written', generation: result.value };
    // Precondition failed: someone wrote it meanwhile. Read again and decide again.
  }
  return { outcome: 'skipped' };
}

/**
 * The heartbeat: rewrites this install's marker with `lastSeenAt` = `now` (and this database's
 * instance id), keeping `lastAppliedAt`. Writes the marker when there is none yet.
 */
export async function writeInstallMarkerHeartbeat(
  store: StructuralArtifactStore, scope: InstallScope & { instance: InstanceScope }, now: Date = new Date(),
) {
  const at = now.toISOString();
  return writeOwnMarker(store, scope, { lastSeenAt: at }, at);
}

/**
 * Lazy backfill after a successful apply: writes the marker, or refreshes `lastAppliedAt` on this
 * install's own marker. Never overwrites a marker naming another install, or an object that is not
 * a readable marker. Concurrent writers are resolved by GCS preconditions.
 */
export async function refreshInstallMarker(
  store: StructuralArtifactStore, scope: Partial<InstallScope> & EnvironmentMarkerScope, now: Date = new Date(),
): Promise<MarkerRefreshOutcome> {
  if (!scope.installId) return 'skipped';
  const at = now.toISOString();
  // An apply is also a sign of life.
  return (await writeOwnMarker(store, { ...scope, installId: scope.installId }, { lastAppliedAt: at, lastSeenAt: at }, at)).outcome;
}
