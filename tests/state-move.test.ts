import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createStateLocationResolver } from '../apps/worker/src/state-location';
import type { StructuralArtifactStore } from '../packages/gcp/src/structural-artifact-store';
import { classifySystemResource, StateLocationError, StateLocationRequestError, type ActorContext, type StateObjectMetadata, type StateStoragePort, EnvironmentLockedError } from '../packages/core/src';
import { parseStateMovedMarker, STATE_MOVED_MARKER_FILE } from '../packages/core/src/state-location';
import { applications, DEFAULT_ORGANIZATION_ID } from '../packages/db/src';
import { assertOwnershipEnvironmentAvailable } from '../packages/db/src/ownership-reservations';
import {
  backfillLegacyStateBuckets, findTargetStateRow, runStateMoveOperation, stateLocations, systemResourceConfig,
} from '../packages/db/src/state-location';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

let harness: Awaited<ReturnType<typeof createHarness>>;
const org = DEFAULT_ORGANIZATION_ID;
const admin: ActorContext = { actor: 'state-admin', organizationId: org };
const operator: ActorContext = { actor: 'state-operator', organizationId: org };
const LEGACY = 'shared-legacy-state';

beforeAll(async () => { harness = await createHarness(); });
afterAll(async () => { await harness?.close(); });

async function target(suffix: string, legacy: string | null = LEGACY) {
  const projectId = `state-${suffix}-${randomUUID().slice(0, 6)}`;
  const registered = await harness.targets.register({ projectId, displayName: projectId, defaultRegion: 'europe-west1' });
  if (legacy) {
    await harness.pool.query(`UPDATE cloud_targets SET state_bucket = $2, state_bucket_source = 'legacy' WHERE id = $1`,
      [registered.id, legacy]);
  }
  const apps = applications(harness.pool, org);
  const app = await apps.createApplication({ name: `app-${suffix}-${randomUUID().slice(0, 4)}` });
  const environment = await apps.createEnvironment(app.id, { name: `env-${suffix}`, cloudTargetId: registered.id, protectionTier: 'standard' });
  return { id: registered.id, projectId, environmentId: environment.id };
}

/**
 * In-memory Cloud Storage: generations, checksums and a record of everything done. No delete method.
 * `writeMovedMarker` answers like a media upload (`uploadType=media`) with `ifGenerationMatch`: a new
 * generation on success, a refusal (412 Precondition Failed) when the object's generation differs.
 */
class FakeStateStorage implements StateStoragePort {
  readonly buckets = new Map<string, Map<string, StateObjectMetadata>>();
  readonly contents = new Map<string, string>();
  readonly ensured: string[] = [];
  readonly copies: string[] = [];
  readonly notes: string[] = [];
  corrupt = new Set<string>();
  /** Names whose note upload fails (as Cloud Storage answering 403 or 503 would). */
  refuseNotes = new Set<string>();
  private generation = 100;

  put(bucket: string, name: string, content: string) {
    const objects = this.buckets.get(bucket) ?? new Map();
    this.buckets.set(bucket, objects);
    objects.set(name, {
      name, generation: String(++this.generation), size: String(content.length),
      crc32c: `crc-${content}`, md5Hash: `md5-${content}`,
    });
  }

  async ensureProjectBucket({ projectId }: { projectId: string }) {
    const bucket = `${projectId}-soldeck-state`;
    this.ensured.push(bucket);
    if (!this.buckets.has(bucket)) this.buckets.set(bucket, new Map());
    return { bucket };
  }

  async listObjects(bucket: string, prefix: string) {
    return [...(this.buckets.get(bucket)?.values() ?? [])].filter(object => object.name.startsWith(prefix)).map(object => ({ ...object }));
  }

  async readObject(bucket: string, name: string) {
    const object = this.buckets.get(bucket)?.get(name);
    return object ? { ...object } : null;
  }

  async copyObject(sourceBucket: string, source: StateObjectMetadata, destinationBucket: string) {
    const original = this.buckets.get(sourceBucket)?.get(source.name);
    if (!original || original.generation !== source.generation) throw new Error('precondition failed');
    this.copies.push(source.name);
    const copy = { ...original, generation: String(++this.generation) };
    if (this.corrupt.has(source.name)) copy.crc32c = 'damaged';
    this.buckets.get(destinationBucket)!.set(source.name, copy);
    return { ...copy };
  }

  async writeMovedMarker(bucket: string, name: string, bytes: Buffer, ifGenerationMatch: string) {
    if (this.refuseNotes.has(name)) throw new Error('HTTP 403 Forbidden');
    const current = this.buckets.get(bucket)?.get(name);
    if ((current?.generation ?? '0') !== ifGenerationMatch) throw new Error('HTTP 412 Precondition Failed');
    this.notes.push(name);
    this.put(bucket, name, bytes.toString('utf8'));
    this.contents.set(`${bucket}/${name}`, bytes.toString('utf8'));
    return { ...this.buckets.get(bucket)!.get(name)! };
  }

  /** Every object but the move's notes. */
  originals(bucket: string) {
    return JSON.stringify([...(this.buckets.get(bucket)?.entries() ?? [])].filter(([name]) => !name.endsWith(`/${STATE_MOVED_MARKER_FILE}`)));
  }

  snapshot(bucket: string) {
    return JSON.stringify([...(this.buckets.get(bucket)?.entries() ?? [])]);
  }
}

const noEnqueue = vi.fn(async () => {});
const service = (actor: ActorContext = admin) => stateLocations(harness.pool, harness.boss, actor, noEnqueue);

/** Claims the queued move as the worker would and runs it. */
async function runMove(targetId: string, port: StateStoragePort) {
  const leaseToken = randomUUID();
  const { rows: [operation] } = await harness.pool.query(`UPDATE operations SET status = 'running', worker_lease_token = $2,
      worker_lease_expires_at = clock_timestamp() + interval '120 seconds'
    WHERE cloud_target_id = $1 AND operation_type = 'state_bucket_move' AND status = 'queued'
    RETURNING organization_id AS "organizationId", id, cloud_target_id AS "cloudTargetId", operation_type AS "operationType", parameters`,
  [targetId, leaseToken]);
  expect(operation).toBeDefined();
  await runStateMoveOperation(harness.pool, port, operation as Parameters<typeof runStateMoveOperation>[2], leaseToken);
  const { rows: [after] } = await harness.pool.query('SELECT status, error_message AS "errorMessage", result FROM operations WHERE id = $1',
    [operation.id]);
  return after as { status: string; errorMessage: string | null; result: Record<string, unknown> };
}

/** `records`: also the install marker and the records copy beside the state. */
function seedLegacy(port: FakeStateStorage, environmentId: string, projectId: string, options: { records?: boolean } = {}) {
  const state = `soldeck/${org}/${environmentId}/default.tfstate`;
  const plan = `soldeck-artifacts/plans/${org}/${environmentId}/${projectId}/change/plan/manifest.json`;
  const ledger = `soldeck-artifacts/iam-ledger/${org}/${environmentId}/${projectId}.json`;
  port.put(LEGACY, state, 'state-v1');
  port.put(LEGACY, plan, 'manifest');
  port.put(LEGACY, ledger, 'ledger');
  // Another project's state in the shared bucket is never touched.
  port.put(LEGACY, `soldeck/${org}/${randomUUID()}/default.tfstate`, 'other');
  if (!options.records) return [state, plan, ledger];
  const marker = `soldeck/${org}/${environmentId}/install.json`;
  const records = `soldeck/${org}/${environmentId}/records.json`;
  port.put(LEGACY, marker, 'marker');
  port.put(LEGACY, records, 'records');
  return [state, plan, ledger, marker, records];
}

describe('state location resolver', () => {
  const store = {} as StructuralArtifactStore;

  it('uses a recorded location and never creates a bucket', async () => {
    const { id, projectId } = await target('recorded', 'recorded-bucket');
    const ensureBucket = vi.fn();
    const resolve = createStateLocationResolver({ pool: harness.pool, ensureBucket, storeFor: () => store });
    await expect(resolve({ organizationId: org, projectId, cloudTargetId: id }))
      .resolves.toMatchObject({ bucket: 'recorded-bucket', source: 'legacy' });
    expect(ensureBucket).not.toHaveBeenCalled();
  });

  it('creates the project bucket only when nothing is recorded, then reuses the record', async () => {
    const { id, projectId } = await target('ensure', null);
    const ensureBucket = vi.fn(async ({ projectId: project }: { projectId: string }) => ({ bucket: `${project}-soldeck-state` }));
    const storeFor = vi.fn(() => store);
    const resolve = createStateLocationResolver({ pool: harness.pool, ensureBucket, storeFor });
    const [first, second] = await Promise.all([
      resolve({ organizationId: org, projectId, cloudTargetId: id }), resolve({ organizationId: org, projectId, cloudTargetId: id }),
    ]);
    expect(first).toMatchObject({ bucket: `${projectId}-soldeck-state`, source: 'project' });
    expect(second.bucket).toBe(first.bucket);
    await resolve({ organizationId: org, projectId, cloudTargetId: id });
    expect(ensureBucket).toHaveBeenCalledTimes(1);
    expect(ensureBucket).toHaveBeenCalledWith({ projectId, region: 'europe-west1' }, undefined);
    expect(storeFor).toHaveBeenCalledTimes(1);
  });

  it('does not wait for the change that holds the project row: uses the bucket at once and records it afterwards', async () => {
    // A running change keeps the project row locked (FOR SHARE OF ct) while it asks for the location.
    // Recording the location must not wait for that change, or the first change in a project hangs forever.
    const { id, projectId } = await target('locked', null);
    const ensureBucket = vi.fn(async ({ projectId: project }: { projectId: string }) => ({ bucket: `${project}-soldeck-state`, created: true }));
    const resolve = createStateLocationResolver({
      pool: harness.pool, ensureBucket, storeFor: () => store, recordLockTimeoutMs: 200, recordRetryMs: 50,
    });
    const change = await harness.pool.connect();
    try {
      await change.query('BEGIN');
      await change.query('SELECT 1 FROM cloud_targets WHERE id = $1 FOR SHARE', [id]);
      const started = Date.now();
      const first = await resolve({ organizationId: org, projectId, cloudTargetId: id });
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(first).toMatchObject({ bucket: `${projectId}-soldeck-state`, source: 'project' });
      expect(first.createdNote).toContain(`${projectId}-soldeck-state`);
      // Still locked: the same bucket again, without asking Google a second time, and nothing written yet.
      const again = await resolve({ organizationId: org, projectId, cloudTargetId: id });
      expect(again.bucket).toBe(first.bucket);
      expect(again.createdNote).toBeUndefined();
      expect(ensureBucket).toHaveBeenCalledTimes(1);
      expect((await findTargetStateRow(harness.pool, org, id))!.bucket).toBeNull();
      await change.query('COMMIT');
    } finally {
      await change.query('ROLLBACK').catch(() => undefined);
      change.release();
    }
    // The change finished: the put-off write lands by itself.
    await vi.waitFor(async () => {
      expect(await findTargetStateRow(harness.pool, org, id)).toMatchObject({ bucket: `${projectId}-soldeck-state`, source: 'project' });
    }, { timeout: WAIT_TIME_MS, interval: 50 });
    await expect(resolve({ organizationId: org, projectId, cloudTargetId: id }))
      .resolves.toMatchObject({ bucket: `${projectId}-soldeck-state`, source: 'project' });
    expect(ensureBucket).toHaveBeenCalledTimes(1);
  });

  it('a failed bucket creation is reported at once while the project row is locked', async () => {
    const { id, projectId } = await target('locked-fail', null);
    const resolve = createStateLocationResolver({
      pool: harness.pool, storeFor: () => store, recordLockTimeoutMs: 200, recordRetryMs: 50,
      ensureBucket: async () => { throw new Error('Google said no.'); },
    });
    const change = await harness.pool.connect();
    try {
      await change.query('BEGIN');
      await change.query('SELECT 1 FROM cloud_targets WHERE id = $1 FOR SHARE', [id]);
      const started = Date.now();
      await expect(resolve({ organizationId: org, projectId, cloudTargetId: id })).rejects.toThrow(/Google said no/);
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      await change.query('ROLLBACK').catch(() => undefined);
      change.release();
    }
  });

  it('tells the store when the project bucket access was granted, so writes can ride out IAM propagation', async () => {
    const expectAccessPropagation = vi.fn();
    const watching = { expectAccessPropagation } as unknown as StructuralArtifactStore;
    const fresh = await target('grant', null);
    const resolve = createStateLocationResolver({
      pool: harness.pool, storeFor: () => watching,
      ensureBucket: async ({ projectId: project }) => ({ bucket: `${project}-soldeck-state` }),
    });
    const before = Date.now();
    await resolve({ organizationId: org, projectId: fresh.projectId, cloudTargetId: fresh.id });
    expect(expectAccessPropagation).toHaveBeenCalledTimes(1);
    expect(expectAccessPropagation.mock.calls[0][0]).toBeGreaterThanOrEqual(before);
    // Later lookups (or another worker) use the recorded time.
    await resolve({ organizationId: org, projectId: fresh.projectId, cloudTargetId: fresh.id });
    const { ensuredAtMs } = (await findTargetStateRow(harness.pool, org, fresh.id))!;
    expect(expectAccessPropagation).toHaveBeenLastCalledWith(ensuredAtMs);

    expectAccessPropagation.mockClear();
    const legacy = await target('grant-legacy', 'legacy-bucket-grant');
    await resolve({ organizationId: org, projectId: legacy.projectId, cloudTargetId: legacy.id });
    expect(expectAccessPropagation).not.toHaveBeenCalled();
  });

  it('creates the bucket lazily, as part of a change, and returns and logs the plain note only when it created it', async () => {
    const { id, projectId } = await target('lazy-note', null);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const resolve = createStateLocationResolver({
        pool: harness.pool, storeFor: () => store,
        ensureBucket: async ({ projectId: project }) => ({ bucket: `${project}-soldeck-state`, created: true }),
      });
      const first = await resolve({ organizationId: org, projectId, cloudTargetId: id });
      const note = `Soldeck created the bucket ${projectId}-soldeck-state in ${projectId} to keep its record of what it creates. It is private.`;
      expect(first.createdNote).toBe(note);
      expect(log).toHaveBeenCalledWith(note);
      // Recorded now: later changes reuse it and show no note.
      const second = await resolve({ organizationId: org, projectId, cloudTargetId: id });
      expect(second.createdNote).toBeUndefined();

      const existing = await target('lazy-reused', null);
      const reuse = createStateLocationResolver({
        pool: harness.pool, storeFor: () => store,
        ensureBucket: async ({ projectId: project }) => ({ bucket: `${project}-soldeck-state`, created: false }),
      });
      expect((await reuse({ organizationId: org, projectId: existing.projectId, cloudTargetId: existing.id })).createdNote).toBeUndefined();
    } finally {
      log.mockRestore();
    }
  });

  it('records a plain diagnostic when the bucket cannot be created', async () => {
    const { id, projectId } = await target('denied', null);
    const resolve = createStateLocationResolver({
      pool: harness.pool, storeFor: () => store,
      ensureBucket: async () => { throw new StateLocationError('permission_denied', 'Grant Soldeck storage access.'); },
    });
    await expect(resolve({ organizationId: org, projectId, cloudTargetId: id })).rejects.toThrow('not created yet');
    const location = await service(operator).get(id);
    expect(location).toMatchObject({ bucket: null, source: null, error: { code: 'permission_denied', message: 'Grant Soldeck storage access.' } });
  });

  it('marks the backfill done on the first start even when no project is connected yet', async () => {
    const fresh = await createHarness();
    try {
      await expect(backfillLegacyStateBuckets(fresh.pool, 'shared-bucket')).resolves.toBe(0);
      const { rows } = await fresh.pool.query(`SELECT organization_id AS "organizationId", details FROM audit_log
        WHERE action = 'state_bucket_legacy_backfill'`);
      expect(rows).toEqual([{ organizationId: org, details: expect.objectContaining({ bucket: 'shared-bucket', projects: 0 }) }]);

      const projectId = `fresh-${randomUUID().slice(0, 6)}`;
      const registered = await fresh.targets.register({ projectId, displayName: projectId, defaultRegion: 'europe-west1' });
      await expect(backfillLegacyStateBuckets(fresh.pool, 'shared-bucket')).resolves.toBe(0);
      expect(await findTargetStateRow(fresh.pool, org, registered.id)).toMatchObject({ bucket: null, source: null });
      expect((await fresh.pool.query(`SELECT 1 FROM audit_log WHERE action = 'state_bucket_legacy_backfill'`)).rowCount).toBe(1);
    } finally {
      await fresh.close();
    }
  });

  it('backfills existing unrecorded targets as legacy once, never overwrites a recorded one, and leaves later targets alone', async () => {
    const recorded = await target('bf-recorded', 'already-here');
    const empty = await target('bf-empty', null);
    await expect(backfillLegacyStateBuckets(harness.pool, null)).resolves.toBe(0);
    await expect(backfillLegacyStateBuckets(harness.pool, 'backfill-bucket')).resolves.toBeGreaterThan(0);
    expect(await findTargetStateRow(harness.pool, org, recorded.id)).toMatchObject({ bucket: 'already-here', source: 'legacy' });
    expect(await findTargetStateRow(harness.pool, org, empty.id)).toMatchObject({ bucket: 'backfill-bucket', source: 'legacy' });
    const { rows: marker } = await harness.pool.query(`SELECT details FROM audit_log WHERE action = 'state_bucket_legacy_backfill'`);
    expect(marker).toEqual(expect.arrayContaining([{ details: expect.objectContaining({ bucket: 'backfill-bucket' }) }]));

    // A target connected after the backfill is not put on the shared bucket, even across worker restarts.
    const later = await target('bf-later', null);
    await expect(backfillLegacyStateBuckets(harness.pool, 'backfill-bucket')).resolves.toBe(0);
    await expect(backfillLegacyStateBuckets(harness.pool, 'other-bucket')).resolves.toBe(0);
    expect(await findTargetStateRow(harness.pool, org, later.id)).toMatchObject({ bucket: null, source: null });
  });

  it('a newly connected target gets its own bucket while SOLDECK_STATE_BUCKET is set; legacy targets stay legacy', async () => {
    // Worker startup with the override set, then a project connected afterwards.
    await backfillLegacyStateBuckets(harness.pool, LEGACY);
    const existing = await target('new-existing', LEGACY);
    const projectId = `state-new-${randomUUID().slice(0, 6)}`;
    const port = new FakeStateStorage();
    const resolve = createStateLocationResolver({
      pool: harness.pool, ensureBucket: project => port.ensureProjectBucket(project), storeFor: () => store,
    });
    const registered = await harness.targets.register({ projectId, displayName: projectId, defaultRegion: 'europe-west1' });
    // What the worker's `ensureStateLocation` does after the first healthy check (wired in main.ts; see below).
    await expect(resolve({ organizationId: org, projectId, cloudTargetId: registered.id }))
      .resolves.toMatchObject({ bucket: `${projectId}-soldeck-state`, source: 'project' });
    expect(await findTargetStateRow(harness.pool, org, registered.id)).toMatchObject({ bucket: `${projectId}-soldeck-state`, source: 'project' });
    expect(port.ensured).toEqual([`${projectId}-soldeck-state`]);

    // A target already on the shared bucket is never given a bucket of its own.
    await expect(resolve({ organizationId: org, projectId: existing.projectId, cloudTargetId: existing.id }))
      .resolves.toMatchObject({ bucket: LEGACY, source: 'legacy' });
    await backfillLegacyStateBuckets(harness.pool, LEGACY);
    expect(port.ensured).toEqual([`${projectId}-soldeck-state`]);
    expect(await findTargetStateRow(harness.pool, org, existing.id)).toMatchObject({ bucket: LEGACY, source: 'legacy' });
  });

  it('lists every recorded bucket by exact name for system resource protection', async () => {
    const config = await systemResourceConfig(harness.pool, { hiddenCloudTargetIds: null, env: {} });
    expect(config.stateBuckets).toEqual(expect.arrayContaining(['already-here', 'backfill-bucket']));
  });
});

describe('Move state to this project', () => {
  it('any signed-in account may move (no Soldeck role), and it needs a legacy location', async () => {
    const legacy = await target('admin');
    // The former "operator" role moves like anyone else; a generic client's confirmOverrides is ignored.
    await expect(service(operator).requestMove(legacy.id, { requestId: randomUUID(), confirmOverrides: [] }))
      .resolves.toMatchObject({ source: 'legacy', move: { status: 'queued' } });
    const { rows: [queued] } = await harness.pool.query(`SELECT requested_by, requested_role, parameters FROM operations
      WHERE cloud_target_id = $1 AND operation_type = 'state_bucket_move'`, [legacy.id]);
    expect(queued).toMatchObject({ requested_by: operator.actor, requested_role: null, parameters: { authorization: { actor: operator.actor } } });
    expect(queued.parameters.authorization).not.toHaveProperty('role');
    expect(await service().get(legacy.id)).not.toHaveProperty('capabilityGroup');
    const own = await target('own', null);
    await harness.pool.query(`UPDATE cloud_targets SET state_bucket = 'own-bucket', state_bucket_source = 'project' WHERE id = $1`, [own.id]);
    await expect(service().requestMove(own.id, { requestId: randomUUID() })).rejects.toMatchObject({ code: 'not_legacy' });
    await expect(service().requestMove(legacy.id, { requestId: 'nope' })).rejects.toBeInstanceOf(StateLocationRequestError);
  });

  it('copies and verifies every object, switches the pointer, and deletes or changes nothing in the shared bucket', async () => {
    const { id, projectId, environmentId } = await target('success');
    const port = new FakeStateStorage();
    const keys = seedLegacy(port, environmentId, projectId);
    const before = port.snapshot(LEGACY);
    const requestId = randomUUID();
    await expect(service().requestMove(id, { requestId })).resolves.toMatchObject({ source: 'legacy', move: { status: 'queued' } });
    // The same request is idempotent.
    await expect(service().requestMove(id, { requestId })).resolves.toMatchObject({ move: { status: 'queued' } });

    const result = await runMove(id, port);
    expect(result).toMatchObject({ status: 'succeeded', errorMessage: null, result: { copied: 3, total: 3 } });
    expect(port.copies.sort()).toEqual([...keys].sort());
    expect(port.snapshot(LEGACY)).toBe(before);
    const location = await service().get(id);
    expect(location).toMatchObject({
      bucket: `${projectId}-soldeck-state`, source: 'project', previousBucket: LEGACY, move: { status: 'succeeded' },
    });
    expect(location.movedAt).toBeTruthy();
    const { rows: audit } = await harness.pool.query(`SELECT outcome FROM audit_log WHERE cloud_target_id = $1 AND action = 'state_bucket_move'
      ORDER BY id`, [id]);
    expect(audit.map(row => row.outcome)).toEqual(['requested', 'succeeded']);
    // The previous bucket stays protected as a Soldeck system resource, described as the previous
    // location (kept) unless another project still keeps its state there.
    const config = await systemResourceConfig(harness.pool, { hiddenCloudTargetIds: null, env: {} });
    expect(config.stateBuckets).toEqual(expect.arrayContaining([`${projectId}-soldeck-state`]));
    expect(classifySystemResource({ projectId, kind: 'bucket', name: `${projectId}-soldeck-state` }, config))
      .toMatchObject({ role: 'state_bucket' });
    const previous = classifySystemResource({ projectId, kind: 'bucket', name: LEGACY }, config);
    if (config.stateBuckets?.includes(LEGACY)) {
      expect(previous).toMatchObject({ role: 'state_bucket', reason: expect.stringMatching(/^Soldeck's records for this project moved to /) });
      expect(config.movedStateBuckets?.[projectId]).toEqual({ from: LEGACY, to: `${projectId}-soldeck-state` });
    } else {
      expect(previous).toMatchObject({
        role: 'former_state_bucket', label: 'Previous records location (kept)',
        reason: `Soldeck kept its records in this bucket before it moved them to ${projectId}-soldeck-state. It keeps a copy, and Soldeck no longer writes here. Soldeck will not delete it.`,
      });
    }
  });

  it('leaves a note beside the records copy it moved away from, in the same step as the switch; a note that fails undoes the switch', async () => {
    const { id, projectId, environmentId } = await target('note');
    const port = new FakeStateStorage();
    const keys = seedLegacy(port, environmentId, projectId, { records: true });
    const records = keys.at(-1)!;
    const noteKey = `soldeck/${org}/${environmentId}/${STATE_MOVED_MARKER_FILE}`;
    const before = port.snapshot(LEGACY);
    const recordsGeneration = port.buckets.get(LEGACY)!.get(records)!.generation;

    // The note cannot be written: nothing is switched, and the message says what was added.
    port.refuseNotes.add(noteKey);
    await service().requestMove(id, { requestId: randomUUID() });
    const refused = await runMove(id, port);
    expect(refused.status).toBe('failed');
    expect(refused.errorMessage).toContain(`could not leave the note that ${records} was moved`);
    expect(refused.errorMessage).toContain(`nothing in gs://${LEGACY} was changed or deleted`);
    expect(await findTargetStateRow(harness.pool, org, id)).toMatchObject({ bucket: LEGACY, source: 'legacy', previousBucket: null });
    expect(port.snapshot(LEGACY)).toBe(before);

    // Written: the originals are as they were, the install marker and the copy included; one note was added.
    port.refuseNotes.clear();
    await service().requestMove(id, { requestId: randomUUID() });
    const moved = await runMove(id, port);
    expect(moved).toMatchObject({ status: 'succeeded', result: { total: 5, movedNotes: 1 } });
    expect(port.originals(LEGACY)).toBe(before);
    expect(port.notes).toEqual([noteKey]);
    expect(parseStateMovedMarker(port.contents.get(`${LEGACY}/${noteKey}`)!)).toMatchObject({
      environmentId, movedTo: `${projectId}-soldeck-state`, recordsGeneration,
    });
    // The note stays in the shared bucket only: it is not state, and is never copied.
    expect(port.buckets.get(`${projectId}-soldeck-state`)!.has(noteKey)).toBe(false);
    expect(await findTargetStateRow(harness.pool, org, id)).toMatchObject({ source: 'project', previousBucket: LEGACY });
  });

  it('a note left by an attempt whose switch was not kept is not copied, and the next move replaces it', async () => {
    const { id, projectId, environmentId } = await target('note-again');
    const port = new FakeStateStorage();
    const keys = seedLegacy(port, environmentId, projectId, { records: true });
    const noteKey = `soldeck/${org}/${environmentId}/${STATE_MOVED_MARKER_FILE}`;
    // An earlier attempt wrote the note, then lost its database connection before the switch was kept.
    await port.writeMovedMarker(LEGACY, noteKey, Buffer.from('{"kind":"soldeck-state-moved"}'), '0');
    // Since then the records copy was written again in the shared bucket.
    port.put(LEGACY, keys.at(-1)!, 'records-v2');
    await service().requestMove(id, { requestId: randomUUID() });
    const moved = await runMove(id, port);
    expect(moved).toMatchObject({ status: 'succeeded', result: { total: 5, copied: 5, movedNotes: 1 } });
    expect(port.copies).not.toContain(noteKey);
    expect(parseStateMovedMarker(port.contents.get(`${LEGACY}/${noteKey}`)!)?.recordsGeneration)
      .toBe(port.buckets.get(LEGACY)!.get(keys.at(-1)!)!.generation);
  });

  it('a checksum mismatch aborts without switching and leaves the shared bucket untouched', async () => {
    const { id, projectId, environmentId } = await target('mismatch');
    const port = new FakeStateStorage();
    const [state] = seedLegacy(port, environmentId, projectId);
    port.corrupt.add(state);
    const before = port.snapshot(LEGACY);
    await service().requestMove(id, { requestId: randomUUID() });
    const result = await runMove(id, port);
    expect(result.status).toBe('failed');
    expect(result.errorMessage).toContain('does not match the original');
    expect(result.errorMessage).toContain(`nothing in gs://${LEGACY} was changed or deleted`);
    expect(await findTargetStateRow(harness.pool, org, id)).toMatchObject({ bucket: LEGACY, source: 'legacy', previousBucket: null });
    expect(port.snapshot(LEGACY)).toBe(before);

    // A re-run after the cause is fixed is safe: matching copies are skipped, the damaged one is copied again.
    port.corrupt.clear();
    await service().requestMove(id, { requestId: randomUUID() });
    const rerun = await runMove(id, port);
    expect(rerun).toMatchObject({ status: 'succeeded', result: { total: 3, copied: 1, alreadyPresent: 2 } });
    expect(port.snapshot(LEGACY)).toBe(before);
  });

  it('stops without switching when the shared state changes during the move', async () => {
    const { id, projectId, environmentId } = await target('changed');
    const port = new FakeStateStorage();
    seedLegacy(port, environmentId, projectId);
    const copy = port.copyObject.bind(port);
    let touched = false;
    port.copyObject = async (...args) => {
      const copied = await copy(...args);
      // An original that was already copied gets a new generation (for example a concurrent state write).
      if (!touched) { touched = true; port.put(LEGACY, args[1].name, 'changed'); }
      return copied;
    };
    await service().requestMove(id, { requestId: randomUUID() });
    const result = await runMove(id, port);
    expect(result.status).toBe('failed');
    expect(result.errorMessage).toContain('changed during the move');
    expect(await findTargetStateRow(harness.pool, org, id)).toMatchObject({ source: 'legacy', bucket: LEGACY });
  });

  it('is refused while an operation runs for the project', async () => {
    const { id, projectId, environmentId } = await target('busy');
    await harness.pool.query(`INSERT INTO operations (organization_id, resource_id, resource_name, operation_type, ownership,
        cloud_target_id, environment_id, status, parameters)
      VALUES ($1, $2, 'job', 'job_run', 'managed', $3, $4, 'running', '{}')`, [org, randomUUID(), id, environmentId]);
    await expect(service().requestMove(id, { requestId: randomUUID() })).rejects.toMatchObject({ code: 'resource_busy' });
    expect(projectId).toBeTruthy();
  });

  it('the worker refuses to start when work began after admission', async () => {
    const { id, projectId, environmentId } = await target('late');
    const port = new FakeStateStorage();
    seedLegacy(port, environmentId, projectId);
    await service().requestMove(id, { requestId: randomUUID() });
    await harness.pool.query(`INSERT INTO operations (organization_id, resource_id, resource_name, operation_type, ownership,
        cloud_target_id, environment_id, status, parameters)
      VALUES ($1, $2, 'job', 'job_run', 'managed', $3, $4, 'running', '{}')`, [org, randomUUID(), id, environmentId]);
    const result = await runMove(id, port);
    expect(result.status).toBe('failed');
    expect(port.copies).toHaveLength(0);
    expect(port.ensured).toHaveLength(0);
  });

  it('other mutations are refused while a move is queued', async () => {
    const { id, environmentId } = await target('locked');
    const apps = applications(harness.pool, admin);
    const { rows: [environment] } = await harness.pool.query('SELECT application_id, name FROM environments WHERE id = $1', [environmentId]);
    const second = await apps.createEnvironment(environment.application_id, { name: 'second', cloudTargetId: id, protectionTier: 'standard' });
    await service().requestMove(id, { requestId: randomUUID() });

    await expect(assertOwnershipEnvironmentAvailable(harness.pool, org, environmentId, new Set())).rejects.toBeInstanceOf(EnvironmentLockedError);
    await expect(apps.deleteEnvironment(second.id, { confirmationText: 'second' })).rejects.toThrow(/active/i);
    await expect(service().requestMove(id, { requestId: randomUUID() })).rejects.toMatchObject({ code: 'state_move_active' });
  });
});

describe('migration 045', () => {
  it('is applied and guards the new columns and operation type', async () => {
    expect((await harness.pool.query('SELECT 1 FROM soldeck_migrations WHERE version = 45')).rowCount).toBe(1);
    const { id, projectId } = await target('migration', null);
    await expect(harness.pool.query(`UPDATE cloud_targets SET state_bucket = 'only-a-name' WHERE id = $1`, [id]))
      .rejects.toMatchObject({ constraint: 'cloud_targets_state_bucket_pair' });
    await expect(harness.pool.query(`UPDATE cloud_targets SET state_bucket = 'Bad Name', state_bucket_source = 'project' WHERE id = $1`, [id]))
      .rejects.toMatchObject({ constraint: 'cloud_targets_state_bucket_name' });
    await expect(harness.pool.query(`UPDATE cloud_targets SET state_bucket = 'ok-name', state_bucket_source = 'elsewhere' WHERE id = $1`, [id]))
      .rejects.toMatchObject({ code: '23514' });
    const insert = (parameters: object) => harness.pool.query(`INSERT INTO operations (organization_id, resource_id, resource_name,
        operation_type, ownership, cloud_target_id, status, parameters)
      VALUES ($1, $2, $3, 'state_bucket_move', 'managed', $2, 'failed', $4)`, [org, id, projectId, parameters]);
    await expect(insert({ projectId, requestId: 'x', sourceBucket: LEGACY }))
      .rejects.toMatchObject({ constraint: 'state_bucket_move_parameters_check' });
    const requestId = randomUUID();
    await expect(insert({ projectId, requestId, sourceBucket: LEGACY })).resolves.toMatchObject({ rowCount: 1 });
    await expect(insert({ projectId, requestId, sourceBucket: LEGACY })).rejects.toMatchObject({ constraint: 'operations_state_move_request' });
  });
});
