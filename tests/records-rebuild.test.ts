import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  listRecordsCopies, rebuildFromRecordsCopy, type RecordsBucket, type RecordsRebuildWorkerOptions,
} from '../apps/worker/src/records-rebuild-worker';
import { readClaimBucket } from '../apps/worker/src/resource-claim-check';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import { environmentStatePrefix } from '../packages/core/src/audit-teardown';
import { type DiscoveredExternalResource } from '../packages/core/src/external-resources';
import { FakeExternalResourceDiscoveryAdapter } from '../packages/core/src/fakes/external-resources';
import { environmentInstallMarkerKey, shortInstallId } from '../packages/core/src/install-identity';
import {
  buildEnvironmentRecords, ENVIRONMENT_RECORDS_FORMAT_VERSION, environmentRecordsKey, serializeEnvironmentRecords,
  type EnvironmentRecordsSource,
} from '../packages/core/src/project-records';
import {
  compareStateWithRecords, REBUILD_APPLICATION_OTHER_ORGANIZATION_REFUSAL, REBUILD_AUDIT_ACTIONS, REBUILD_COPY_CHANGED_REFUSAL,
  REBUILD_ENVIRONMENT_EXISTS_REFUSAL, REBUILD_INCOMPLETE_LIST_REFUSAL, REBUILD_NO_STATE_REFUSAL, REBUILD_ORGANIZATION_REFUSAL,
  REBUILD_READ_FAILED_REFUSAL, REBUILD_STATE_CHANGED_CONFIRMATION, REBUILD_STATE_CHANGED_REFUSAL, rebuildNewerElsewhereRefusal,
  firstChangeReviewNote, rebuildProjectRefusal, rebuildRegionRefusal, rebuildStateBucketRefusal, rebuildUnknownResourcesRefusal,
  type RebuildResult,
  type RecordsCopyListing,
} from '../packages/core/src/records-rebuild';
import {
  CLAIM_RECORDS_COPY_REFUSAL, CLAIM_UNSUPPORTED_TYPE_REFUSAL, claimRecordsCopyNotRebuildableNote, decideClaimLiveCheck,
} from '../packages/core/src/resource-claim';
import { buildStateMovedMarker, recordsCopyMovedRefusal, STATE_MOVED_MARKER_FILE } from '../packages/core/src/state-location';
import { applications, DEFAULT_ORGANIZATION_ID } from '../packages/db/src';
import { externalResources, runDiscoveryWorker } from '../packages/db/src/external-resources';
import {
  allowInstallConflictInTransaction, getInstallIdentity, installIdentitySummary, takeOverInstall,
} from '../packages/db/src/install-identity';
import {
  firstChangeAfterRecords, firstChangeAfterRecordsNote, recordsRebuild, type RecordsJobOutput,
} from '../packages/db/src/records-rebuild';
import { DATABASE_SCHEMA_VERSION } from '../packages/db/src/schema-version';
import { createHarness } from './harness';
import { withoutDefaultEnvironment } from './project-registration-fixtures';
import { WAIT_TIME_MS } from './wait-time';

/*
 * "Rebuild this environment here": records copies written by another install (the format of
 * packages/core/src/project-records.ts, built with its own builder), read from a fake records
 * bucket. The fake bucket is the in-memory store the worker's other tests use: `list` returns
 * every object name under the prefix and `get` the live generation, like the Cloud Storage JSON
 * API's objects.list and objects.get (alt=media plus the generation header).
 */

const org = DEFAULT_ORGANIZATION_ID;
const admin = { organizationId: org, actor: 'admin@example.test' };
let harness: Awaited<ReturnType<typeof createHarness>>;

beforeAll(async () => { harness = await createHarness(); });
afterAll(async () => { await harness?.close(); });

const HOUR = 60 * 60 * 1000;
const OLD = new Date(Date.now() - 72 * HOUR).toISOString();

async function project(suffix: string, region = 'us-central1') {
  const projectId = `rb-${suffix}-${randomUUID().slice(0, 6)}`.slice(0, 30);
  const target = await harness.targets.register({ projectId, displayName: projectId, defaultRegion: region });
  // These tests add the environments themselves (an older Soldeck's project had none until opened).
  await withoutDefaultEnvironment(harness.pool, target.id);
  return target;
}

function labels(environmentId: string, installId: string | null): Record<string, string> {
  return { 'managed-by': 'soldeck', 'soldeck-org': org, 'soldeck-env': environmentId, ...(installId ? { 'soldeck-install': installId } : {}) };
}

/** Records of one environment with a service, database, bucket, secret and job, as another install writes them. */
function recordsSource(projectId: string, options: Partial<{
  installId: string; environmentId: string; applicationId: string; applicationName: string; environmentName: string;
  organizationId: string; region: string; bucket: string; writtenAt: string; schemaVersion: number; githubInstallationId: string;
}> = {}): EnvironmentRecordsSource {
  const environmentId = options.environmentId ?? randomUUID();
  const job = randomUUID();
  return {
    installId: options.installId ?? randomUUID(),
    instanceId: randomUUID(),
    schemaVersion: options.schemaVersion ?? DATABASE_SCHEMA_VERSION,
    writtenAt: options.writtenAt ?? OLD,
    organizationId: options.organizationId ?? org,
    application: { id: options.applicationId ?? randomUUID(), name: options.applicationName ?? `Shop ${randomUUID().slice(0, 6)}` },
    environment: {
      id: environmentId, name: options.environmentName ?? 'production', protectionTier: 'protected',
      reviewChanges: true, imageKeepCount: 7, imageKeepDays: 14, imageCleanupDryRun: true,
    },
    cloudTarget: {
      id: randomUUID(), projectId, defaultRegion: options.region ?? 'us-central1',
      stateBucket: options.bucket ?? `${projectId}-soldeck-state`, stateBucketSource: 'project',
    },
    resources: [
      { id: randomUUID(), resourceType: 'service', name: 'web', computeDriver: 'cloud_run', status: 'healthy',
        spec: { name: 'web', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 2, ingress: 'all',
          computeDriver: 'cloud_run', env: [{ name: 'MODE', value: 'live' }] },
        appliedSpec: { name: 'web', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 2, ingress: 'all',
          computeDriver: 'cloud_run', env: [{ name: 'MODE', value: 'live' }] },
        adoption: null,
        deploymentSource: { sourceType: 'git_cloud_build', repo: 'acme/web', branch: 'main', buildStrategy: 'dockerfile',
          automaticDeploy: true, preDeployMigrationJobId: job,
          ...(options.githubInstallationId ? { githubInstallationId: options.githubInstallationId, githubRepositoryId: '42' } : {}) } },
      { id: randomUUID(), resourceType: 'database', name: 'shop-db', computeDriver: null, status: 'healthy',
        spec: { name: 'shop-db', postgresVersion: 'POSTGRES_16', tierPreset: 'micro', storageGb: 10, boundWorkloads: ['web'] },
        appliedSpec: { name: 'shop-db', postgresVersion: 'POSTGRES_16', tierPreset: 'micro', storageGb: 10, boundWorkloads: ['web'] },
        adoption: null, deploymentSource: null },
      { id: randomUUID(), resourceType: 'bucket', name: 'shop-assets', computeDriver: null, status: 'healthy',
        spec: { name: 'shop-assets', storageClass: 'STANDARD', boundWorkloads: [] }, appliedSpec: null, adoption: null, deploymentSource: null },
      { id: randomUUID(), resourceType: 'secret', name: 'shop-key', computeDriver: null, status: 'healthy',
        spec: { name: 'shop-key', boundWorkloads: ['web'], hasValue: true }, appliedSpec: null, adoption: null, deploymentSource: null },
      { id: job, resourceType: 'job', name: 'migrate', computeDriver: 'cloud_run', status: 'pending',
        spec: { name: 'migrate', computeDriver: 'cloud_run', command: ['npm'], args: ['run', 'migrate'], cpuPreset: '1', memoryPreset: '512Mi' },
        appliedSpec: null, adoption: null, deploymentSource: null },
    ],
  };
}

interface Bucket extends RecordsBucket { store: InMemoryStructuralArtifactStore; at: Date }

/**
 * A fake bucket whose objects carry Cloud Storage's `updated` time from the bucket's own clock
 * (`at`, three days ago unless a test moves it), as objects.get returns it with the metadata.
 */
function bucket(name: string, failure?: ConstructorParameters<typeof InMemoryStructuralArtifactStore>[0]): Bucket {
  const location = { bucket: name, at: new Date(OLD) } as Bucket;
  location.store = new InMemoryStructuralArtifactStore(failure, () => location.at);
  return location;
}

/** An OpenTofu state (version 4) holding the given resources of the environment's own blocks. */
function tofuState(resources: { type: string; name: string; key: string; native: string }[]) {
  return JSON.stringify({ version: 4, resources: resources.map(resource => ({ mode: 'managed', type: resource.type, name: resource.name,
    provider: 'provider["registry.opentofu.org/hashicorp/google"]',
    instances: [{ index_key: resource.key, attributes: { name: resource.native } }] })) });
}

/** The state OpenTofu holds for a records source: every resource with an applied spec. */
function stateOf(source: EnvironmentRecordsSource) {
  const blocks: Record<string, [string, string]> = {
    service: ['google_cloud_run_v2_service', 'services'], job: ['google_cloud_run_v2_job', 'jobs'],
    database: ['google_sql_database_instance', 'databases'], secret: ['google_secret_manager_secret', 'secrets'],
    bucket: ['google_storage_bucket', 'buckets'],
  };
  return tofuState(source.resources.filter(resource => resource.appliedSpec).map(resource => ({
    type: blocks[resource.resourceType][0], name: blocks[resource.resourceType][1], key: resource.id, native: resource.name })));
}

async function put(location: Bucket, key: string, value: unknown): Promise<string> {
  const current = await location.store.get(key);
  const generation = current.kind === 'ok' ? current.value.generation : '0';
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));
  const written = await location.store.put(key, bytes, generation);
  if (written.kind !== 'ok') throw new Error('put failed');
  return written.value;
}

/**
 * Writes the state next to a records copy (the state of its applied resources unless `state` says
 * otherwise; `false`: none), then the copy with the state's generation as its writer records it
 * (`staleState`: the state is written again after the copy, as by an apply the copy missed), and
 * optionally the install marker with a heartbeat.
 */
async function writeCopy(location: Bucket, source: EnvironmentRecordsSource, extra: {
  state?: false | string; staleState?: string; markerAt?: string | null; heartbeatAt?: string | null;
} = {}) {
  const scope = { organizationId: source.organizationId, environmentId: source.environment.id };
  const stateKey = `${environmentStatePrefix(scope)}/default.tfstate`;
  const stateGeneration = extra.state === false ? null : await put(location, stateKey, extra.state ?? stateOf(source));
  const records = buildEnvironmentRecords({ ...source, stateGeneration });
  const key = environmentRecordsKey(scope);
  const generation = await put(location, key, serializeEnvironmentRecords(records));
  if (extra.staleState) await put(location, stateKey, extra.staleState);
  if (extra.markerAt || extra.heartbeatAt) {
    await put(location, environmentInstallMarkerKey(scope), { installId: source.installId, environmentId: source.environment.id,
      instanceId: source.instanceId, writtenAt: extra.markerAt ?? OLD, lastAppliedAt: extra.markerAt ?? OLD,
      ...(extra.heartbeatAt ? { lastSeenAt: extra.heartbeatAt } : {}) });
  }
  return { records, key, generation };
}

function options(...buckets: Bucket[]): RecordsRebuildWorkerOptions {
  return { bucketsFor: async () => buckets };
}

function job(cloudTargetId: string) {
  return { organizationId: org, cloudTargetId, actor: admin.actor };
}

async function list(cloudTargetId: string, ...buckets: Bucket[]): Promise<RecordsCopyListing> {
  const output = await listRecordsCopies(harness.pool, job(cloudTargetId), options(...buckets));
  if (output.status !== 'succeeded') throw new Error(output.message);
  return output.result;
}

async function rebuild(cloudTargetId: string, location: Bucket, copy: { key: string; generation: string },
  extra: Partial<RecordsRebuildWorkerOptions> & { confirmStateChanged?: boolean; buckets?: Bucket[] } = {}): Promise<RecordsJobOutput<RebuildResult>> {
  const { confirmStateChanged, buckets, ...rest } = extra;
  return rebuildFromRecordsCopy(harness.pool, { ...job(cloudTargetId), bucket: location.bucket, key: copy.key, generation: copy.generation,
    ...(confirmStateChanged ? { confirmStateChanged } : {}) }, { ...options(...buckets ?? [location]), ...rest });
}

async function audits(environmentIdOrKey: string) {
  const { rows } = await harness.pool.query<{ action: string; outcome: string; details: Record<string, unknown> }>(
    `SELECT action, outcome, details FROM audit_log WHERE action = ANY($1::text[])
      AND (details->>'recordsEnvironmentId' = $2 OR details->>'key' LIKE '%' || $2 || '%') ORDER BY id`,
    [Object.values(REBUILD_AUDIT_ACTIONS), environmentIdOrKey]);
  return rows;
}

async function counts(environmentId: string, applicationId: string) {
  const { rows: [row] } = await harness.pool.query<{ apps: number; envs: number; resources: number; sources: number }>(`SELECT
    (SELECT count(*)::int FROM applications WHERE id = $2) AS apps,
    (SELECT count(*)::int FROM environments WHERE id = $1) AS envs,
    (SELECT count(*)::int FROM managed_resources WHERE environment_id = $1) AS resources,
    (SELECT count(*)::int FROM deployment_sources WHERE environment_id = $1) AS sources`, [environmentId, applicationId]);
  return row;
}

describe('the list of records copies', () => {
  test('lists copies of environments this database does not have, with who wrote them and whether that install looks live', async () => {
    const target = await project('list');
    const location = bucket(`${target.projectId}-soldeck-state`);
    const dead = recordsSource(target.projectId, { environmentName: 'old' });
    const live = recordsSource(target.projectId, { environmentName: 'busy' });
    await writeCopy(location, dead, { markerAt: OLD, heartbeatAt: OLD });
    await writeCopy(location, live, { markerAt: OLD, heartbeatAt: new Date(Date.now() - HOUR).toISOString() });
    // A copy of an environment this database has is not listed.
    const store = applications(harness.pool, org);
    const app = await store.createApplication({ name: `Own ${randomUUID().slice(0, 6)}` });
    const own = await store.createEnvironment(app.id, { name: 'own', cloudTargetId: target.id, protectionTier: 'standard' });
    await writeCopy(location, { ...recordsSource(target.projectId), environment: { ...dead.environment, id: own.id, name: 'own' } });
    // Not a records copy, a newer format and a newer schema: shown as problems, never as copies.
    const odd = randomUUID();
    await put(location, `soldeck/${org}/${odd}/records.json`, 'not json');
    const newer = buildEnvironmentRecords(recordsSource(target.projectId));
    await put(location, environmentRecordsKey({ organizationId: org, environmentId: newer.environment.id }),
      { ...newer, formatVersion: ENVIRONMENT_RECORDS_FORMAT_VERSION + 1 });
    const newerSchema = recordsSource(target.projectId, { schemaVersion: DATABASE_SCHEMA_VERSION + 1 });
    await writeCopy(location, newerSchema);

    const listing = await list(target.id, location);
    expect(listing.bucketsChecked).toEqual([location.bucket]);
    expect(listing.copies.map(copy => copy.environmentName).sort()).toEqual(['busy', 'old']);
    const old = listing.copies.find(copy => copy.environmentName === 'old')!;
    expect(old).toMatchObject({
      applicationId: dead.application.id, applicationName: dead.application.name, environmentId: dead.environment.id,
      region: 'us-central1', resourceCount: 5, installId: dead.installId, installShortId: shortInstallId(dead.installId),
      writtenAt: OLD, stateFound: true, refusal: null, confirmation: null, alsoIn: [], bucket: location.bucket,
      state: { found: true, changedSinceCopy: false, unknownResources: [], unreadable: false },
      live: { looksLive: false, windowHours: 24, labelled: false },
    });
    expect(listing.copies.find(copy => copy.environmentName === 'busy')!.live).toMatchObject({ looksLive: true, seenBy: 'heartbeat' });
    expect(listing.problems.map(problem => problem.message)).toEqual(expect.arrayContaining([
      'This object is not a Soldeck records copy: it is not valid JSON.',
      expect.stringContaining(`records format ${ENVIRONMENT_RECORDS_FORMAT_VERSION + 1}`),
      expect.stringContaining(`database schema ${DATABASE_SCHEMA_VERSION + 1}`),
    ]));
    expect(listing.problems).toHaveLength(3);
  });

  test('labels seen by a sync just now are no sign of a running install; a labelled resource Google created recently is', async () => {
    const target = await project('labels');
    const location = bucket(`${target.projectId}-soldeck-state`);
    const source = recordsSource(target.projectId);
    await writeCopy(location, source);
    // Every sync sees the labels again (last_synced_at is now): the resource exists, nothing more.
    await harness.pool.query(`INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region, metadata, last_synced_at)
      VALUES ($1, $2, 'service', 'web', 'us-central1', $3, clock_timestamp())`,
    [org, target.id, { labels: labels(source.environment.id, source.installId), soldeckInstall: 'other' }]);
    let [copy] = (await list(target.id, location)).copies;
    expect(copy.live).toMatchObject({ looksLive: false, labelled: true });
    // A bucket of that environment that Google created an hour ago (Cloud Storage `timeCreated`).
    const created = new Date(Date.now() - HOUR).toISOString();
    await harness.pool.query(`INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region, metadata, last_synced_at)
      VALUES ($1, $2, 'bucket', 'shop-assets', 'us-central1', $3, clock_timestamp())`,
    [org, target.id, { labels: labels(source.environment.id, source.installId), soldeckInstall: 'other', timeCreated: created }]);
    [copy] = (await list(target.id, location)).copies;
    expect(copy.live).toMatchObject({ looksLive: true, seenBy: 'resource_created', lastSeenAt: created });
  });

  test('Google\'s times say whether the writing install runs: the lock, the heartbeat, the objects\' update times', async () => {
    const target = await project('signs');
    const location = bucket(`${target.projectId}-soldeck-state`);
    // An idle install: its copy and state are three days old, but its heartbeat is an hour old.
    const idle = recordsSource(target.projectId, { environmentName: 'idle' });
    await writeCopy(location, idle, { markerAt: OLD, heartbeatAt: new Date(Date.now() - HOUR).toISOString() });
    // A dead install whose copy JSON says "written just now" (a wrong clock): the JSON time does not count.
    const dead = recordsSource(target.projectId, { environmentName: 'dead', writtenAt: new Date().toISOString() });
    await writeCopy(location, dead, { markerAt: new Date().toISOString() });
    // An install applying right now: its lock object is there.
    const busy = recordsSource(target.projectId, { environmentName: 'busy' });
    await writeCopy(location, busy);
    location.at = new Date(Date.now() - 60_000);
    await put(location, `${environmentStatePrefix({ organizationId: org, environmentId: busy.environment.id })}/default.tflock`, '{"ID":"x"}');
    const copies = (await list(target.id, location)).copies;
    const by = (name: string) => copies.find(copy => copy.environmentName === name)!.live;
    expect(by('idle')).toMatchObject({ looksLive: true, seenBy: 'heartbeat' });
    expect(by('dead')).toMatchObject({ looksLive: false, lastSeenAt: OLD });
    expect(by('busy')).toMatchObject({ looksLive: true, seenBy: 'state_lock' });
  });

  test('a shared legacy bucket: copies of other projects are counted, never listed or named', async () => {
    const target = await project('shared');
    const location = bucket('shared-legacy-state');
    await writeCopy(location, recordsSource(target.projectId, { environmentName: 'mine', bucket: 'shared-legacy-state' }));
    await writeCopy(location, recordsSource('example-other-project', { environmentName: 'theirs', bucket: 'shared-legacy-state' }));
    await writeCopy(location, recordsSource('example-third-project', { environmentName: 'third', bucket: 'shared-legacy-state' }));
    const listing = await list(target.id, location);
    expect(listing.copies.map(copy => copy.environmentName)).toEqual(['mine']);
    expect(listing.otherProjectCopies).toBe(2);
    expect(JSON.stringify(listing)).not.toContain('example-other-project');
    expect(JSON.stringify(listing)).not.toContain('theirs');
  });

  test('the newest copy of an environment wins; another bucket\'s older copy is named; an unreadable bucket offers no rebuild', async () => {
    const target = await project('newest');
    const legacy = bucket('newest-legacy-state');
    const own = bucket(`${target.projectId}-soldeck-state`);
    const source = recordsSource(target.projectId, { environmentName: 'moved' });
    // The state moved from the legacy bucket to the project's own: the source keeps a stale copy.
    await writeCopy(legacy, { ...source, environment: { ...source.environment, name: 'moved-old' } });
    own.at = new Date(Date.now() - 2 * HOUR);
    const fresh = await writeCopy(own, source);
    let listing = await list(target.id, legacy, own);
    expect(listing.copies).toHaveLength(1);
    expect(listing.copies[0]).toMatchObject({ environmentName: 'moved', bucket: own.bucket, alsoIn: [legacy.bucket], refusal: null });
    // Rebuilding the stale one is refused: a newer copy is elsewhere.
    const stale = { key: fresh.key, generation: (await legacy.store.get(fresh.key) as { value: { generation: string } }).value.generation };
    expect(await rebuild(target.id, legacy, stale, { buckets: [legacy, own] }))
      .toEqual({ status: 'refused', message: rebuildNewerElsewhereRefusal(own.bucket) });
    // The project's own bucket cannot be read: the legacy copy is listed, but nothing can be rebuilt.
    const broken = bucket(own.bucket, () => new Error('HTTP 403 Forbidden'));
    listing = await list(target.id, legacy, broken);
    expect(listing.error).toContain(`could not read gs://${own.bucket}`);
    expect(listing.copies[0]).toMatchObject({ environmentName: 'moved-old', refusal: REBUILD_INCOMPLETE_LIST_REFUSAL });
    expect(await rebuild(target.id, legacy, stale, { buckets: [legacy, broken] }))
      .toEqual({ status: 'refused', message: REBUILD_READ_FAILED_REFUSAL });
  });

  test('a copy a state move left behind is not offered, rebuilt or counted against a claim; written there again, it counts again', async () => {
    const target = await project('left-behind');
    const legacy = bucket('left-behind-legacy-state');
    const own = bucket(`${target.projectId}-soldeck-state-0a1b2c3d`);
    const source = recordsSource(target.projectId, { environmentName: 'moved-away' });
    const scope = { organizationId: source.organizationId, environmentId: source.environment.id };
    const stale = await writeCopy(legacy, source);
    own.at = new Date(Date.now() - 2 * HOUR);
    await writeCopy(own, source);
    // The move's note beside the copy it left in the shared bucket (what the state move writes, see state-move.test.ts).
    const noteKey = `${environmentStatePrefix(scope)}/${STATE_MOVED_MARKER_FILE}`;
    const note = { environmentId: source.environment.id, movedTo: own.bucket, movedAt: OLD, recordsGeneration: stale.generation };
    await put(legacy, noteKey, buildStateMovedMarker(note));
    const moved = recordsCopyMovedRefusal({ kind: 'soldeck-state-moved', ...note });

    // A database that lost its records finds only the shared bucket (the project's bucket has a suffixed name):
    // the stale copy is not offered, and the list says why.
    let listing = await list(target.id, legacy);
    expect(listing.copies).toEqual([]);
    expect(listing.problems).toEqual([{ bucket: legacy.bucket, key: stale.key, message: moved }]);
    expect(moved).toContain(`moved to gs://${own.bucket}`);
    expect(await rebuild(target.id, legacy, stale, { buckets: [legacy] })).toEqual({ status: 'refused', message: moved });
    // With the project's bucket the copy there is offered, and the left-behind one is not named as a problem.
    listing = await list(target.id, legacy, own);
    expect(listing.copies).toHaveLength(1);
    expect(listing.copies[0]).toMatchObject({ bucket: own.bucket, alsoIn: [], refusal: null });
    expect(listing.problems).toEqual([]);
    // "This is mine": the left-behind copy cannot be rebuilt, so it does not send the user to a rebuild.
    const claim = await readClaimBucket(legacy, source.environment.id, async () => null);
    expect(claim).toMatchObject({ recordsCopyFound: true, recordsCopyRefusal: moved });
    // A note that cannot be read holds the copy back too.
    await put(legacy, noteKey, 'not a note');
    expect((await list(target.id, legacy)).problems[0].message).toBe(recordsCopyMovedRefusal('unreadable'));
    await put(legacy, noteKey, buildStateMovedMarker(note));
    // Written there again (a new generation, for example after the move was undone by hand): the note no longer covers it.
    const again = await writeCopy(legacy, source);
    expect(again.generation).not.toBe(stale.generation);
    listing = await list(target.id, legacy);
    expect(listing.copies).toHaveLength(1);
    expect(listing.copies[0]).toMatchObject({ bucket: legacy.bucket, generation: again.generation });
    expect(listing.problems).toEqual([]);
  });

  test('a bucket that cannot be read is said so; nothing is listed from it', async () => {
    const target = await project('unreadable');
    const broken = bucket('broken-bucket', () => new Error('HTTP 403 Forbidden'));
    const listing = await list(target.id, broken);
    expect(listing.copies).toEqual([]);
    expect(listing.error).toContain('could not read gs://broken-bucket');
  });
});

describe('rebuilding an environment', () => {
  test('recreates application, environment, resources and deployment sources with their ids; state prefix and bucket kept; audited', async () => {
    const target = await project('ok');
    const location = bucket(`${target.projectId}-soldeck-state`);
    const source = recordsSource(target.projectId);
    const copy = await writeCopy(location, source, { markerAt: OLD });
    const before = await location.store.list('');
    const generations = await Promise.all((before.kind === 'ok' ? before.value : []).map(async key => [key, (await location.store.get(key))]));

    const output = await rebuild(target.id, location, copy);
    expect(output).toMatchObject({ status: 'succeeded', result: {
      environmentId: source.environment.id, environmentName: 'production', applicationId: source.application.id,
      applicationReused: false, resourceCount: 5, deploymentSourceCount: 1, originInstallId: source.installId, looksLive: false,
    } });
    const { rows: [environment] } = await harness.pool.query(`SELECT e.name, e.protection_tier AS "tier", e.install_id::text AS "installId",
        e.review_changes AS "review", e.image_keep_count AS "keepCount", e.image_keep_days AS "keepDays", e.image_cleanup_dry_run AS "dryRun",
        e.cloud_target_id::text AS "targetId", e.organization_id::text AS "organizationId"
      FROM environments e WHERE e.id = $1`, [source.environment.id]);
    expect(environment).toEqual({ name: 'production', tier: 'protected', installId: source.installId, review: true, keepCount: 7,
      keepDays: 14, dryRun: true, targetId: target.id, organizationId: org });
    // The state prefix this install derives for it is the one the records were written under.
    expect(environmentStatePrefix({ organizationId: environment.organizationId, environmentId: source.environment.id }))
      .toBe(copy.records.environment.state.prefix);
    const { rows: resources } = await harness.pool.query(`SELECT id::text, resource_type AS type, name, spec, applied_spec AS "appliedSpec", status
      FROM managed_resources WHERE environment_id = $1 ORDER BY resource_type`, [source.environment.id]);
    expect(resources.map(row => row.type)).toEqual(['bucket', 'database', 'job', 'secret', 'service']);
    for (const resource of copy.records.resources) {
      expect(resources.find(row => row.id === resource.id)).toMatchObject({ name: resource.name, status: resource.status,
        spec: resource.spec, appliedSpec: resource.appliedSpec });
    }
    const { rows: [deploymentSource] } = await harness.pool.query(`SELECT config, protected_authorization AS "authorization",
      github_installation_id AS "installation" FROM deployment_sources WHERE environment_id = $1`, [source.environment.id]);
    expect(deploymentSource).toMatchObject({ authorization: null, installation: null,
      config: { repo: 'acme/web', branch: 'main', preDeployMigrationJobId: source.resources[4].id } });
    // A project with no records bucket recorded takes the one the state is in.
    const { rows: [state] } = await harness.pool.query('SELECT state_bucket AS bucket, state_bucket_source AS source FROM cloud_targets WHERE id = $1', [target.id]);
    expect(state).toEqual({ bucket: location.bucket, source: 'project' });
    // Nothing in the bucket changed: no object written, moved or removed.
    const after = await location.store.list('');
    expect(after).toEqual(before);
    for (const [key, object] of generations as [string, unknown][]) expect(await location.store.get(key)).toEqual(object);
    // It is a copied-database environment now: a take-over candidate of the writing install.
    const summary = await installIdentitySummary(harness.pool, org);
    expect(summary.takeOverCandidates.find(candidate => candidate.installId === source.installId)?.environments)
      .toEqual([expect.objectContaining({ environmentId: source.environment.id })]);
    expect((await audits(source.environment.id)).map(row => [row.action, row.outcome])).toEqual([['environment_rebuilt', 'succeeded']]);
    // Rebuilding again is refused: the environment is here now.
    expect(await rebuild(target.id, location, copy)).toEqual({ status: 'refused', message: REBUILD_ENVIRONMENT_EXISTS_REFUSAL });
  });

  test('a project whose records bucket is recorded elsewhere is refused (state is never moved)', async () => {
    const target = await project('bucket');
    await harness.pool.query(`UPDATE cloud_targets SET state_bucket = 'another-bucket', state_bucket_source = 'project' WHERE id = $1`, [target.id]);
    const location = bucket(`${target.projectId}-soldeck-state`);
    const source = recordsSource(target.projectId);
    const copy = await writeCopy(location, source);
    expect(await rebuild(target.id, location, copy))
      .toEqual({ status: 'refused', message: rebuildStateBucketRefusal(location.bucket, 'another-bucket') });
    expect(await counts(source.environment.id, source.application.id)).toEqual({ apps: 0, envs: 0, resources: 0, sources: 0 });
  });

  test('a copy found in the legacy shared bucket records the project as legacy', async () => {
    const target = await project('legacy');
    const location = bucket('shared-legacy-state');
    const source = recordsSource(target.projectId, { bucket: 'shared-legacy-state' });
    const copy = await writeCopy(location, source);
    expect((await rebuild(target.id, location, copy, { legacyBucket: 'shared-legacy-state' })).status).toBe('succeeded');
    const { rows: [state] } = await harness.pool.query('SELECT state_bucket AS bucket, state_bucket_source AS source FROM cloud_targets WHERE id = $1', [target.id]);
    expect(state).toEqual({ bucket: 'shared-legacy-state', source: 'legacy' });
  });

  test('every refusal is one plain sentence, rebuilds nothing and is recorded', async () => {
    const target = await project('refuse');
    const location = bucket(`${target.projectId}-soldeck-state`);
    const refusedWith = async (source: EnvironmentRecordsSource, message: string, raw?: unknown) => {
      let copy: { key: string; generation: string };
      if (raw) {
        const key = environmentRecordsKey({ organizationId: source.organizationId, environmentId: source.environment.id });
        copy = { key, generation: await put(location, key, raw) };
      } else {
        copy = await writeCopy(location, source);
      }
      const output = await rebuild(target.id, location, copy);
      expect(output).toEqual({ status: 'refused', message });
      expect((await audits(source.environment.id)).at(-1)).toMatchObject({ action: 'environment_rebuild_refused', outcome: 'refused',
        details: { reason: message } });
      return copy;
    };

    // A newer records format.
    const newerFormat = recordsSource(target.projectId);
    await refusedWith(newerFormat, expect.stringContaining(`newer version of Soldeck (records format ${ENVIRONMENT_RECORDS_FORMAT_VERSION + 1}`) as unknown as string,
      { ...buildEnvironmentRecords(newerFormat), formatVersion: ENVIRONMENT_RECORDS_FORMAT_VERSION + 1 });
    // A schema newer than this install.
    await refusedWith(recordsSource(target.projectId, { schemaVersion: DATABASE_SCHEMA_VERSION + 1 }),
      expect.stringContaining(`database schema ${DATABASE_SCHEMA_VERSION + 1}; this install has ${DATABASE_SCHEMA_VERSION}`) as unknown as string);
    // An environment id that already exists here.
    const store = applications(harness.pool, org);
    const app = await store.createApplication({ name: `Exists ${randomUUID().slice(0, 6)}` });
    const existing = await store.createEnvironment(app.id, { name: 'exists', cloudTargetId: target.id, protectionTier: 'standard' });
    await refusedWith(recordsSource(target.projectId, { environmentId: existing.id }), REBUILD_ENVIRONMENT_EXISTS_REFUSAL);
    // An application id that belongs to another organisation here.
    const otherOrg = randomUUID();
    const foreignApp = randomUUID();
    await harness.pool.query(`INSERT INTO organizations (id, name) VALUES ($1, 'Other')`, [otherOrg]);
    await harness.pool.query(`INSERT INTO applications (organization_id, id, name) VALUES ($1, $2, 'Theirs')`, [otherOrg, foreignApp]);
    await refusedWith(recordsSource(target.projectId, { applicationId: foreignApp }), REBUILD_APPLICATION_OTHER_ORGANIZATION_REFUSAL);
    // Written for another organisation: its state prefix and resource names hold that organisation's id.
    await refusedWith(recordsSource(target.projectId, { organizationId: otherOrg }), REBUILD_ORGANIZATION_REFUSAL);
    // Another project, another region.
    await refusedWith(recordsSource('some-other-project'), rebuildProjectRefusal('some-other-project'));
    await refusedWith(recordsSource(target.projectId, { region: 'europe-west1' }), rebuildRegionRefusal('europe-west1', 'us-central1'));
    // The copy changed after the list was read.
    const changed = recordsSource(target.projectId);
    const first = await writeCopy(location, changed);
    await writeCopy(location, { ...changed, writtenAt: new Date().toISOString() });
    expect(await rebuild(target.id, location, first)).toEqual({ status: 'refused', message: REBUILD_COPY_CHANGED_REFUSAL });
    expect(await counts(changed.environment.id, changed.application.id)).toEqual({ apps: 0, envs: 0, resources: 0, sources: 0 });
  });

  test('is atomic: a failure part way through leaves no row behind', async () => {
    const target = await project('atomic');
    const location = bucket(`${target.projectId}-soldeck-state`);
    const source = recordsSource(target.projectId);
    // Two resources with the same kind and name: the second insert fails after the application,
    // the environment and the first resources were written in the same transaction.
    source.resources.push({ ...source.resources[3], id: randomUUID() });
    const copy = await writeCopy(location, source);
    const output = await rebuild(target.id, location, copy);
    expect(output).toMatchObject({ status: 'refused', message: expect.stringContaining('nothing was rebuilt') });
    expect(await counts(source.environment.id, source.application.id)).toEqual({ apps: 0, envs: 0, resources: 0, sources: 0 });
    const { rows: [state] } = await harness.pool.query('SELECT state_bucket AS bucket FROM cloud_targets WHERE id = $1', [target.id]);
    expect(state.bucket).toBeNull();
    expect((await audits(source.environment.id)).map(row => row.action)).toEqual(['environment_rebuild_refused']);
  });

  test('taken names get the install suffix; the same application id is reused; a GitHub App this install lacks is dropped with a note', async () => {
    const target = await project('names');
    const location = bucket(`${target.projectId}-soldeck-state`);
    // The default environment a fresh install creates on the first visit, under the project's name.
    const store = applications(harness.pool, org);
    await store.createProjectEnvironment(target.id, { name: 'default', protectionTier: 'standard' });
    const first = recordsSource(target.projectId, { applicationName: target.projectId, environmentName: 'default', githubInstallationId: '777' });
    const firstCopy = await writeCopy(location, first);
    const output = await rebuild(target.id, location, firstCopy);
    const suffix = ` (from install ${shortInstallId(first.installId)})`;
    expect(output).toMatchObject({ status: 'succeeded', result: {
      applicationName: `${target.projectId}${suffix}`, environmentName: `default${suffix}`,
      notes: expect.arrayContaining([expect.stringContaining('GitHub App installation this install has not connected')]),
    } });
    const { rows: [deploymentSource] } = await harness.pool.query('SELECT config FROM deployment_sources WHERE environment_id = $1', [first.environment.id]);
    expect(deploymentSource.config).not.toHaveProperty('githubInstallationId');
    expect(deploymentSource.config).not.toHaveProperty('githubRepositoryId');
    // A second environment of the same application: the application is reused.
    const second = recordsSource(target.projectId, { applicationId: first.application.id, applicationName: target.projectId,
      installId: first.installId, environmentName: 'staging' });
    const secondCopy = await writeCopy(location, second);
    expect(await rebuild(target.id, location, secondCopy)).toMatchObject({ status: 'succeeded',
      result: { applicationReused: true, applicationName: `${target.projectId}${suffix}`, environmentName: 'staging' } });
  });

  test('a copy that looks live records the evidence with Google\'s time, so the take-over needs that install\'s id typed until the window ends', async () => {
    const target = await project('live');
    const location = bucket(`${target.projectId}-soldeck-state`);
    // Written 23 hours ago (Cloud Storage's update time): live for one more hour, not for another 24.
    const written = new Date(Date.now() - 23 * HOUR);
    location.at = written;
    const source = recordsSource(target.projectId);
    const copy = await writeCopy(location, source);
    expect(await rebuild(target.id, location, copy)).toMatchObject({ status: 'succeeded', result: { looksLive: true } });
    const { rows: [evidence] } = await harness.pool.query(`SELECT evidence->>'seenRunningAt' AS "seenRunningAt"
      FROM environment_install_conflicts WHERE environment_id = $1`, [source.environment.id]);
    expect(evidence.seenRunningAt).toBe(written.toISOString());
    const summary = await installIdentitySummary(harness.pool, org);
    expect(summary.liveInstall?.lastSeenAt).toBe(written.toISOString());
    await expect(takeOverInstall(harness.pool, admin, { all: true })).rejects.toMatchObject({ status: 409 });
    // Two hours later by the evidence's own time, the window has ended: no longer live.
    await harness.pool.query(`UPDATE environment_install_conflicts SET evidence = jsonb_set(evidence, '{seenRunningAt}', to_jsonb($2::text))
      WHERE environment_id = $1`, [source.environment.id, new Date(Date.now() - 25 * HOUR).toISOString()]);
    expect((await installIdentitySummary(harness.pool, org)).liveInstall).toBeNull();
    // Leave no live evidence behind for the other tests of this file.
    await harness.pool.query('DELETE FROM environment_install_conflicts WHERE environment_id = $1', [source.environment.id]);
  });
});

describe('the web app\'s requests', () => {
  test('rebuild requests are recorded; a job is answered only for its own project', async () => {
    const target = await project('web');
    const other = await project('web-other');
    const service = recordsRebuild(harness.pool, harness.boss, admin);
    const key = `soldeck/${org}/${randomUUID()}/records.json`;
    await expect(service.requestRebuild(target.id, { bucket: 'b', key, generation: '1' })).rejects.toMatchObject({ status: 400 });
    const { jobId } = await service.requestRebuild(target.id, { bucket: 'some-bucket', key, generation: '12' });
    expect((await audits(key.split('/')[2])).map(row => [row.action, row.outcome])).toEqual([['environment_rebuild_requested', 'requested']]);
    await expect(service.readJob(other.id, 'rebuild', jobId)).rejects.toMatchObject({ status: 404 });
    expect(await service.readJob(target.id, 'rebuild', jobId)).toEqual({ status: 'running' });
    // A project the account cannot reach is answered like one that does not exist.
    const hidden = recordsRebuild(harness.pool, harness.boss, { ...admin, hiddenCloudTargetIds: [target.id] });
    await expect(hidden.requestList(target.id)).rejects.toMatchObject({ status: 404 });
    await expect(hidden.readJob(target.id, 'rebuild', jobId)).rejects.toMatchObject({ status: 404 });
  });
});

describe('after the take-over every kind is managed here again', () => {
  test('records → rebuild → take-over → sync: service, database, bucket, secret and job all managed, none another install\'s', async () => {
    const target = await project('e2e');
    const location = bucket(`${target.projectId}-soldeck-state`);
    const source = recordsSource(target.projectId);
    const copy = await writeCopy(location, source, { markerAt: OLD });
    const env = source.environment.id;
    // What a sync of the project finds: the five resources, labelled as that install made them (as
    // Cloud Run, Cloud SQL userLabels, Secret Manager and Cloud Storage return their labels).
    const live = (installLabel: string | null): DiscoveredExternalResource[] => [
      { resourceType: 'service', nativeName: 'web', region: 'us-central1', status: 'running', metadata: { labels: labels(env, installLabel) } },
      { resourceType: 'database', nativeName: 'shop-db', region: 'us-central1', status: 'running', metadata: { labels: labels(env, installLabel) } },
      { resourceType: 'bucket', nativeName: 'shop-assets', region: 'us-central1', status: 'active', metadata: { labels: labels(env, installLabel) } },
      { resourceType: 'secret', nativeName: 'shop-key', region: 'global', status: 'active', metadata: { labels: labels(env, installLabel) } },
      { resourceType: 'job', nativeName: 'migrate', region: 'us-central1', status: 'ready', metadata: { labels: labels(env, installLabel) } },
    ];
    const fake = new FakeExternalResourceDiscoveryAdapter();
    fake.setDiscoveredResources(target, live(source.installId));
    await runDiscoveryWorker(harness.pool, harness.boss, fake);
    const service = externalResources(harness.pool, harness.boss, org);
    const sync = async () => {
      const { discoveryId } = await service.requestDiscovery(target.id);
      await expect.poll(async () => (await service.readDiscoveryRun(target.id, discoveryId)).inventory.status, { timeout: WAIT_TIME_MS })
        .toBe('succeeded');
      return service.listForCloudTarget(target.id);
    };

    // Before: all five are another install's.
    let listed = await sync();
    expect(listed.filter(resource => resource.foreignInstall).map(resource => resource.resourceType).sort())
      .toEqual(['bucket', 'database', 'job', 'secret', 'service']);

    // Rebuild, then take over. A sync saw its labels just now, which is no sign that it runs: one
    // click would do; the typed id is used here.
    expect((await rebuild(target.id, location, copy)).status).toBe('succeeded');
    listed = await sync();
    expect((await installIdentitySummary(harness.pool, org)).liveInstall).toBeNull();
    // Still not this install's before the take-over: every one is the copied environment's, read-only.
    expect(listed.filter(resource => resource.foreignInstall)).toHaveLength(5);
    await takeOverInstall(harness.pool, admin, { previousInstallId: shortInstallId(source.installId) });
    expect((await getInstallIdentity(harness.pool)).installId).toBe(source.installId);

    // After: the sync leaves all five out of the External list (they are this install's), and the
    // environment has all five as managed resources.
    listed = await sync();
    expect(listed.filter(resource => [...'web shop-db shop-assets shop-key migrate'.split(' ')].includes(resource.nativeName))).toEqual([]);
    const { rows } = await harness.pool.query<{ type: string }>(
      'SELECT resource_type AS type FROM managed_resources WHERE environment_id = $1 ORDER BY resource_type', [env]);
    expect(rows.map(row => row.type)).toEqual(['bucket', 'database', 'job', 'secret', 'service']);
    expect((await installIdentitySummary(harness.pool, org)).conflicts.filter(conflict => conflict.environmentId === env)).toEqual([]);
  });
});

describe('"This is mine" points to the rebuild', () => {
  test('the claim check refuses when the environment has a records copy, and says to rebuild it', async () => {
    const location = bucket('claim-bucket');
    const source = recordsSource('claim-project');
    await writeCopy(location, source);
    const findings = await readClaimBucket(location, source.environment.id);
    expect(findings.recordsCopyFound).toBe(true);
    const decision = decideClaimLiveCheck({ labelInstallId: source.installId, owner: 'other_install' },
      { ...findings, bucketsChecked: [location.bucket] }, new Set(['own']));
    expect(decision).toMatchObject({ outcome: 'records_copy', allowed: false, message: CLAIM_RECORDS_COPY_REFUSAL });
    // With a marker of the other install, the live-install refusal also points to the rebuild.
    await writeCopy(location, source, { markerAt: OLD });
    const withMarker = await readClaimBucket(location, source.environment.id);
    expect(decideClaimLiveCheck({ labelInstallId: source.installId, owner: 'other_install' },
      { ...withMarker, bucketsChecked: [location.bucket] }, new Set(['own'])).message).toContain('Rebuild this environment here');
    // Without a copy, nothing changes.
    expect((await readClaimBucket(bucket('empty'), source.environment.id)).recordsCopyFound).toBe(false);
  });

  test('a copy that cannot be rebuilt here does not block the claim: the claim is the way back, and says why', async () => {
    const location = bucket('claim-refused');
    const source = recordsSource('claim-refused-project');
    await writeCopy(location, source);
    const refusal = rebuildRegionRefusal('us-central1', 'asia-east1');
    const judged: string[] = [];
    const findings = await readClaimBucket(location, source.environment.id, async (records, found) => {
      judged.push(`${records.environment.id}@${found}`);
      return refusal;
    });
    expect(judged).toEqual([`${source.environment.id}@${location.bucket}`]);
    expect(findings).toMatchObject({ recordsCopyFound: true, recordsCopyRefusal: refusal });
    const decision = decideClaimLiveCheck({ labelInstallId: source.installId, owner: 'other_install' },
      { ...findings, bucketsChecked: [location.bucket] }, new Set(['own']));
    expect(decision.allowed).toBe(true);
    expect(decision.message).toContain(claimRecordsCopyNotRebuildableNote(refusal));
    // A copy this Soldeck cannot read (written by a newer version) is no way back either.
    await put(location, `${environmentStatePrefix({ organizationId: source.organizationId, environmentId: source.environment.id })}/records.json`,
      { format: 'soldeck-environment-records', version: 999 });
    const unreadable = await readClaimBucket(location, source.environment.id, async () => null);
    expect(unreadable.recordsCopyFound).toBe(true);
    expect(unreadable.recordsCopyRefusal).toEqual(expect.any(String));
    expect(decideClaimLiveCheck({ labelInstallId: source.installId, owner: 'other_install' },
      { ...unreadable, bucketsChecked: [location.bucket] }, new Set(['own'])).allowed).toBe(true);
    // A copy that can be rebuilt still wins over the claim.
    await writeCopy(location, source);
    const rebuildable = await readClaimBucket(location, source.environment.id, async () => null);
    expect(decideClaimLiveCheck({ labelInstallId: source.installId, owner: 'other_install' },
      { ...rebuildable, bucketsChecked: [location.bucket] }, new Set(['own']))).toMatchObject({ outcome: 'records_copy', allowed: false });
  });

  test('other kinds say they come back only with a rebuild, or in the Google Cloud console', () => {
    expect(CLAIM_UNSUPPORTED_TYPE_REFUSAL).toContain('"This is mine" works only for Cloud Run services.');
    expect(CLAIM_UNSUPPORTED_TYPE_REFUSAL).toContain('Rebuild this environment here');
    expect(CLAIM_UNSUPPORTED_TYPE_REFUSAL).toContain('Google Cloud console');
    expect(CLAIM_UNSUPPORTED_TYPE_REFUSAL).not.toContain('from the Soldeck install that made it');
  });
});

describe('a copy older than the state (the first change after a rebuild would delete what the copy does not know)', () => {
  test('the state holds a resource the copy lacks: refused, naming it; nothing rebuilt', async () => {
    const target = await project('stale');
    const location = bucket(`${target.projectId}-soldeck-state`);
    const source = recordsSource(target.projectId);
    // The install applied a bucket "uploads" and died before its next copy: the state has it, the copy not.
    const state = JSON.parse(stateOf(source)) as { resources: unknown[] };
    state.resources.push({ mode: 'managed', type: 'google_storage_bucket', name: 'buckets',
      instances: [{ index_key: randomUUID(), attributes: { name: 'uploads' } }] });
    const copy = await writeCopy(location, source, { staleState: JSON.stringify(state) });
    const [entry] = (await list(target.id, location)).copies;
    const refusal = rebuildUnknownResourcesRefusal(['Cloud Storage bucket uploads']);
    expect(entry).toMatchObject({ refusal, confirmation: null, state: { changedSinceCopy: true, unknownResources: ['Cloud Storage bucket uploads'] } });
    // Also when the request confirms the state change: the unknown resource decides.
    expect(await rebuild(target.id, location, copy, { confirmStateChanged: true })).toEqual({ status: 'refused', message: refusal });
    expect(await counts(source.environment.id, source.application.id)).toEqual({ apps: 0, envs: 0, resources: 0, sources: 0 });
    expect((await audits(copy.key)).at(-1)).toMatchObject({ action: 'environment_rebuild_refused', details: { reason: refusal } });
  });

  test('the state changed but holds nothing unknown: rebuilt only after the user confirms', async () => {
    const target = await project('changed');
    const location = bucket(`${target.projectId}-soldeck-state`);
    const source = recordsSource(target.projectId);
    const copy = await writeCopy(location, source, { staleState: stateOf(source) });
    const [entry] = (await list(target.id, location)).copies;
    expect(entry).toMatchObject({ refusal: null, confirmation: REBUILD_STATE_CHANGED_CONFIRMATION, state: { changedSinceCopy: true, unknownResources: [] } });
    expect(await rebuild(target.id, location, copy)).toEqual({ status: 'refused', message: REBUILD_STATE_CHANGED_REFUSAL });
    expect((await rebuild(target.id, location, copy, { confirmStateChanged: true })).status).toBe('succeeded');
  });

  test('applied resources and no state next to the copy: refused', async () => {
    const target = await project('nostate');
    const location = bucket(`${target.projectId}-soldeck-state`);
    const source = recordsSource(target.projectId);
    const copy = await writeCopy(location, source, { state: false });
    expect((await list(target.id, location)).copies[0]).toMatchObject({ stateFound: false, refusal: REBUILD_NO_STATE_REFUSAL });
    expect(await rebuild(target.id, location, copy)).toEqual({ status: 'refused', message: REBUILD_NO_STATE_REFUSAL });
    // Nothing applied yet and no state: nothing for a plan to delete or create twice, so it can be rebuilt.
    const fresh = recordsSource(target.projectId, { environmentName: 'fresh' });
    for (const resource of fresh.resources) resource.appliedSpec = null;
    const freshCopy = await writeCopy(location, fresh, { state: false });
    expect((await rebuild(target.id, location, freshCopy)).status).toBe('succeeded');
  });

  test('the first change after a rebuild waits for review whatever the tier says, and its preview names every delete not asked for', async () => {
    const target = await project('first');
    const location = bucket(`${target.projectId}-soldeck-state`);
    const source = recordsSource(target.projectId);
    source.environment.protectionTier = 'standard';
    source.environment.reviewChanges = false;
    const copy = await writeCopy(location, source);
    expect((await rebuild(target.id, location, copy)).status).toBe('succeeded');
    const env = source.environment.id;
    expect(await firstChangeAfterRecords(harness.pool, org, env)).toBe('rebuilt');
    const plan = ['~ Update Service web', '- Delete Bucket uploads', '-/+ Replace Job migrate', 'Plan: 0 to add, 1 to change, 2 to destroy.'].join('\n');
    const note = await firstChangeAfterRecordsNote(harness.pool,
      { organizationId: org, environmentId: env, resourceId: source.resources[0].id, action: 'plan_apply' }, plan);
    expect(note).toBe(firstChangeReviewNote('rebuilt', ['- Delete Bucket uploads', '-/+ Replace Job migrate']));
    expect(note).toContain('waits for your approval whatever this environment\'s settings say');
    // Removing a resource asked for its own delete; the others are still named.
    const removal = await firstChangeAfterRecordsNote(harness.pool,
      { organizationId: org, environmentId: env, resourceId: source.resources[2].id, action: 'destroy' },
      '- Delete Bucket shop-assets\n- Delete Bucket uploads');
    expect(removal).toBe(firstChangeReviewNote('rebuilt', ['- Delete Bucket uploads']));
    // Once a change succeeded, the next ones follow the environment's settings again.
    // (Written as an accepted "Are you sure?" would let it be written: the environment still names the other install.)
    const client = await harness.pool.connect();
    try {
      await client.query('BEGIN');
      await allowInstallConflictInTransaction(client, [env]);
      await client.query(`INSERT INTO structural_changes (organization_id, environment_id, resource_id, action, status, completed_at)
        VALUES ($1, $2, $3, 'plan_apply', 'succeeded', clock_timestamp() + interval '1 second')`, [org, env, source.resources[0].id]);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    expect(await firstChangeAfterRecords(harness.pool, org, env)).toBeNull();
    // The records writer may replace the copy it was rebuilt from (no "newer than this database" refusal).
    const { rows: [status] } = await harness.pool.query(`SELECT generation, accepted_generation AS accepted FROM environment_records_copies
      WHERE environment_id = $1`, [env]);
    expect(status).toEqual({ generation: copy.generation, accepted: copy.generation });
  });
});

describe('what the copy carries besides the specs', () => {
  test('databases added from Google Cloud are mapped to this database\'s rows by identity; unknown ones are left out with a note', async () => {
    const target = await project('extdb');
    const location = bucket(`${target.projectId}-soldeck-state`);
    const { rows: [known] } = await harness.pool.query<{ id: string }>(`INSERT INTO external_resources
        (organization_id, cloud_target_id, resource_type, native_name, region, metadata, last_synced_at)
      VALUES ($1, $2, 'database', 'orders-sql', 'us-central1', '{}'::jsonb, clock_timestamp()) RETURNING id::text`, [org, target.id]);
    const oldKnown = randomUUID();
    const oldMissing = randomUUID();
    const source = recordsSource(target.projectId);
    const [web] = source.resources;
    web.spec = { ...web.spec as object, externalDatabaseIds: [oldKnown, oldMissing] };
    web.appliedSpec = { ...web.appliedSpec as object, externalDatabaseIds: [oldKnown] };
    const migrate = source.resources[4];
    migrate.spec = { ...migrate.spec as object, externalDatabaseIds: [oldKnown] };
    source.externalDatabases = [
      { id: oldKnown, projectId: target.projectId, region: 'us-central1', instanceName: 'orders-sql' },
      { id: oldMissing, projectId: target.projectId, region: 'us-central1', instanceName: 'gone-sql' },
    ];
    const copy = await writeCopy(location, source);
    const output = await rebuild(target.id, location, copy);
    expect(output).toMatchObject({ status: 'succeeded', result: { notes: expect.arrayContaining([expect.stringContaining('gone-sql')]) } });
    const { rows } = await harness.pool.query<{ name: string; spec: { externalDatabaseIds?: string[] }; applied: { externalDatabaseIds?: string[] } | null }>(
      `SELECT name, spec, applied_spec AS applied FROM managed_resources WHERE environment_id = $1 AND resource_type IN ('service', 'job') ORDER BY name`,
      [source.environment.id]);
    expect(rows.map(row => [row.name, row.spec.externalDatabaseIds, row.applied?.externalDatabaseIds])).toEqual([
      ['migrate', [known.id], undefined],
      ['web', [known.id], [known.id]],
    ]);
  });

  test('a service whose automatic promotion was paused stays paused', async () => {
    const target = await project('paused');
    const location = bucket(`${target.projectId}-soldeck-state`);
    const source = recordsSource(target.projectId);
    source.resources[0].trafficPaused = true;
    source.resources[0].trafficPausedReason = 'rollout_recovery';
    const copy = await writeCopy(location, source);
    expect(await rebuild(target.id, location, copy)).toMatchObject({ status: 'succeeded',
      result: { notes: expect.arrayContaining([expect.stringContaining('Automatic promotion stays paused for web')]) } });
    const { rows: [control] } = await harness.pool.query(`SELECT auto_promote_paused AS paused, paused_reason AS reason
      FROM service_traffic_controls WHERE organization_id = $1 AND project_id = $2 AND region = 'us-central1' AND native_name = 'web'`,
    [org, target.projectId]);
    expect(control).toEqual({ paused: true, reason: 'rollout_recovery' });
  });
});

describe('compareStateWithRecords for load balancer parts, firewall policies and private DNS zones', () => {
  test('refuses a stale copy that lacks applied load balancer parts, firewall policy or private DNS zone, and accepts one that has them', () => {
    const source = recordsSource('acme-lb-fw-dns');
    const [web] = source.resources;
    const apiId = randomUUID();
    const apiSpec = { name: 'api', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 2, ingress: 'private', invokers: ['web'] };
    const lbState = JSON.stringify({
      version: 4,
      resources: [
        { mode: 'managed', type: 'google_cloud_run_v2_service', name: 'services', instances: [
          { index_key: web.id, attributes: { name: 'web' } },
          { index_key: apiId, attributes: { name: 'api' } },
        ] },
        { mode: 'managed', type: 'google_compute_global_address', name: 'lb', instances: [{ index_key: 0, attributes: { name: 'prod-lb' } }] },
        { mode: 'managed', type: 'google_compute_region_network_endpoint_group', name: 'lb', instances: [{ index_key: web.id, attributes: { name: 'sdl-web' } }] },
        { mode: 'managed', type: 'google_compute_backend_service', name: 'lb', instances: [{ index_key: web.id, attributes: { name: 'sdl-web' } }] },
        { mode: 'managed', type: 'google_compute_managed_ssl_certificate', name: 'lb', instances: [{ index_key: 'app.example.com', attributes: { name: 'sdc-app' } }] },
        { mode: 'managed', type: 'google_compute_url_map', name: 'lb', instances: [{ index_key: 0, attributes: { name: 'prod-lb' } }] },
        { mode: 'managed', type: 'google_compute_target_https_proxy', name: 'lb', instances: [{ index_key: 0, attributes: { name: 'prod-lb' } }] },
        { mode: 'managed', type: 'google_compute_global_forwarding_rule', name: 'lb_https', instances: [{ index_key: 0, attributes: { name: 'prod-lb-https' } }] },
        { mode: 'managed', type: 'google_compute_url_map', name: 'lb_redirect', instances: [{ index_key: 0, attributes: { name: 'prod-lb-redirect' } }] },
        { mode: 'managed', type: 'google_compute_target_http_proxy', name: 'lb_redirect', instances: [{ index_key: 0, attributes: { name: 'prod-lb-redirect' } }] },
        { mode: 'managed', type: 'google_compute_global_forwarding_rule', name: 'lb_http', instances: [{ index_key: 0, attributes: { name: 'prod-lb-http' } }] },
        { mode: 'managed', type: 'google_dns_record_set', name: 'lb', instances: [{ index_key: 'app.example.com', attributes: { name: 'app.example.com.' } }] },
        { mode: 'managed', type: 'google_compute_security_policy', name: 'firewall', instances: [{ index_key: web.id, attributes: { name: 'sdf-web' } }] },
        { mode: 'managed', type: 'google_dns_managed_zone', name: 'run_app', instances: [{ index_key: 0, attributes: { name: 'prod-run-app' } }] },
        { mode: 'managed', type: 'google_dns_record_set', name: 'run_app', instances: [{ index_key: 0, attributes: { name: 'run.app.' } }] },
        { mode: 'managed', type: 'google_dns_record_set', name: 'run_app_wildcard', instances: [{ index_key: 0, attributes: { name: '*.run.app.' } }] },
      ],
    });

    // Stale copy: web has no domains or firewall, and api has no private callers.
    const staleSource: EnvironmentRecordsSource = {
      ...source,
      resources: [
        web,
        { id: apiId, resourceType: 'service', name: 'api', computeDriver: 'cloud_run', status: 'healthy',
          spec: { ...apiSpec, invokers: [] }, appliedSpec: { ...apiSpec, invokers: [] }, adoption: null, deploymentSource: null },
      ],
    };
    const staleRecords = buildEnvironmentRecords({ ...staleSource, stateGeneration: '1' });
    const staleCheck = compareStateWithRecords({ bytes: lbState, generation: '2' }, staleRecords);
    expect(staleCheck.unknownResources).toEqual([
      'DNS record app.example.com.',
      'HTTPS certificate sdc-app',
      'firewall policy sdf-web',
      'load balancer HTTP forwarding rule prod-lb-http',
      'load balancer HTTP proxy prod-lb-redirect',
      'load balancer HTTP redirect map prod-lb-redirect',
      'load balancer HTTPS forwarding rule prod-lb-https',
      'load balancer HTTPS proxy prod-lb',
      'load balancer URL map prod-lb',
      'load balancer address prod-lb',
      'load balancer backend service sdl-web',
      'load balancer network endpoint group sdl-web',
      'private DNS record *.run.app.',
      'private DNS record run.app.',
      'private DNS zone prod-run-app',
    ]);

    // Current copy: web has the domain, DNS zone and firewall applied, and api has web as a private caller.
    const webWithAll = {
      ...(web.appliedSpec as Record<string, unknown>),
      domains: ['app.example.com'],
      dnsZone: 'example-com',
      firewall: { rules: [{ action: 'block', match: 'ip', ranges: ['203.0.113.0/24'] }], otherwise: 'allow' },
    };
    const currentSource: EnvironmentRecordsSource = {
      ...source,
      resources: [
        { ...web, spec: webWithAll, appliedSpec: webWithAll },
        { id: apiId, resourceType: 'service', name: 'api', computeDriver: 'cloud_run', status: 'healthy',
          spec: apiSpec, appliedSpec: apiSpec, adoption: null, deploymentSource: null },
      ],
    };
    const currentRecords = buildEnvironmentRecords({ ...currentSource, stateGeneration: '2' });
    const currentCheck = compareStateWithRecords({ bytes: lbState, generation: '2' }, currentRecords);
    expect(currentCheck.unknownResources).toEqual([]);
    expect(currentCheck.changedSinceCopy).toBe(false);
  });
});
