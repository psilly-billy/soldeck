import type { Pool } from 'pg';
import {
  ENVIRONMENT_RECORDS_FILE, EnvironmentRecordsError, parseEnvironmentRecords, type EnvironmentRecords,
} from '../../../packages/core/src/project-records';
import { INSTALL_MARKER_FILE, installMarkerHeartbeat, parseInstallMarker, shortInstallId } from '../../../packages/core/src/install-identity';
import {
  compareStateWithRecords, REBUILD_COPY_CHANGED_REFUSAL, REBUILD_INCOMPLETE_LIST_REFUSAL, REBUILD_NOT_LISTED_REFUSAL,
  REBUILD_READ_FAILED_REFUSAL, REBUILD_STATE_CHANGED_REFUSAL, rebuildNewerElsewhereRefusal, rebuildRefusal, recordsCopyLiveness,
  stateCheckDecision, type RebuildResult, type RecordsCopyEntry, type RecordsCopyListing, type RecordsCopyProblem,
  type RecordsCopyStateCheck,
} from '../../../packages/core/src/records-rebuild';
import {
  recordsCopyLeftByMove, recordsCopyMovedRefusal, STATE_MOVED_MARKER_FILE, type StateMovedMarker,
} from '../../../packages/core/src/state-location';
import { DATABASE_SCHEMA_VERSION } from '../../../packages/db/src/schema-version';
import {
  appendRebuildAudit, ENVIRONMENT_REBUILD_QUEUE, ensureRecordsRebuildQueues, existingEnvironmentIds, findRecordsTarget,
  labelledResources, RebuildRefusedError, rebuildContext, rebuildEnvironmentFromRecords, RECORDS_COPY_LIST_QUEUE,
  type EnvironmentRebuildJob, type RecordsBoss as PgBoss, type RecordsCopyListJob, type RecordsJobOutput, type RecordsTarget,
} from '../../../packages/db/src/records-rebuild';
import type { StructuralArtifactStore } from '@soldeck/gcp/structural-artifact-store';
import { InMemoryStructuralArtifactStore } from '@soldeck/gcp/fakes/structural-artifact-store';
import { RecordsBucketMissingError, type StateLocationResolver } from './state-location';

/*
 * The worker's side of "Records from another install" and "Rebuild this environment here"
 * (packages/core/src/records-rebuild.ts). It only reads Cloud Storage: it lists `soldeck/` in the
 * project's records buckets, reads `records.json` and `install.json` objects, and never writes,
 * moves or deletes anything there. The rebuild itself is a database transaction.
 */

export interface RecordsBucket {
  bucket: string;
  store: StructuralArtifactStore;
}

/**
 * The buckets to read for a project: its recorded (or existing) records bucket, this install's
 * legacy `SOLDECK_STATE_BUCKET` when set, and `<projectId>-soldeck-state` when it exists. Never
 * creates one. Throws when a bucket that exists cannot be read.
 */
export type RecordsBucketsFor = (target: RecordsTarget) => Promise<RecordsBucket[]>;

export interface RecordsRebuildWorkerOptions {
  bucketsFor: RecordsBucketsFor;
  /** This install's `SOLDECK_STATE_BUCKET`, when set. */
  legacyBucket?: string | null;
  now?: () => Date;
}

const ENVIRONMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STATE_FILE = 'default.tfstate';
const LOCK_FILE = 'default.tflock';

function storageMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : 'unknown error';
}

interface FoundCopy {
  bucket: RecordsBucket;
  key: string;
  generation: string;
  records: EnvironmentRecords;
  /** Cloud Storage's update time of the copy, else the time written into it. */
  copyAt: number;
  signs: { lockAt: string | null; heartbeatAt: string | null; objectUpdatedAt: (string | null)[] };
  state: RecordsCopyStateCheck;
}

/** An object's generation and update time; `stat` when the store has it, else `get`. */
async function statOf(store: StructuralArtifactStore, key: string): Promise<{ generation: string; updated: string | null } | null> {
  const result = store.stat ? await store.stat(key) : await store.get(key);
  if (result.kind === 'storage_error') throw result.error;
  return result.kind === 'ok' ? { generation: result.value.generation, updated: result.value.updated ?? null } : null;
}

/**
 * The state-move note beside a records copy (`moved.json`, core state-location.ts) when it covers
 * this generation of the copy: the copy was left behind by "Move state to this project" and is not
 * kept up to date. `files`: the folder's listed file names, or null to look anyway. Throws on a
 * storage error.
 */
export async function leftBehindByMove(store: StructuralArtifactStore, prefix: string, recordsGeneration: string,
  files: ReadonlySet<string> | null): Promise<StateMovedMarker | 'unreadable' | null> {
  if (files && !files.has(STATE_MOVED_MARKER_FILE)) return null;
  const note = await store.get(`${prefix}/${STATE_MOVED_MARKER_FILE}`);
  if (note.kind === 'storage_error') throw note.error;
  return recordsCopyLeftByMove(note.kind === 'ok' ? note.value.bytes : null, recordsGeneration);
}

/**
 * Reads one environment's state folder around its records copy: the install marker (heartbeat and
 * update time, only when it names the install that wrote the copy), the lock and the state (its
 * update time, and what it holds compared with the copy). Throws on a storage error.
 */
async function readAround(store: StructuralArtifactStore, prefix: string, files: ReadonlySet<string> | null,
  records: EnvironmentRecords, copyUpdated: string | null): Promise<Pick<FoundCopy, 'signs' | 'state'>> {
  const has = (file: string) => files === null || files.has(file);
  const signs: FoundCopy['signs'] = { lockAt: null, heartbeatAt: null, objectUpdatedAt: [copyUpdated] };
  if (has(INSTALL_MARKER_FILE)) {
    const marker = await store.get(`${prefix}/${INSTALL_MARKER_FILE}`);
    if (marker.kind === 'storage_error') throw marker.error;
    const parsed = marker.kind === 'ok' ? parseInstallMarker(marker.value.bytes) : null;
    if (marker.kind === 'ok' && parsed && parsed.installId === records.installId) {
      signs.heartbeatAt = installMarkerHeartbeat(marker.value.bytes);
      signs.objectUpdatedAt.push(marker.value.updated ?? null);
    }
  }
  if (has(LOCK_FILE)) {
    const lock = await statOf(store, `${prefix}/${LOCK_FILE}`);
    if (lock) signs.lockAt = lock.updated;
  }
  let state: { bytes: Buffer; generation: string } | null = null;
  if (has(STATE_FILE)) {
    const object = await store.get(`${prefix}/${STATE_FILE}`);
    if (object.kind === 'storage_error') throw object.error;
    if (object.kind === 'ok') {
      state = { bytes: object.value.bytes, generation: object.value.generation };
      // The state counts as a sign of the writing install only when the copy says it wrote it last.
      if (records.stateGeneration === object.value.generation) signs.objectUpdatedAt.push(object.value.updated ?? null);
    }
  }
  return { signs, state: compareStateWithRecords(state, records) };
}

/**
 * Reads every `soldeck/<org>/<env>/records.json` in one bucket. Copies of another project (a shared
 * legacy bucket holds every project's) are counted, never read further or listed. Throws on a storage error.
 */
async function readBucket(location: RecordsBucket, projectId: string, problems: RecordsCopyProblem[]): Promise<{
  found: FoundCopy[]; otherProject: number; moved: (RecordsCopyProblem & { environmentId: string })[];
}> {
  const listed = await location.store.list('soldeck/');
  if (listed.kind === 'storage_error') throw listed.error;
  const byPrefix = new Map<string, Set<string>>();
  for (const key of listed.value) {
    const parts = key.split('/');
    if (parts.length !== 4 || parts[0] !== 'soldeck' || !ENVIRONMENT_ID.test(parts[2])) continue;
    const prefix = parts.slice(0, 3).join('/');
    const files = byPrefix.get(prefix) ?? new Set<string>();
    files.add(parts[3]);
    byPrefix.set(prefix, files);
  }
  const found: FoundCopy[] = [];
  const moved: (RecordsCopyProblem & { environmentId: string })[] = [];
  let otherProject = 0;
  for (const [prefix, files] of [...byPrefix].sort(([a], [b]) => a.localeCompare(b))) {
    if (!files.has(ENVIRONMENT_RECORDS_FILE)) continue;
    const key = `${prefix}/${ENVIRONMENT_RECORDS_FILE}`;
    const object = await location.store.get(key);
    if (object.kind === 'storage_error') throw object.error;
    if (object.kind === 'not_found') continue;
    let records: EnvironmentRecords;
    try {
      records = parseEnvironmentRecords(object.value.bytes, { currentSchemaVersion: DATABASE_SCHEMA_VERSION });
    } catch (error) {
      if (!(error instanceof EnvironmentRecordsError)) console.error(`Reading records copy gs://${location.bucket}/${key} failed: ${storageMessage(error)}`);
      problems.push({ bucket: location.bucket, key, message: error instanceof EnvironmentRecordsError ? error.message : 'This records copy cannot be read.' });
      continue;
    }
    if (records.environment.project.projectId !== projectId) {
      otherProject += 1;
      continue;
    }
    if (`${records.environment.state.prefix}/${ENVIRONMENT_RECORDS_FILE}` !== key) {
      problems.push({ bucket: location.bucket, key, message: 'This records copy names another environment than the place it is in, so Soldeck does not use it.' });
      continue;
    }
    const left = await leftBehindByMove(location.store, prefix, object.value.generation, files);
    if (left) {
      // Named only when no other copy of the environment is offered and this database does not have it.
      moved.push({ bucket: location.bucket, key, message: recordsCopyMovedRefusal(left), environmentId: records.environment.id });
      continue;
    }
    const updated = object.value.updated ?? null;
    const around = await readAround(location.store, prefix, files, records, updated);
    const copyAt = Date.parse(updated ?? records.writtenAt);
    found.push({ bucket: location, key, generation: object.value.generation, records, copyAt: Number.isFinite(copyAt) ? copyAt : 0, ...around });
  }
  return { found, otherProject, moved };
}

/** Rebuild refusal and confirmation for one copy, from this database and the state next to it. */
async function decide(pool: Pool, organizationId: string, target: RecordsTarget, copy: FoundCopy) {
  const refusal = rebuildRefusal(copy.records, await rebuildContext(pool, organizationId, target, copy.records, copy.bucket.bucket));
  const state = stateCheckDecision(copy.state, copy.records);
  return { refusal: refusal ?? state.refusal, confirmation: refusal || state.refusal ? null : state.confirmation };
}

async function liveness(pool: Pool, organizationId: string, target: RecordsTarget, copy: FoundCopy, now: Date) {
  const labels = await labelledResources(pool, organizationId, target.id, copy.records.environment.id, copy.records.installId);
  return recordsCopyLiveness({ ...copy.signs, labelledCreatedAt: labels.createdAt, labelled: labels.seen }, now);
}

/** The list for one project: copies of environments this database does not have. */
export async function listRecordsCopies(
  pool: Pool, job: RecordsCopyListJob, options: RecordsRebuildWorkerOptions,
): Promise<RecordsJobOutput<RecordsCopyListing>> {
  const target = await findRecordsTarget(pool, job.organizationId, job.cloudTargetId);
  if (!target) return { status: 'refused', message: 'Project not found.' };
  const now = options.now?.() ?? new Date();
  const listing: RecordsCopyListing = {
    cloudTargetId: target.id, readAt: now.toISOString(), bucketsChecked: [], copies: [], problems: [], error: null, otherProjectCopies: 0,
  };
  let buckets: RecordsBucket[];
  try {
    buckets = await options.bucketsFor(target);
  } catch (error) {
    return { status: 'failed', message: `Soldeck could not find this project's records bucket: ${storageMessage(error)}` };
  }
  const found: FoundCopy[] = [];
  const moved: (RecordsCopyProblem & { environmentId: string })[] = [];
  for (const bucket of buckets) {
    try {
      const read = await readBucket(bucket, target.projectId, listing.problems);
      found.push(...read.found);
      moved.push(...read.moved);
      listing.otherProjectCopies += read.otherProject;
      listing.bucketsChecked.push(bucket.bucket);
    } catch (error) {
      console.error(`Reading records bucket gs://${bucket.bucket} failed: ${storageMessage(error)}`);
      listing.error = `Soldeck could not read gs://${bucket.bucket}, so this list may be incomplete: ${storageMessage(error)}`;
    }
  }
  const existing = await existingEnvironmentIds(pool, [...found.map(copy => copy.records.environment.id), ...moved.map(copy => copy.environmentId)]);
  for (const { environmentId, ...problem } of moved) {
    if (!existing.has(environmentId) && !found.some(copy => copy.records.environment.id === environmentId)) listing.problems.push(problem);
  }
  // Per environment, the newest copy wins; the others are named on it (a state move leaves its source).
  const byEnvironment = new Map<string, FoundCopy[]>();
  for (const copy of found) {
    if (existing.has(copy.records.environment.id)) continue;
    byEnvironment.set(copy.records.environment.id, [...byEnvironment.get(copy.records.environment.id) ?? [], copy]);
  }
  for (const copies of byEnvironment.values()) {
    copies.sort((a, b) => b.copyAt - a.copyAt);
    const [copy, ...older] = copies;
    const { records } = copy;
    const decided = await decide(pool, job.organizationId, target, copy);
    const refusal = decided.refusal ?? (listing.error ? REBUILD_INCOMPLETE_LIST_REFUSAL : null);
    const entry: RecordsCopyEntry = {
      bucket: copy.bucket.bucket, key: copy.key, generation: copy.generation,
      applicationId: records.application.id, applicationName: records.application.name,
      environmentId: records.environment.id, environmentName: records.environment.name, region: records.environment.region,
      resourceCount: records.resources.length, installId: records.installId, installShortId: shortInstallId(records.installId),
      writtenAt: records.writtenAt, stateFound: copy.state.found, state: copy.state,
      alsoIn: [...new Set(older.map(other => other.bucket.bucket))],
      live: await liveness(pool, job.organizationId, target, copy, now), refusal, confirmation: refusal ? null : decided.confirmation,
    };
    listing.copies.push(entry);
  }
  listing.copies.sort((a, b) => a.applicationName.localeCompare(b.applicationName) || a.environmentName.localeCompare(b.environmentName));
  return { status: 'succeeded', result: listing };
}

/** Reads the chosen copy again (the generation the user saw) and rebuilds it. */
export async function rebuildFromRecordsCopy(
  pool: Pool, job: EnvironmentRebuildJob, options: RecordsRebuildWorkerOptions,
): Promise<RecordsJobOutput<RebuildResult>> {
  const audit = { organizationId: job.organizationId, cloudTargetId: job.cloudTargetId, actor: job.actor };
  const refused = async (message: string): Promise<RecordsJobOutput<RebuildResult>> => {
    await appendRebuildAudit(pool, { ...audit, step: 'refused', outcome: 'refused',
      details: { bucket: job.bucket, key: job.key, generation: job.generation, reason: message } });
    return { status: 'refused', message };
  };
  const target = await findRecordsTarget(pool, job.organizationId, job.cloudTargetId);
  if (!target) return refused('Project not found.');
  let copy: FoundCopy;
  try {
    const buckets = await options.bucketsFor(target);
    const location = buckets.find(bucket => bucket.bucket === job.bucket);
    if (!location) return refused(REBUILD_NOT_LISTED_REFUSAL);
    const object = await location.store.get(job.key);
    if (object.kind === 'storage_error') throw object.error;
    if (object.kind === 'not_found' || object.value.generation !== job.generation) return refused(REBUILD_COPY_CHANGED_REFUSAL);
    let records: EnvironmentRecords;
    try {
      records = parseEnvironmentRecords(object.value.bytes, { currentSchemaVersion: DATABASE_SCHEMA_VERSION });
    } catch (error) {
      if (error instanceof EnvironmentRecordsError) return refused(error.message);
      throw error;
    }
    const prefix = records.environment.state.prefix;
    const left = await leftBehindByMove(location.store, prefix, job.generation, null);
    if (left) return refused(recordsCopyMovedRefusal(left));
    const updated = object.value.updated ?? null;
    const copyAt = Date.parse(updated ?? records.writtenAt);
    copy = { bucket: location, key: job.key, generation: job.generation, records, copyAt: Number.isFinite(copyAt) ? copyAt : 0,
      ...await readAround(location.store, prefix, null, records, updated) };
    // Every other bucket of the project must be readable and hold no newer copy of this environment.
    for (const other of buckets) {
      if (other.bucket === location.bucket) continue;
      const elsewhere = await statOf(other.store, job.key);
      const at = elsewhere?.updated ? Date.parse(elsewhere.updated) : Number.NaN;
      if (elsewhere && Number.isFinite(at) && at > copy.copyAt) return refused(rebuildNewerElsewhereRefusal(other.bucket));
    }
  } catch (error) {
    console.error(`Reading the records copy gs://${job.bucket}/${job.key} for a rebuild failed: ${storageMessage(error)}`);
    return refused(REBUILD_READ_FAILED_REFUSAL);
  }
  const decided = await decide(pool, job.organizationId, target, copy);
  if (decided.refusal) {
    // Rules of this database are checked again inside the rebuild's transaction; the state's are final here.
    const stateRefusal = stateCheckDecision(copy.state, copy.records).refusal;
    if (stateRefusal) return refused(stateRefusal);
  }
  if (decided.confirmation && job.confirmStateChanged !== true) return refused(REBUILD_STATE_CHANGED_REFUSAL);
  const live = await liveness(pool, job.organizationId, target, copy, options.now?.() ?? new Date());
  try {
    const result = await rebuildEnvironmentFromRecords(pool, {
      organizationId: job.organizationId, cloudTargetId: target.id, actor: job.actor, records: copy.records,
      source: { bucket: job.bucket, key: job.key, generation: job.generation }, live, legacyBucket: options.legacyBucket ?? null,
      state: copy.state,
    });
    return { status: 'succeeded', result };
  } catch (error) {
    // Already recorded in Activity as refused.
    if (error instanceof RebuildRefusedError) return { status: 'refused', message: error.message };
    throw error;
  }
}

/** Registers both queues. A failure is the job's answer, never a crash of the worker. */
export async function runRecordsRebuildWorker(pool: Pool, boss: PgBoss, options: RecordsRebuildWorkerOptions): Promise<void> {
  await ensureRecordsRebuildQueues(boss);
  await boss.work<RecordsCopyListJob>(RECORDS_COPY_LIST_QUEUE, { pollingIntervalSeconds: 1 }, async ([job]) => {
    try {
      return await listRecordsCopies(pool, job.data, options);
    } catch (error) {
      console.error(`Reading records copies failed: ${error instanceof Error && error.stack ? error.stack : storageMessage(error)}`);
      return { status: 'failed', message: 'Soldeck could not read the records copies. Try again.' };
    }
  });
  await boss.work<EnvironmentRebuildJob>(ENVIRONMENT_REBUILD_QUEUE, { pollingIntervalSeconds: 1 }, async ([job]) => {
    try {
      return await rebuildFromRecordsCopy(pool, job.data, options);
    } catch (error) {
      console.error(`Rebuilding an environment failed: ${error instanceof Error && error.stack ? error.stack : storageMessage(error)}`);
      await appendRebuildAudit(pool, { organizationId: job.data.organizationId, cloudTargetId: job.data.cloudTargetId, actor: job.data.actor,
        step: 'refused', outcome: 'failed', details: { bucket: job.data.bucket, key: job.data.key, reason: 'Rebuild failed; nothing was rebuilt.' } })
        .catch(() => {});
      return { status: 'failed', message: 'The rebuild failed and nothing was rebuilt. Try again.' };
    }
  });
}

/**
 * The real buckets for a project, as the claim check reads them: the resolved records bucket
 * (found, never created), the legacy shared bucket, and `<projectId>-soldeck-state` when it exists.
 */
export function gcsRecordsBucketsFor(options: {
  resolve: (target: RecordsTarget) => Promise<RecordsBucket | null>;
  legacy?: RecordsBucket | null;
  conventional?: (projectId: string) => RecordsBucket;
}): RecordsBucketsFor {
  return async target => {
    const buckets: RecordsBucket[] = [];
    const located = await options.resolve(target);
    if (located) buckets.push(located);
    if (options.legacy && !buckets.some(bucket => bucket.bucket === options.legacy!.bucket)) buckets.push(options.legacy);
    const conventional = options.conventional?.(target.projectId);
    if (conventional && !buckets.some(bucket => bucket.bucket === conventional.bucket)) {
      const listed = await conventional.store.list('soldeck/');
      const missing = listed.kind === 'storage_error' &&
        /HTTP 404\b/.test(`${listed.error.message} ${String((listed.error as { cause?: unknown }).cause ?? '')}`);
      if (!missing) buckets.push(conventional);
    }
    return buckets;
  };
}

/**
 * The worker's options from what main.ts already has: the shared resolver (asked with
 * `create: false`, so no bucket is ever created here), the legacy bucket and a store per bucket.
 * Fake cloud: one empty in-memory bucket.
 */
export function recordsRebuildOptions(options: {
  useFake: boolean;
  stateLocation: StateLocationResolver;
  legacyBucket: string | null;
  storeFor: (bucket: string) => StructuralArtifactStore;
}): RecordsRebuildWorkerOptions {
  if (options.useFake) {
    const fake = { bucket: 'fake-state-bucket', store: new InMemoryStructuralArtifactStore() };
    return { bucketsFor: async () => [fake], legacyBucket: null };
  }
  const legacy = options.legacyBucket ? { bucket: options.legacyBucket, store: options.storeFor(options.legacyBucket) } : null;
  return {
    legacyBucket: options.legacyBucket,
    bucketsFor: gcsRecordsBucketsFor({
      resolve: async target => {
        try {
          const located = await options.stateLocation({ organizationId: target.organizationId, projectId: target.projectId, cloudTargetId: target.id },
            { create: false });
          return { bucket: located.bucket, store: located.store };
        } catch (error) {
          if (error instanceof RecordsBucketMissingError) return null;
          throw error;
        }
      },
      legacy,
      conventional: projectId => ({ bucket: `${projectId}-soldeck-state`, store: options.storeFor(`${projectId}-soldeck-state`) }),
    }),
  };
}
