import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { FakeDatabaseAdminAdapter } from '../apps/worker/src/gcp-database-admin';
import { assertDatabaseRecoveryWindow, parseDatabasePointInTime } from '../packages/core/src/database-recovery';
import { FakeDay2OperationsAdapter, parseDatabaseTransferParameters } from '../packages/core/src/operations';
import { applications, createDatabase, databaseAdministration, DEFAULT_ORGANIZATION_ID as org } from '../packages/db/src/index';
import { day2Operations } from '../packages/db/src/operations';
import { cloudAuditsAndTeardown } from '../packages/db/src/audit-teardown';
import { managedExtras } from '../packages/db/src/managed-extras';
import { createHarness } from './harness';

const now = new Date('2026-01-01T00:00:00Z');
const past = '2025-01-01T00:00:00';
test.each(Array.from({ length: 10 }, (_, count) => count))('accepts a recovery time with %i fractional digits', count => {
  const time = past + (count ? '.' + '123456789'.slice(0, count) : '') + 'Z';
  expect(parseDatabasePointInTime(time, now)).toBe(time);
});
test.each(['2025-02-29T00:00:00Z', '2025-01-01T00:00:00+00:00', past + '.1234567890Z',
  past + '.', '2026-01-01T00:00:00.000000001Z', null])('rejects invalid recovery timestamp %j', time => {
  expect(() => parseDatabasePointInTime(time, now)).toThrow();
});
test('supports latest cloning and compares recovery boundaries at nanosecond precision', () => {
  expect(parseDatabasePointInTime(undefined, now)).toBeUndefined();
  const window = {
    enabled: true, transactionLogRetentionDays: 7, boundsSource: 'provider' as const,
    earliestRecoveryTime: past + '.000000002Z', latestRecoveryTime: past + '.000000004Z',
  };
  for (const endpoint of [window.earliestRecoveryTime, window.latestRecoveryTime]) {
    expect(() => assertDatabaseRecoveryWindow(endpoint, window, now)).not.toThrow();
  }
  for (const outside of [past + '.000000001Z', past + '.000000005Z']) {
    expect(() => assertDatabaseRecoveryWindow(outside, window, now)).toThrow('outside');
  }
  expect(() => assertDatabaseRecoveryWindow(past + 'Z', {
    ...window, boundsSource: 'unknown', earliestRecoveryTime: null, latestRecoveryTime: null,
  }, now)).not.toThrow();
});

const transfer = { gsUri: 'gs://test-bucket/folder/data', databaseName: 'database', fileType: 'SQL' };
test('accepts SQL and CSV transfer options with bounded identifiers', () => {
  expect(parseDatabaseTransferParameters(transfer)).toEqual(transfer);
  const csv = { ...transfer, fileType: 'CSV', tableName: 'public.' + 't'.repeat(63), databaseName: 'd'.repeat(63) };
  expect(parseDatabaseTransferParameters(csv)).toEqual(csv);
});
test.each([
  { fileType: 'CSV' }, { tableName: 'public.table' }, { databaseName: 'd'.repeat(64) },
  { fileType: 'CSV', tableName: 't'.repeat(64) }, { fileType: 'CSV', tableName: 'public.t;DROP TABLE t' },
  ...['gs://ab/file', 'gs://Upper-case/file', 'gs://bucket..name/file',
    'gs://test-bucket/../file', 'gs://test-bucket/a%2Fb', 'gs://test-bucket/a%5Cb',
    'gs://test-bucket/file?query', 'gs://test-bucket/file\0', 'gs://test-bucket/folder/'].map(gsUri => ({ gsUri })),
])('rejects unsafe transfer options %j', fields => {
  expect(() => parseDatabaseTransferParameters({ ...transfer, ...fields })).toThrow();
});

let harness: Awaited<ReturnType<typeof createHarness>>;
beforeAll(async () => { harness = await createHarness(); }, 30_000);
afterAll(async () => { await harness?.close(); }, 20_000);


type AdminService = ReturnType<typeof databaseAdministration>;
const password = 'matrix-test-password';
const mutationCases = {
  'create-database': (service: AdminService, id: string) => service.createDatabase(id, { name: 'new_db' }),
  'delete-database': (service: AdminService, id: string) => service.deleteDatabase(id, { name: 'existing_db' }),
  'create-user': (service: AdminService, id: string) => service.createUser(id, { name: 'new_user', password }),
  'delete-user': (service: AdminService, id: string) => service.deleteUser(id, { name: 'existing_user' }),
  // rotate-password uses the prepared maintenance cutover flow tested in tests/database-cutover.test.ts
};
test.each(Object.entries(mutationCases))('%s excludes competing operations and keeps the only connection available', async (name, mutate) => {
  const projectId = 'matrix-' + name;
  const target = await harness.targets.register({
    projectId, displayName: name, defaultRegion: 'us-central1',
  });
  const apps = applications(harness.pool, org);
  const app = await apps.createApplication({ name });
  const env = await apps.createEnvironment(app.id, { name: 'staging', cloudTargetId: target.id, protectionTier: 'standard' });
  const id = randomUUID();
  const replica = randomUUID();
  await harness.pool.query(`INSERT INTO managed_resources (organization_id,environment_id,id,resource_type,name,spec,applied_spec,status)
    VALUES ($1,$2,$3,'database','main-db','{}','{}','healthy')`, [org, env.id, id]);
  await harness.pool.query(`INSERT INTO external_resources (organization_id,cloud_target_id,id,resource_type,native_name,region)
    VALUES ($1,$2,$3,'database','replica','us-central1')`, [org, target.id, replica]);
  const port = new FakeDatabaseAdminAdapter();
  const actor = { actor: 'matrix-operator', organizationId: org } as const;
  const pool = createDatabase(harness.pool.options.connectionString!);
  pool.options.max = 1;
  const admin = databaseAdministration(pool, actor, port);
  try {
    await admin.createDatabase(id, { name: 'existing_db' });
    await admin.createUser(id, { name: 'existing_user', password });

    let markStarted!: () => void;
    let unblockProvider!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const release = new Promise<void>(resolve => { unblockProvider = resolve; });
    const submit = port.submitMutation.bind(port);
    port.submitMutation = async (...args) => {
      markStarted();
      await release;
      return submit(...args);
    };

    const opsPort = new FakeDay2OperationsAdapter();
    opsPort.externalReplicaMasters.set(projectId + '/replica', 'main-db');
    const ops = day2Operations(harness.pool, harness.boss, actor, opsPort);
    const structural = managedExtras(harness.pool, harness.boss, org);
    const teardown = cloudAuditsAndTeardown(harness.pool, harness.boss, org);
    const pending = mutate(admin, id);
    try {
      await Promise.race([started, pending.then(() => { throw new Error('Mutation completed before submission.'); })]);
      expect(pool.idleCount).toBe(1);
      await expect(admin.createDatabase(id, { name: 'competing_db' })).rejects.toMatchObject({ status: 409 });
      const competingOperations = [
        () => ops.requestDatabaseOperation('db_stop', 'managed', id, {}),
        () => ops.requestDatabaseRestore(env.id, id, randomUUID()),
        () => ops.requestDatabaseClone('managed', id, env.id, 'clone-db'),
        () => ops.requestDatabaseOperation('db_promote_replica', 'external', replica, {}),
      ];
      for (const requestOperation of competingOperations) {
        await expect(requestOperation()).rejects.toThrow('active operation');
      }
      await expect(structural.upsertDatabase(env.id, {
        name: 'new-instance', postgresVersion: 'POSTGRES_16', tierPreset: 'small', storageGb: 20,
      })).rejects.toThrow('administration mutation');
      await expect(teardown.requestTeardown(env.id, undefined, new Set(['permanent_delete']))).rejects.toThrow('administration mutation');
    } finally {
      unblockProvider();
      await expect(pending).resolves.toMatchObject({ mutation: { status: 'succeeded' } });
    }
    await expect(admin.createDatabase(id, { name: 'competing_db' })).resolves.toMatchObject({ name: 'competing_db' });
    await expect(admin.listMutations(id)).resolves.toHaveLength(4);
  } finally {
    await pool.end();
  }
});

test('exactly one simultaneous confirmation queues a protected stop', async () => {
  const target = await harness.targets.register({
    projectId: 'matrix-confirm-race', displayName: 'Confirmation race', defaultRegion: 'us-central1',
  });
  const apps = applications(harness.pool, org);
  const app = await apps.createApplication({ name: 'confirmation-race' });
  const env = await apps.createEnvironment(app.id, { name: 'prod', cloudTargetId: target.id, protectionTier: 'protected' });
  const id = randomUUID();
  await harness.pool.query(`INSERT INTO managed_resources (organization_id,environment_id,id,resource_type,name,spec,applied_spec,status)
    VALUES ($1,$2,$3,'database','main-db','{}','{}','healthy')`, [org, env.id, id]);
  const ops = day2Operations(harness.pool, harness.boss, { actor: 'operator', organizationId: org });
  const op = await ops.requestDatabaseOperation('db_stop', 'managed', id, {});
  expect(op.status).toBe('awaiting_confirmation');
  const attempts = await Promise.allSettled(['admin-one', 'admin-two'].map(actor =>
    day2Operations(harness.pool, harness.boss, { actor, organizationId: org }).confirmOperation(op.id, env.name),
  ));
  expect(attempts).toEqual(expect.arrayContaining([
    expect.objectContaining({ status: 'fulfilled', value: expect.objectContaining({ status: 'queued' }) }),
    expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('no longer awaiting') }) }),
  ]));
});

test('each recovery action requires matching durable evidence', async () => {
  const projectId = 'matrix-recovery-actions';
  const target = await harness.targets.register({ projectId, displayName: 'Recovery actions', defaultRegion: 'us-central1' });
  const apps = applications(harness.pool, org);
  const app = await apps.createApplication({ name: 'recovery-actions' });
  const env = await apps.createEnvironment(app.id, { name: 'staging', cloudTargetId: target.id, protectionTier: 'standard' });
  const id = randomUUID();
  await harness.pool.query(`INSERT INTO managed_resources (organization_id,environment_id,id,resource_type,name,spec,applied_spec,status)
    VALUES ($1,$2,$3,'database','main-db','{}','{}','healthy')`, [org, env.id, id]);
  const verify = vi.fn().mockResolvedValue(undefined);
  const port = Object.assign(new FakeDatabaseAdminAdapter(), { verifyMutationOperation: verify });
  const service = (role: 'viewer' | 'operator' | 'admin') =>
    databaseAdministration(harness.pool, { actor: role, organizationId: org }, port);
  const admin = service('admin');
  const completed = (await admin.createDatabase(id, { name: 'completed_db' })).mutation;
  const submit = vi.spyOn(port, 'submitMutation').mockImplementationOnce(async (t, input) => {
    if (input.kind === 'create_database') await port.createDatabase(t, input.name);
    throw new Error('Lost response after submission');
  });
  const unknown = (await admin.createDatabase(id, { name: 'unknown_db' })).mutation;
  expect(unknown).toMatchObject({ status: 'recovery_required', stage: 'submission_unknown' });
  const attachment = { action: 'attach_provider_operation', providerOperation: { projectId, operationName: 'sql-op' } };
  const recoveryActions = [
    { action: 'cancel' },
    { action: 'retry_with_password', password },
    { action: 'adopt_destination_version', secretVersion: '1' },
    attachment,
  ];
  for (const mutation of [completed, unknown]) {
    for (const action of recoveryActions) {
      if (mutation === unknown && action === attachment) continue;
      await expect(admin.reconcileMutation(id, mutation.id, action)).rejects.toMatchObject({ status: 409 });
    }
  }
  expect(verify).not.toHaveBeenCalled();
  await expect(admin.reconcileMutation(id, unknown.id, attachment)).resolves.toMatchObject({
    status: 'succeeded', providerOperation: attachment.providerOperation,
  });
  expect(verify).toHaveBeenCalledOnce();
  expect(submit).toHaveBeenCalledOnce();
});

