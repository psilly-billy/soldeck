import type { Pool } from 'pg';
import { setTimeout as delay } from 'node:timers/promises';
import { classifyInstallMarker, INSTALL_TAKE_OVER_LABEL, ownInstallIds, shortInstallId } from '@soldeck/core';
import { environmentBackendStateKey, environmentStatePrefix } from '../../../packages/core/src/audit-teardown';
import {
  buildEnvironmentRecords, environmentRecordsContentHash, environmentRecordsKey, EnvironmentRecordsError,
  parseEnvironmentRecords, serializeEnvironmentRecords, type EnvironmentRecords,
} from '../../../packages/core/src/project-records';
import {
  collectEnvironmentRecordsSource, DATABASE_SCHEMA_VERSION, ensureInstallInstance, getInstallIdentity, instanceScopeOf,
  recordRecordsCopyHeartbeat, recordRecordsCopyPending, recordRecordsCopyProblem, recordRecordsCopySaved, recordsCopyCandidates,
  type RecordsCopyCandidate, type RecordsCopyProblem, type RecordsCopyProblemCode,
} from '@soldeck/db';
import {
  classifyInstance, markerInstanceOwnership, readEnvironmentInstallMarker, writeInstallMarkerHeartbeat, type InstanceScope,
} from './install-marker';
import type { StructuralArtifactStore } from '@soldeck/gcp/structural-artifact-store';

/*
 * The records writer (docs/adr/0016-records-copy-in-project.md): keeps
 * `soldeck/<org>/<env>/records.json` in each environment's state bucket up to date with what this
 * install's database knows about the environment.
 *
 * One pass looks at every environment of the connected projects the signed-in account can reach.
 * It builds the records from the database (no Google call), and writes only when their content
 * hash differs from the one last written (or there is none yet: the first pass after an upgrade
 * writes every environment's copy). The worker runs a pass every `RECORDS_COPY_INTERVAL_MS`, so
 * every committed change (an edit, a saved spec, a deployment source, an apply) reaches the bucket
 * within one interval, and several changes in that interval make one write.
 *
 * It writes only for an environment this install holds: not one in conflict (a copied database,
 * or another install seen on it), and only while the state marker names this install or there is
 * no marker yet. An existing records object is replaced only when this database wrote that very
 * version (its generation or content is the one recorded here), or the user or the rebuild said
 * this database may replace it; never a copy that is newer than this database (after a restore,
 * a take-over, or by another running copy of this install), and only at the generation just read
 * (a Cloud Storage precondition), so two writers never interleave.
 *
 * Every `INSTALL_HEARTBEAT_INTERVAL_MS` it also rewrites the install marker of each environment
 * it holds with `lastSeenAt` (the heartbeat), so a running install is seen as running even when it
 * applies nothing. The marker and the copy carry this database's instance id: another instance id
 * under this install id, written since this database became this install, is another running copy
 * of the install, and nothing more is written until the user says it is stopped.
 *
 * Failures are kept on the environment for its page and tried again later; they never stop other
 * work.
 */

/** How often the writer looks for changed records. */
export const RECORDS_COPY_INTERVAL_MS = 15_000;
/** Waits after a storage failure, by failures in a row (the last one repeats). */
export const RECORDS_COPY_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000] as const;
/** How long an environment whose marker or records object belongs to another install waits before it is read again. */
export const RECORDS_COPY_RECHECK_MS = 15 * 60_000;
/**
 * How often the install marker of each environment this install holds is rewritten with
 * `lastSeenAt`. Well inside `LIVE_INSTALL_WINDOW_HOURS`, so a running install is never taken for
 * a stopped one.
 */
export const INSTALL_HEARTBEAT_INTERVAL_MS = 3 * 60 * 60_000;
/** Writes tried again at once after a 412 (someone wrote meanwhile) before the pass gives up. */
const PRECONDITION_ATTEMPTS = 3;

export type RecordsCopyOutcome =
  | 'written' | 'unchanged' | 'busy' | 'no_bucket' | 'install_conflict' | 'other_install_marker'
  | 'other_install_records' | 'unreadable' | 'torn_down' | 'waiting_retry' | 'storage' | 'gone'
  | 'copy_newer_than_database' | 'another_running_copy';

export interface RecordsCopyPassResult {
  outcomes: Map<string, RecordsCopyOutcome>;
  /** Storage failures of this pass, one line each (for `repeatedFailureLog`). */
  failures: string[];
}

export interface RecordsCopyWriterDependencies {
  pool: Pool;
  /** The Cloud Storage store of one bucket, as the signed-in Google account (the state marker uses the same). */
  storeFor: (bucket: string) => StructuralArtifactStore;
  now?: () => Date;
  /** Where a known field dropped from the copy (a value of the wrong type) is reported. Default: console.warn. */
  warn?: (message: string) => void;
  /** This database's fingerprint (tests); default: the live one. */
  readFingerprint?: Parameters<typeof ensureInstallInstance>[1];
}

/** The plain sentence of a storage failure, from the HTTP status the store kept in its message. */
export function recordsCopyStorageMessage(bucket: string, error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const status = /HTTP (\d{3})/.exec(text)?.[1];
  if (status === '403') {
    return `The signed-in Google account may not write to gs://${bucket} (Cloud Storage answered 403). ` +
      'Give it storage.objects.get and storage.objects.create on that bucket (for example the Storage Object Admin role). Soldeck tries again.';
  }
  if (status === '404') {
    return `The records bucket gs://${bucket} was not found (Cloud Storage answered 404). ` +
      'Check in the Google Cloud console that the bucket still exists; Settings shows the records bucket of each project. Soldeck tries again.';
  }
  const reason = text.replace(/^Structural artifact storage /, '').trim();
  return `Cloud Storage could not save it (${reason.replace(/\.$/, '')}). Soldeck tries again.`;
}

function when(time: string | null | undefined): string {
  return time ? ` (${time.replace(/\.\d{3}Z$/, 'Z').replace('T', ' ').replace('Z', ' UTC')})` : '';
}

/** `detail`: the other install's id, or for `unreadable` the object's key. */
function problemMessage(
  code: Exclude<RecordsCopyProblemCode, 'storage'>, candidate: RecordsCopyCandidate, detail?: string,
  details: Omit<RecordsCopyProblem, 'code' | 'message' | 'at'> = {},
): string {
  const otherInstallId = code === 'unreadable' ? undefined : detail;
  const other = otherInstallId ? `install ${shortInstallId(otherInstallId)}` : 'another install';
  const location = `gs://${candidate.bucket}/${recordsKeyOf(candidate)}`;
  switch (code) {
    case 'no_bucket':
      return 'This project has no records bucket yet. Soldeck creates it with the first change you apply, and saves the copy then.';
    case 'install_conflict':
      return `This environment belongs to another Soldeck install (${other}), so this install does not write its records copy. ` +
        `If this install replaces the original, choose "${INSTALL_TAKE_OVER_LABEL}" in Settings.`;
    case 'other_install_marker':
      return `The state of this environment is applied by another Soldeck install (${other}), so this install does not write its records copy. ` +
        `If this install replaces the original, choose "${INSTALL_TAKE_OVER_LABEL}" in Settings.`;
    case 'other_install_records':
      return `${location} was written by another Soldeck install (${other}). ` +
        `This install leaves it as it is. If this install replaces the original, choose "${INSTALL_TAKE_OVER_LABEL}" in Settings.`;
    case 'unreadable':
      return `Soldeck cannot read gs://${candidate.bucket}/${detail ?? recordsKeyOf(candidate)} as one of its own objects, so it does not overwrite it. ` +
        'Look at the object in the Google Cloud console; delete it only if you know it is not needed.';
    case 'torn_down':
      return 'The resources of this environment were removed, and its records copy with them. A new copy is saved after the next apply.';
    case 'copy_newer_than_database':
      return `The records copy in ${location} is newer than this database: it was saved${when(details.bucketWrittenAt)} after this database last wrote it, ` +
        'for example before this database was restored from a backup. It may list resources this database does not know. ' +
        'Soldeck does not overwrite it, and changes to this environment wait until you decide: compare the copy with this environment, ' +
        'then either bring what is missing into Soldeck or let this database\'s records replace the copy.';
    case 'another_running_copy':
      return `Another running copy of this Soldeck install (database ${shortInstallId(details.otherInstanceId ?? '')}) wrote ` +
        `gs://${candidate.bucket}/${environmentStatePrefix(scopeOf(candidate))}/${details.object ?? 'install.json'}${when(details.seenAt)}. ` +
        'Two databases with one install id would overwrite each other\'s records and changes, so this one stopped writing them. ' +
        'Stop the copy that should not run. If the other one is already stopped, say so in Settings, and this one continues.';
  }
}

function scopeOf(candidate: Pick<RecordsCopyCandidate, 'organizationId' | 'environmentId'>) {
  return { organizationId: candidate.organizationId.toLowerCase(), environmentId: candidate.environmentId.toLowerCase() };
}

function recordsKeyOf(candidate: Pick<RecordsCopyCandidate, 'organizationId' | 'environmentId'>) {
  return environmentRecordsKey(scopeOf(candidate));
}

/** What this database knows about the copy it wrote: the object is its own when one of these matches. */
export interface RecordsCopyKnown {
  /** The generation this database last wrote, or one it may replace (the rebuild read it, or the user said so). */
  generations: readonly string[];
  /** The content hash last written, and of a write whose answer was not seen. */
  contentHashes: readonly string[];
}

type WriteResult =
  | { kind: 'written'; generation: string; stateGeneration: string | null }
  | { kind: 'unchanged'; generation: string; writtenAt: string | null }
  | { kind: 'other_install_marker' | 'other_install_records'; otherInstallId: string }
  | { kind: 'unreadable'; key: string }
  | { kind: 'copy_newer_than_database'; bucketGeneration: string; bucketWrittenAt: string | null; bucketInstanceId: string | null }
  | { kind: 'another_running_copy'; otherInstanceId: string; object: 'install.json' | 'records.json'; seenAt: string | null }
  | { kind: 'storage'; error: Error }
  | { kind: 'conflict' };

/**
 * Writes one records copy into its bucket, if this database may. Reads the state marker first: it
 * must name this install (or one of its earlier ids) or be absent, and must not have been written
 * by another running copy of this install. Then reads the existing records object: absent is
 * created (`ifGenerationMatch=0`); the same content is left alone; a copy this database wrote (or
 * may replace, `known`) is replaced at the generation just read; anything else is never
 * overwritten. Records the state's generation in the copy. `beforeUpload` is called with the
 * content hash just before the upload.
 */
export async function writeEnvironmentRecordsObject(
  store: StructuralArtifactStore, records: EnvironmentRecords,
  ownership: { installId: string; ownPreviousInstallIds: readonly string[]; instance: InstanceScope },
  known: RecordsCopyKnown = { generations: [], contentHashes: [] },
  beforeUpload: (contentHash: string) => Promise<void> = async () => {},
): Promise<WriteResult> {
  const scope = { organizationId: records.organizationId, environmentId: records.environment.id };
  const marker = await readEnvironmentInstallMarker(store, scope).catch((error: unknown) => error as Error);
  if (marker instanceof Error) return { kind: 'storage', error: marker };
  const markerOwner = classifyInstallMarker(marker.marker, marker.present, ownership);
  if (markerOwner.owner === 'other_install') return { kind: 'other_install_marker', otherInstallId: markerOwner.marker.installId };
  if (markerOwner.owner === 'unknown') return { kind: 'unreadable', key: marker.key };
  if (markerOwner.marker) {
    const instance = markerInstanceOwnership(marker, ownership.instance);
    if (instance.kind === 'other_running_copy') {
      return { kind: 'another_running_copy', otherInstanceId: instance.instanceId, object: 'install.json', seenAt: instance.seenAt };
    }
  }

  const key = environmentRecordsKey(scope);
  const hash = environmentRecordsContentHash(records);
  const own = ownInstallIds(ownership);
  for (let attempt = 0; attempt < PRECONDITION_ATTEMPTS; attempt += 1) {
    const current = await store.get(key);
    if (current.kind === 'storage_error') return { kind: 'storage', error: current.error };
    let ifGenerationMatch = '0';
    if (current.kind === 'ok') {
      let existing: EnvironmentRecords;
      try {
        existing = parseEnvironmentRecords(current.value.bytes);
      } catch (error) {
        // A newer format or a damaged object: never overwritten by this version.
        if (error instanceof EnvironmentRecordsError) return { kind: 'unreadable', key };
        throw error;
      }
      if (!own.has(existing.installId)) return { kind: 'other_install_records', otherInstallId: existing.installId };
      const instance = classifyInstance(existing.instanceId, [current.value.updated, existing.writtenAt], ownership.instance);
      if (instance.kind === 'other_running_copy') {
        return { kind: 'another_running_copy', otherInstanceId: instance.instanceId, object: 'records.json', seenAt: instance.seenAt };
      }
      const existingHash = environmentRecordsContentHash(existing);
      if (existingHash === hash) return { kind: 'unchanged', generation: current.value.generation, writtenAt: existing.writtenAt };
      const mine = known.generations.includes(current.value.generation) || known.contentHashes.includes(existingHash);
      if (!mine) {
        return {
          kind: 'copy_newer_than_database', bucketGeneration: current.value.generation, bucketWrittenAt: existing.writtenAt,
          bucketInstanceId: existing.instanceId,
        };
      }
      ifGenerationMatch = current.value.generation;
    }
    // The state's generation now: a state with another one changed after this copy.
    const state = await stateGeneration(store, `${environmentStatePrefix(scope)}`);
    if (state instanceof Error) return { kind: 'storage', error: state };
    const bytes = serializeEnvironmentRecords({ ...records, stateGeneration: state });
    await beforeUpload(hash);
    const written = await store.put(key, bytes, ifGenerationMatch);
    if (written.kind === 'storage_error') return { kind: 'storage', error: written.error };
    if (written.kind === 'ok') return { kind: 'written', generation: written.value, stateGeneration: state };
    // 412: another writer changed it since it was read. Read again and decide again.
  }
  return { kind: 'conflict' };
}

async function stateGeneration(store: StructuralArtifactStore, prefix: string): Promise<string | null | Error> {
  const key = environmentBackendStateKey(prefix);
  const result = store.stat ? await store.stat(key) : await store.get(key);
  if (result.kind === 'storage_error') return result.error;
  return result.kind === 'ok' ? result.value.generation : null;
}

/** One pass over every environment (or `environmentIds`). Never throws for one environment's failure. */
export async function runRecordsCopyPass(
  dependencies: RecordsCopyWriterDependencies,
  options: {
    hiddenCloudTargetIds?: readonly string[]; environmentIds?: readonly string[]; signal?: AbortSignal;
    /**
     * Look at the bucket even when the database says the copy is up to date (the worker's first pass
     * after it starts): a copy deleted or changed by hand is written again. Reads the marker and the
     * object of each environment (no upload when it is up to date).
     */
    verify?: boolean;
  } = {},
): Promise<RecordsCopyPassResult> {
  const { pool } = dependencies;
  const now = dependencies.now ?? (() => new Date());
  const warn = dependencies.warn ?? ((message: string) => console.warn(message));
  const result: RecordsCopyPassResult = { outcomes: new Map(), failures: [] };
  const candidates = await recordsCopyCandidates(pool, options);
  if (!candidates.length) return result;
  const ownership = await getInstallIdentity(pool);
  const instance = await ensureInstallInstance(pool, dependencies.readFingerprint);
  const instanceScope: InstanceScope = instanceScopeOf(ownership, instance);
  // A rotated instance forgot what the database it was copied from wrote: read the status again.
  const fresh = instance.rotated ? await recordsCopyCandidates(pool, options) : candidates;
  for (const candidate of fresh) {
    if (options.signal?.aborted) break;
    const outcome = await copyOne(candidate);
    result.outcomes.set(candidate.environmentId, outcome);
  }
  return result;

  /**
   * A reason not to write. Those found in the database are looked at again on every pass (no
   * Google call); those found in the bucket (`recheck`) only after `RECORDS_COPY_RECHECK_MS`.
   */
  async function problem(candidate: RecordsCopyCandidate, code: Exclude<RecordsCopyProblemCode, 'storage'>,
    options: { forget?: boolean; detail?: string; recheck?: boolean; details?: Omit<RecordsCopyProblem, 'code' | 'message' | 'at'> } = {}) {
    // A problem already recorded from the database is not written again on every pass.
    if (!options.recheck && candidate.status?.problemCode === code && !(options.forget && candidate.status.contentHash)) return;
    await recordRecordsCopyProblem(pool, candidate, {
      code, message: problemMessage(code, candidate, options.detail, options.details), at: now(), forget: options.forget,
      retryAfter: options.recheck ? new Date(now().getTime() + RECORDS_COPY_RECHECK_MS) : null, details: options.details,
    });
  }

  async function storageFailure(candidate: RecordsCopyCandidate, message: string) {
    const failures = (candidate.status?.failures ?? 0) + 1;
    const wait = RECORDS_COPY_RETRY_DELAYS_MS[Math.min(failures, RECORDS_COPY_RETRY_DELAYS_MS.length) - 1];
    await recordRecordsCopyProblem(pool, candidate, {
      code: 'storage', message, at: now(), retryAfter: new Date(now().getTime() + wait), failed: true,
    });
    result.failures.push(`${candidate.projectId}/${candidate.environmentName}: ${message}`);
  }

  async function copyOne(candidate: RecordsCopyCandidate): Promise<RecordsCopyOutcome> {
    if (candidate.busy) return 'busy';
    if (candidate.conflict) {
      await problem(candidate, 'install_conflict', { detail: candidate.conflict.otherInstallId });
      return 'install_conflict';
    }
    if (candidate.tornDown) {
      await problem(candidate, 'torn_down', { forget: true });
      return 'torn_down';
    }
    if (!candidate.bucket) {
      await problem(candidate, 'no_bucket');
      return 'no_bucket';
    }
    if (candidate.status?.retryAfter && candidate.status.retryAfter.getTime() > now().getTime()) return 'waiting_retry';

    const writtenAt = now();
    const source = await collectEnvironmentRecordsSource(pool, candidate,
      { installId: ownership.installId, instanceId: instance.instanceId, schemaVersion: DATABASE_SCHEMA_VERSION, writtenAt });
    if (!source) return 'gone';
    const dropped: string[] = [];
    const records = buildEnvironmentRecords(source, { dropped: path => dropped.push(path) });
    const hash = environmentRecordsContentHash(records);
    const status = candidate.status;
    const heartbeatDue = !status?.heartbeatAt || now().getTime() - status.heartbeatAt.getTime() >= INSTALL_HEARTBEAT_INTERVAL_MS;
    if (!options.verify && !heartbeatDue && status && !status.problemCode && status.contentHash === hash
      && status.bucket === source.cloudTarget.stateBucket) {
      return 'unchanged';
    }

    const bucket = source.cloudTarget.stateBucket;
    const store = dependencies.storeFor(bucket);
    const known: RecordsCopyKnown = {
      generations: [status?.generation, status?.acceptedGeneration].filter((value): value is string => Boolean(value)),
      contentHashes: [status?.contentHash, status?.pendingHash].filter((value): value is string => Boolean(value)),
    };
    let written: WriteResult;
    try {
      written = await writeEnvironmentRecordsObject(store, records, {
        installId: ownership.installId, ownPreviousInstallIds: ownership.ownPreviousInstallIds, instance: instanceScope,
      }, known, pendingHash => recordRecordsCopyPending(pool, candidate, pendingHash));
    } catch (error) {
      written = { kind: 'storage', error: error instanceof Error ? error : new Error(String(error)) };
    }
    switch (written.kind) {
      case 'written':
      case 'unchanged':
        if (written.kind === 'written' && dropped.length) {
          warn(`Records copy of ${candidate.projectId}/${candidate.environmentName}: left out ${dropped.length} value(s) of the wrong type: ${dropped.join(', ')}.`);
        }
        await recordRecordsCopySaved(pool, candidate, {
          bucket, generation: written.generation, contentHash: hash,
          writtenAt: written.kind === 'written' ? writtenAt : (status?.contentHash === hash ? null : parseTime(written.writtenAt)),
          ...(written.kind === 'written' ? { stateGeneration: written.stateGeneration } : {}),
        });
        if (heartbeatDue || options.verify) {
          const beat = await heartbeat(candidate, store);
          if (beat !== 'ok') return beat;
        }
        return written.kind;
      case 'other_install_marker':
      case 'other_install_records':
        await problem(candidate, written.kind, { forget: true, detail: written.otherInstallId, recheck: true });
        return written.kind;
      case 'unreadable':
        await problem(candidate, 'unreadable', { forget: true, detail: written.key, recheck: true });
        return 'unreadable';
      case 'copy_newer_than_database':
        await problem(candidate, 'copy_newer_than_database', {
          recheck: true,
          details: { bucketGeneration: written.bucketGeneration, bucketWrittenAt: written.bucketWrittenAt, bucketInstanceId: written.bucketInstanceId },
        });
        return 'copy_newer_than_database';
      case 'another_running_copy':
        await problem(candidate, 'another_running_copy', {
          recheck: true, details: { otherInstanceId: written.otherInstanceId, object: written.object, seenAt: written.seenAt },
        });
        return 'another_running_copy';
      case 'conflict':
        await storageFailure(candidate,
          `gs://${bucket}/${recordsKeyOf(candidate)} kept changing while Soldeck wrote it (Cloud Storage answered 412 ${PRECONDITION_ATTEMPTS} times). Soldeck tries again.`);
        return 'storage';
      case 'storage':
        await storageFailure(candidate, recordsCopyStorageMessage(bucket, written.error));
        return 'storage';
    }
  }

  /** Rewrites the environment's install marker with `lastSeenAt` (the heartbeat). */
  async function heartbeat(candidate: RecordsCopyCandidate, store: StructuralArtifactStore): Promise<'ok' | RecordsCopyOutcome> {
    const at = now();
    try {
      const beat = await writeInstallMarkerHeartbeat(store, {
        organizationId: candidate.organizationId.toLowerCase(), environmentId: candidate.environmentId.toLowerCase(),
        installId: ownership.installId, ownPreviousInstallIds: ownership.ownPreviousInstallIds, instance: instanceScope,
      }, at);
      if (beat.generation) {
        await recordRecordsCopyHeartbeat(pool, candidate, { markerGeneration: beat.generation, at });
        return 'ok';
      }
      if (beat.outcome === 'other_running_copy' && beat.otherInstanceId) {
        await problem(candidate, 'another_running_copy', {
          recheck: true, details: { otherInstanceId: beat.otherInstanceId, object: 'install.json', seenAt: beat.seenAt ?? null },
        });
        return 'another_running_copy';
      }
      // Another install's or an unreadable marker, or it kept changing: the next records write reads it again.
      return 'ok';
    } catch (error) {
      await storageFailure(candidate, recordsCopyStorageMessage(candidate.bucket ?? '', error));
      return 'storage';
    }
  }
}

function parseTime(value: string | null): Date | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time);
}

/**
 * The worker's loop: a pass now that checks every copy in its bucket (the upgrade backfill, and a
 * copy that went missing while the worker was stopped), then every `RECORDS_COPY_INTERVAL_MS`
 * while background work is allowed. Failures go to `failures` (a `repeatedFailureLog`).
 */
export async function runRecordsCopyWriter(dependencies: RecordsCopyWriterDependencies & {
  signal: AbortSignal;
  mayRun: () => Promise<boolean>;
  hiddenCloudTargetIds: () => Promise<readonly string[]>;
  failures: { failed(error: unknown): void; succeeded(): void };
  intervalMs?: number;
}): Promise<void> {
  const { signal } = dependencies;
  // The first pass that runs looks at every copy in its bucket (the upgrade backfill and a copy deleted meanwhile).
  let verify = true;
  while (!signal.aborted) {
    try {
      if (await dependencies.mayRun()) {
        const pass = await runRecordsCopyPass(dependencies, { hiddenCloudTargetIds: await dependencies.hiddenCloudTargetIds(), signal, verify });
        verify = false;
        if (pass.failures.length) {
          dependencies.failures.failed(new Error(`${pass.failures.length} records ${pass.failures.length === 1 ? 'copy' : 'copies'} not saved. ${pass.failures[0]}`));
        } else {
          dependencies.failures.succeeded();
        }
      }
    } catch (error) {
      if (!signal.aborted) dependencies.failures.failed(error);
    }
    await delay(dependencies.intervalMs ?? RECORDS_COPY_INTERVAL_MS, undefined, { signal }).catch(error => {
      if (!signal.aborted) throw error;
    });
  }
}
