import {
  classifyInstallMarker, environmentInstallMarkerKey, installConflict, InstallConflictError, parseInstallMarker,
  type InstallMarker, type MarkerOwnership, type OwnershipContext,
} from '@soldeck/core';
import type { StructuralArtifactStore } from './structural-artifact-store';

/*
 * The per-environment install marker, `soldeck/<org>/<env>/install.json` in the environment's
 * state bucket (next to `default.tfstate`). The OpenTofu GCS backend lists only `*.tfstate` under
 * the prefix (and locks `*.tflock`), so the marker never looks like a workspace to it.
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
}

/** Reads one environment's marker from its state bucket (a storage error is thrown, never read as "absent"). */
export async function readEnvironmentInstallMarker(
  store: StructuralArtifactStore, scope: EnvironmentMarkerScope,
): Promise<EnvironmentInstallMarkerRead> {
  const key = environmentInstallMarkerKey(scope);
  const result = await store.get(key);
  if (result.kind === 'storage_error') throw result.error;
  if (result.kind === 'not_found') return { key, present: false, marker: null, generation: null };
  return { key, present: true, marker: parseInstallMarker(result.value.bytes), generation: result.value.generation };
}

type InstallScope = EnvironmentMarkerScope & Pick<OwnershipContext, 'installId' | 'ownPreviousInstallIds'>;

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
  const ownership = await environmentMarkerOwnership(store, { ...scope, installId: scope.installId });
  if (ownership.owner === 'other_install' && !new Set(confirmedOverrides).has('copied_database')) {
    throw new InstallConflictError(installConflict('state_marker', ownership.marker.installId));
  }
}

export type MarkerRefreshOutcome = 'written' | 'refreshed' | 'other_install' | 'unreadable' | 'skipped';

/**
 * Lazy backfill after a successful apply: writes the marker, or refreshes `lastAppliedAt` on this
 * install's own marker. Never overwrites a marker naming another install, or an object that is not
 * a readable marker. Concurrent writers are resolved by GCS preconditions.
 */
export async function refreshInstallMarker(
  store: StructuralArtifactStore, scope: Partial<InstallScope> & EnvironmentMarkerScope, now: Date = new Date(),
): Promise<MarkerRefreshOutcome> {
  if (!scope.installId) return 'skipped';
  const context = { installId: scope.installId, ownPreviousInstallIds: scope.ownPreviousInstallIds ?? [] };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const read = await readEnvironmentInstallMarker(store, scope);
    const ownership = classifyInstallMarker(read.marker, read.present, context);
    if (ownership.owner === 'other_install') return 'other_install';
    if (ownership.owner === 'unknown') return 'unreadable';
    const at = now.toISOString();
    const next: InstallMarker = {
      installId: scope.installId, environmentId: scope.environmentId.toLowerCase(),
      writtenAt: ownership.marker?.writtenAt || at, lastAppliedAt: at,
    };
    const bytes = Buffer.from(JSON.stringify(next, null, 2) + '\n');
    const result = read.present && read.generation
      ? await store.put(read.key, bytes, read.generation)
      : await store.putImmutable(read.key, bytes);
    if (result.kind === 'storage_error') throw result.error;
    if (result.kind === 'ok') return read.present ? 'refreshed' : 'written';
    // Precondition failed: someone wrote it meanwhile. Read again and decide again.
  }
  return 'skipped';
}
