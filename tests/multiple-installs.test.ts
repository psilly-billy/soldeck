import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { describeLiveService } from '../apps/worker/src/gcp-adoption-reader';
import { FakeBucketsAdapter } from '../packages/gcp/src/fakes/gcp-buckets';
import { FakeDatabaseAdminAdapter } from '../packages/gcp/src/fakes/gcp-database-admin';
import { FakeJobsAdapter } from '../packages/gcp/src/fakes/gcp-jobs';
import { FakeServiceDomainsAdapter } from '../packages/gcp/src/fakes/gcp-service-domains';
import {
  FOREIGN_INSTALL_REFUSAL, HOLDS_SOLDECK_STATE_REFUSAL, projectApiLocks, type CloudAuditItem,
} from '../packages/core/src';
import { FakeDay2OperationsAdapter } from '../packages/core/src/fakes/operations';
import { applications, buckets, DEFAULT_ORGANIZATION_ID, externalResources, jobs, resourceAdoption } from '../packages/db/src';
import { projectApiUsage } from '../packages/db/src/apis';
import { relabelForeignInstallItems } from '../packages/db/src/audit-teardown';
import { admitExternalBucketDelete, runBucketOperation } from '../packages/db/src/bucket-operations';
import { FOREIGN_INSTALL_BUCKET_WARNING } from '../packages/db/src/buckets';
import { databaseAdministration } from '../packages/db/src/database-admin';
import { resolveDatabaseTarget } from '../packages/db/src/database-targets';
import { resolveExternalDatabaseIdentities } from '../packages/db/src/external-database-bindings';
import { classifySoldeckLabelled } from '../packages/db/src/external-resources';
import { DAY2_OPERATION_QUEUE, day2Operations, runOperationsWorker } from '../packages/db/src/operations';
import { serviceDomains } from '../packages/db/src/service-domains';
import { bucketAdmin, bucketDeleteRequest, bucketMetadata, objectVersion } from './bucket-fixtures';
import { createHarness } from './harness';

let harness: Awaited<ReturnType<typeof createHarness>>;
const org = DEFAULT_ORGANIZATION_ID;
const admin = { organizationId: org, actor: 'admin@example.test' };
const port = new FakeBucketsAdapter();
const labels = (env: string | null) => ({ 'managed-by': 'soldeck', 'soldeck-org': org, ...(env ? { 'soldeck-env': env } : {}) });

beforeAll(async () => {
  harness = await createHarness();
}, 30_000);
afterAll(async () => { await harness?.close(); }, 20_000);

async function project(suffix: string) {
  const projectId = `mi-${suffix}`.slice(0, 30).replace(/-$/, 'x');
  const target = await harness.targets.register({ projectId, displayName: projectId, defaultRegion: 'us-central1' });
  const store = applications(harness.pool, org);
  const app = await store.createApplication({ name: `App ${suffix}` });
  const environment = await store.createEnvironment(app.id, { name: 'dev', cloudTargetId: target.id, protectionTier: 'standard' });
  return { projectId, target, environment };
}

async function external(cloudTargetId: string, type: string, name: string, metadata: object = {}, region = 'us-central1') {
  const { rows: [{ id }] } = await harness.pool.query<{ id: string }>(`
    INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region, metadata)
    VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, [org, cloudTargetId, type, name, region, metadata]);
  return id;
}

const foreignMetadata = (extra: object = {}) => ({ soldeckInstall: 'other', labels: labels(randomUUID()), ...extra });

describe('G3: a bucket holding Soldeck state is deleted only once the user confirms', () => {
  async function bucketFixture(suffix: string, objects: ReturnType<typeof objectVersion>[] = []) {
    const { target, projectId } = await project(`b-${suffix}`);
    const name = `multi-install-bucket-${suffix}`;
    const metadata = bucketMetadata(name);
    metadata.identity.projectId = projectId;
    port.seedBucket(metadata, objects);
    const id = await external(target.id, 'bucket', name, {}, 'US');
    const input = { ...bucketDeleteRequest(name), expectedIdentity: metadata.identity, emptyBeforeDelete: true };
    return { id, name, input, target, metadata };
  }

  async function admitAndRun(id: string, input: object, before?: () => void) {
    const enqueue = vi.fn(async () => {});
    const operationId = await admitExternalBucketDelete(harness.pool, harness.boss, bucketAdmin, port, id, input, enqueue);
    before?.();
    const lease = randomUUID();
    await harness.pool.query(`UPDATE operations SET status = 'running', worker_lease_token = $2,
      worker_lease_expires_at = clock_timestamp() + interval '120 seconds' WHERE id = $1`, [operationId, lease]);
    const operation = await day2Operations(harness.pool, harness.boss, bucketAdmin).getOperation(operationId);
    await runBucketOperation(harness.pool, harness.boss, port,
      { ...operation, operationType: operation.operationType as 'bucket_empty_and_delete' }, lease, enqueue);
    const { rows: [row] } = await harness.pool.query(
      'SELECT status, error_message AS "errorMessage", result, reconciliation FROM operations WHERE id = $1', [operationId]);
    return row;
  }

  const deletions = (name: string) => port.calls.filter(call => call.bucketName === name &&
    (call.method === 'deleteObjectVersion' || call.method === 'deleteBucket'));

  test('admission asks before deleting a bucket that holds Soldeck state, under either prefix', async () => {
    const current = await bucketFixture('admit-current', [objectVersion('soldeck/org/env/default.tfstate')]);
    await expect(admitExternalBucketDelete(harness.pool, harness.boss, bucketAdmin, port, current.id, current.input, vi.fn(async () => {})))
      .rejects.toMatchObject({ code: 'confirmation_required', status: 409, warnings: [
        { code: 'state_bucket', message: HOLDS_SOLDECK_STATE_REFUSAL }, expect.objectContaining({ code: 'not_empty' }),
      ] });
    const artifacts = await bucketFixture('admit-artifacts', [{ ...objectVersion('soldeck-artifacts/plans/x'), timeDeleted: '2026-01-01T00:00:00Z' }]);
    await expect(admitExternalBucketDelete(harness.pool, harness.boss, bucketAdmin, port, artifacts.id, artifacts.input, vi.fn(async () => {})))
      .rejects.toMatchObject({ code: 'confirmation_required', warnings: expect.arrayContaining([expect.objectContaining({ code: 'state_bucket' })]) });
    expect(deletions(current.name)).toHaveLength(0);
    expect(deletions(artifacts.name)).toHaveLength(0);
  }, 20_000);

  test('the worker stops when state appears after admission, including noncurrent-only, and deletes nothing', async () => {
    for (const [suffix, object] of [
      ['worker-current', objectVersion('soldeck/00000000-0000-4000-8000-000000000001/env/default.tfstate')],
      ['worker-noncurrent', { ...objectVersion('soldeck-artifacts/iam-ledger/a/b/p.json'), timeDeleted: '2026-01-01T00:00:00Z' }],
    ] as const) {
      const { id, name, input, metadata } = await bucketFixture(suffix, [objectVersion('data/a.csv')]);
      const row = await admitAndRun(id, { ...input, confirmOverrides: ['not_empty'] },
        () => port.seedBucket(metadata, [objectVersion('data/a.csv'), object]));
      expect(row).toMatchObject({ status: 'failed', errorMessage: expect.stringContaining(HOLDS_SOLDECK_STATE_REFUSAL), reconciliation: null });
      expect(row.result).toMatchObject({ errorCode: 'confirmation_required', partialDeletion: false, deletedGenerationCount: 0 });
      expect(deletions(name)).toHaveLength(0);
      const left = await port.listObjectVersions({ projectId: metadata.identity.projectId, bucketName: name }, { maxResults: 10 });
      expect(left.items).toHaveLength(2);
    }
  }, 30_000);

  test('the worker stops when the state check itself fails and the user did not accept that', async () => {
    const { id, name, input } = await bucketFixture('worker-list-fails', [objectVersion('data/a.csv')]);
    const row = await admitAndRun(id, { ...input, confirmOverrides: ['not_empty'] }, () => {
      port.failures.set('listObjectVersions', [new (class extends Error {})('boom') as never]);
    });
    expect(row).toMatchObject({ status: 'failed', reconciliation: null });
    expect(row.errorMessage).toContain('could not check whether this bucket holds its records');
    expect(row.result).toMatchObject({ errorCode: 'confirmation_required', partialDeletion: false });
    expect(deletions(name)).toHaveLength(0);
  }, 20_000);

  test('confirmed, a bucket holding Soldeck state is emptied and deleted', async () => {
    const { id, name, input } = await bucketFixture('worker-confirmed', [objectVersion('soldeck/org/env/default.tfstate')]);
    const enqueue = vi.fn(async () => {});
    const operationId = await admitExternalBucketDelete(harness.pool, harness.boss, bucketAdmin, port, id,
      { ...input, confirmOverrides: ['state_bucket', 'not_empty'] }, enqueue);
    for (let slice = 0; slice < 6; slice += 1) {
      const lease = randomUUID();
      await harness.pool.query(`UPDATE operations SET status = 'running', worker_lease_token = $2,
        worker_lease_expires_at = clock_timestamp() + interval '120 seconds', reconcile_after = NULL WHERE id = $1 AND status IN ('queued', 'running')`,
      [operationId, lease]);
      const operation = await day2Operations(harness.pool, harness.boss, bucketAdmin).getOperation(operationId);
      if (operation.status !== 'running') break;
      await runBucketOperation(harness.pool, harness.boss, port,
        { ...operation, operationType: operation.operationType as 'bucket_empty_and_delete' }, lease, enqueue);
    }
    const { rows: [row] } = await harness.pool.query('SELECT status FROM operations WHERE id = $1', [operationId]);
    expect(row.status).toBe('succeeded');
    expect(deletions(name).some(call => call.method === 'deleteBucket')).toBe(true);
  }, 30_000);

  test('the worker proceeds when the bucket holds no Soldeck state', async () => {
    const { id, name, input } = await bucketFixture('worker-clean', [objectVersion('soldeckish/not-state.txt'), objectVersion('data/a.csv')]);
    const enqueue = vi.fn(async () => {});
    const operationId = await admitExternalBucketDelete(harness.pool, harness.boss, bucketAdmin, port, id,
      { ...input, confirmOverrides: ['not_empty'] }, enqueue);
    for (let slice = 0; slice < 6; slice += 1) {
      const lease = randomUUID();
      await harness.pool.query(`UPDATE operations SET status = 'running', worker_lease_token = $2,
        worker_lease_expires_at = clock_timestamp() + interval '120 seconds', reconcile_after = NULL WHERE id = $1 AND status IN ('queued', 'running')`,
      [operationId, lease]);
      const operation = await day2Operations(harness.pool, harness.boss, bucketAdmin).getOperation(operationId);
      if (operation.status !== 'running') break;
      await runBucketOperation(harness.pool, harness.boss, port,
        { ...operation, operationType: operation.operationType as 'bucket_empty_and_delete' }, lease, enqueue);
    }
    const { rows: [row] } = await harness.pool.query('SELECT status FROM operations WHERE id = $1', [operationId]);
    expect(row.status).toBe('succeeded');
    expect(deletions(name).some(call => call.method === 'deleteBucket')).toBe(true);
    const probes = port.calls.filter(call => call.bucketName === name && call.method === 'listObjectVersions' &&
      (call.input as { prefix?: string }).prefix);
    expect(probes.map(call => (call.input as { prefix: string; maxResults: number }))).toEqual(expect.arrayContaining([
      expect.objectContaining({ prefix: 'soldeck/', maxResults: 1 }),
      expect.objectContaining({ prefix: 'soldeck-artifacts/', maxResults: 1 }),
    ]));
  }, 30_000);

  test('discovery\'s "holds Soldeck state" flag shows in the UI as a state_bucket warning', async () => {
    const { target } = await project('bucket-flag');
    const id = await external(target.id, 'bucket', 'multi-install-legacy-tfstate', { holdsSoldeckState: true }, 'US');
    const detail = await buckets(harness.pool, bucketAdmin, port).detail('external', id);
    expect(detail.system).toMatchObject({ role: 'holds_state', label: 'Holds Soldeck records', reason: HOLDS_SOLDECK_STATE_REFUSAL });
    expect(detail.capability).toMatchObject({ canDelete: true, reason: HOLDS_SOLDECK_STATE_REFUSAL,
      warnings: [{ code: 'state_bucket', message: HOLDS_SOLDECK_STATE_REFUSAL }] });
    const [listed] = (await externalResources(harness.pool, harness.boss, org).listForCloudTarget(target.id));
    expect(listed.system?.role).toBe('holds_state');
  });
});

describe('G2: resources managed by another Soldeck install', () => {
  test('discovery keeps another install\'s resources read-only and drops this install\'s own', async () => {
    const { target, environment } = await project('classify');
    const store = applications(harness.pool, org);
    const app = await store.createApplication({ name: 'Classify deleted' });
    const deleted = await store.createEnvironment(app.id, { name: 'gone', cloudTargetId: target.id, protectionTier: 'standard' });
    await store.deleteEnvironment(deleted.id, { confirmationText: 'gone' });
    expect((await harness.pool.query('SELECT 1 FROM environments WHERE id = $1', [deleted.id])).rowCount).toBe(0);
    // An environment mid-teardown is still an environment of this install.
    await harness.pool.query(`INSERT INTO environment_teardowns (organization_id, environment_id, status)
      VALUES ($1, $2, 'destroying')`, [org, environment.id]);
    const foreignEnv = randomUUID();
    const item = (name: string, metadata: Record<string, unknown>) =>
      ({ resourceType: 'database' as const, nativeName: name, region: 'us-central1', status: 'running', metadata });
    const result = await classifySoldeckLabelled(harness.pool, [
      item('unlabelled', { labels: { team: 'x' } }),
      item('ours', { labels: labels(environment.id) }),
      item('ours-upper', { labels: labels(environment.id.toUpperCase()) }),
      item('ours-deleted-env', { labels: labels(deleted.id) }),
      item('theirs', { labels: labels(foreignEnv) }),
      item('no-env-label', { labels: labels(null) }),
    ]);
    expect(result.map(resource => [resource.nativeName, resource.metadata.soldeckInstall ?? null])).toEqual([
      ['unlabelled', null], ['theirs', 'other'], ['no-env-label', 'other'],
    ]);

    const id = await external(target.id, 'database', 'theirs', result[1].metadata);
    const listed = (await externalResources(harness.pool, harness.boss, org).listForCloudTarget(target.id))
      .find(resource => resource.id === id);
    expect(listed?.foreignInstall).toEqual({
      label: 'Managed by another Soldeck install', reason: expect.stringContaining('read-only'), environmentId: foreignEnv,
    });
  });

  test('every mutation path refuses a foreign-managed resource', async () => {
    const { projectId, target, environment } = await project('refuse');
    const ids = {
      service: await external(target.id, 'service', 'their-api', foreignMetadata()),
      job: await external(target.id, 'job', 'their-job', foreignMetadata()),
      secret: await external(target.id, 'secret', 'their-secret', foreignMetadata(), 'global'),
      database: await external(target.id, 'database', 'their-db', foreignMetadata({ databaseVersion: 'POSTGRES_16' })),
      bucket: await external(target.id, 'bucket', 'their-bucket', foreignMetadata(), 'US'),
      // Only the labels (no discovery flag): refused as well.
      labelledOnly: await external(target.id, 'service', 'their-labelled', { labels: labels(randomUUID()) }),
    };
    const cloud = new FakeDay2OperationsAdapter();
    const operations = day2Operations(harness.pool, harness.boss, admin, cloud);

    // Adoption / import (C1), at request time.
    const adoption = resourceAdoption(harness.pool, harness.boss, admin);
    for (const id of [ids.service, ids.labelledOnly]) {
      await expect(adoption.adopt(id, randomUUID(), environment.id))
        .rejects.toMatchObject({ status: 409, code: 'foreign_install_resource', message: FOREIGN_INSTALL_REFUSAL });
    }
    // Adoption, worker side: the live service's labels block the preview.
    const live = describeLiveService({ projectId, region: 'us-central1', nativeName: 'their-api' }, {
      name: `projects/${projectId}/locations/us-central1/services/their-api`, uid: 'u', etag: 'e', labels: labels(randomUUID()),
    } as never);
    expect(live.limitations).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: 'labels', severity: 'blocking', explanation: FOREIGN_INSTALL_REFUSAL }),
    ]));

    // Service traffic / external writes, domains.
    await expect(operations.setExternalServiceWritesEnabled(ids.service, true)).rejects.toThrow(FOREIGN_INSTALL_REFUSAL);
    const domains = serviceDomains(harness.pool, admin, new FakeServiceDomainsAdapter(() => 0));
    expect((await domains.list('external', ids.service)).capability).toMatchObject({ canMutate: false, reason: FOREIGN_INSTALL_REFUSAL });
    await expect(domains.create('external', ids.service, { domain: 'their.example.test', confirmed: true }))
      .rejects.toMatchObject({ message: FOREIGN_INSTALL_REFUSAL });

    // Database operations, database administration, binding to a service.
    await expect(operations.requestDatabaseOperation('db_restart', 'external', ids.database, {})).rejects.toThrow(FOREIGN_INSTALL_REFUSAL);
    await expect(operations.triggerDatabaseBackup('external', ids.database)).rejects.toThrow(FOREIGN_INSTALL_REFUSAL);
    await expect(resolveDatabaseTarget(harness.pool, org, ids.database)).rejects.toMatchObject({ status: 409, message: FOREIGN_INSTALL_REFUSAL });
    const sql = databaseAdministration(harness.pool, admin, new FakeDatabaseAdminAdapter());
    await expect(sql.createDatabase(ids.database, { name: 'analytics' })).rejects.toMatchObject({ status: 409 });
    const client = await harness.pool.connect();
    try {
      await client.query('BEGIN');
      await expect(resolveExternalDatabaseIdentities(client, org, environment.id, [ids.database])).rejects.toThrow('unavailable');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }

    // Secrets.
    await expect(operations.rotateExternalSecret(ids.secret, 'new-value', cloud)).rejects.toThrow(FOREIGN_INSTALL_REFUSAL);

    // Jobs: run, cancel, schedule; the detail shows why.
    const jobPort = new FakeJobsAdapter();
    const jobStore = jobs(harness.pool, admin, jobPort);
    await expect(jobStore.run('external', ids.job, { externalWriteConfirmed: true }))
      .rejects.toMatchObject({ status: 409, code: 'foreign_install_resource' });
    await expect(jobStore.schedule('external', ids.job, {
      action: 'pause', schedulerName: `projects/${projectId}/locations/us-central1/jobs/x`, externalWriteConfirmed: true,
    })).rejects.toMatchObject({ code: expect.stringMatching(/foreign_install_resource|invalid_request/) });
    expect((await jobStore.detail('external', ids.job)).capability).toMatchObject({ reason: FOREIGN_INSTALL_REFUSAL });

    // Buckets: another install's bucket is an in_use warning at admission and in the detail; the worker re-checks (see below).
    const theirBucket = bucketMetadata('their-bucket');
    theirBucket.identity.projectId = projectId;
    port.seedBucket(theirBucket, []);
    await expect(admitExternalBucketDelete(harness.pool, harness.boss, bucketAdmin, port, ids.bucket,
      { ...bucketDeleteRequest('their-bucket'), expectedIdentity: theirBucket.identity }, vi.fn(async () => {})))
      .rejects.toMatchObject({ status: 409, code: 'confirmation_required', warnings: [{ code: 'in_use', message: FOREIGN_INSTALL_BUCKET_WARNING }] });
    expect((await buckets(harness.pool, bucketAdmin, port).detail('external', ids.bucket)).capability)
      .toMatchObject({ canDelete: true, warnings: [{ code: 'in_use', message: FOREIGN_INSTALL_BUCKET_WARNING }] });
  }, 30_000);

  test('the operations worker fails an admitted operation whose target turned out to be another install\'s', async () => {
    const { target } = await project('worker-gate');
    const id = await external(target.id, 'database', 'later-theirs', { databaseVersion: 'POSTGRES_16' });
    const cloud = new FakeDay2OperationsAdapter();
    const operation = await day2Operations(harness.pool, harness.boss, admin, cloud)
      .requestDatabaseOperation('db_restart', 'external', id, {});
    // Discovery reclassifies it before the worker runs.
    await harness.pool.query(`UPDATE external_resources SET metadata = $2 WHERE id = $1`, [id, foreignMetadata()]);
    await runOperationsWorker(harness.pool, harness.boss, cloud, port);
    if (operation.status === 'awaiting_confirmation') {
      await harness.boss.send(DAY2_OPERATION_QUEUE, { organizationId: org, operationId: operation.id });
    }
    await expect.poll(async () => (await harness.pool.query(
      'SELECT status, error_message AS "errorMessage" FROM operations WHERE id = $1', [operation.id])).rows[0], { timeout: 15_000 })
      .toMatchObject({ status: 'failed', errorMessage: FOREIGN_INSTALL_REFUSAL });
  }, 30_000);

  test('the worker stops a bucket deletion whose live labels now say another install manages it', async () => {
    const { target, projectId } = await project('bucket-live-labels');
    const name = 'multi-install-live-labelled';
    const metadata = bucketMetadata(name);
    metadata.identity.projectId = projectId;
    port.seedBucket(metadata, []);
    const id = await external(target.id, 'bucket', name, {}, 'US');
    const input = { ...bucketDeleteRequest(name), expectedIdentity: metadata.identity };
    const enqueue = vi.fn(async () => {});
    const operationId = await admitExternalBucketDelete(harness.pool, harness.boss, bucketAdmin, port, id, input, enqueue);
    port.seedBucket({ ...metadata, labels: labels(randomUUID()) }, []);
    const lease = randomUUID();
    await harness.pool.query(`UPDATE operations SET status = 'running', worker_lease_token = $2,
      worker_lease_expires_at = clock_timestamp() + interval '120 seconds' WHERE id = $1`, [operationId, lease]);
    const operation = await day2Operations(harness.pool, harness.boss, bucketAdmin).getOperation(operationId);
    await runBucketOperation(harness.pool, harness.boss, port, { ...operation, operationType: 'bucket_delete' }, lease, enqueue);
    const { rows: [row] } = await harness.pool.query('SELECT status, error_message AS "errorMessage" FROM operations WHERE id = $1', [operationId]);
    expect(row).toMatchObject({ status: 'failed', errorMessage: expect.stringContaining(FOREIGN_INSTALL_BUCKET_WARNING) });
    expect(port.calls.some(call => call.bucketName === name && call.method === 'deleteBucket')).toBe(false);
  }, 20_000);

  test('projectApiUsage counts another install\'s resources and keeps their APIs locked', async () => {
    const { projectId, target } = await project('apis');
    await external(target.id, 'job', 'their-nightly', foreignMetadata());
    await external(target.id, 'database', 'their-db', foreignMetadata());
    const usage = await projectApiUsage(harness.pool, projectId);
    expect(usage.otherInstall).toEqual({ services: 0, jobs: 1, databases: 1, secrets: 0, buckets: 0 });
    // Not counted as this install's (or plain external) usage.
    expect(usage.workloads).toEqual({ services: 0, jobs: 0 });
    expect(usage.databases).toBe(0);
    const locks = projectApiLocks(usage);
    expect(locks['cloudscheduler.googleapis.com']).toBe('May run the schedule of 1 job managed by another Soldeck install in this project.');
    expect(locks['servicenetworking.googleapis.com']).toContain('managed by another Soldeck install');
    expect(locks['cloudbuild.googleapis.com']).toContain('managed by another Soldeck install');
    expect(locks['sqladmin.googleapis.com']).toContain('Used by 1 database managed by another Soldeck install');
  });

  test('the cost audit calls another install\'s resources by name, not "potential orphan"', async () => {
    const { environment } = await project('audit');
    const orphan = (name: string, environmentId: string | null): CloudAuditItem => ({
      resourceType: 'service', nativeName: name, region: 'us-central1', ownership: 'managed', billable: true,
      driftOrOrphan: true, environmentId, notes: 'Labeled managed-by=soldeck in GCP but not tracked as an active Managed Resource in Soldeck (potential orphan).',
    });
    const items = await relabelForeignInstallItems(harness.pool, [
      orphan('ours-orphan', environment.id), orphan('theirs', randomUUID()),
    ], []);
    expect(items[0]).toMatchObject({ ownership: 'managed', driftOrOrphan: true, notes: expect.stringContaining('potential orphan') });
    expect(items[1]).toMatchObject({ ownership: 'external', driftOrOrphan: false, notes: expect.stringContaining('Managed by another Soldeck install') });
  });
});
