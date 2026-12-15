import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { FakeDatabaseAdminAdapter } from '../packages/gcp/src/fakes/gcp-database-admin';
import {
  applications, cloudAuditsAndTeardown, createDatabase, databaseAdministration, day2Operations,
  DEFAULT_ORGANIZATION_ID as org, managedExtras, migrate, reconcileDatabaseAdminMutations, runDatabaseAdminWorker,
} from '../packages/db/src/index';
import { claimAdminMutation } from '../packages/db/src/database-admin-worker';
import { recordInstallConflict } from '../packages/db/src/install-identity';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

let harness: Awaited<ReturnType<typeof createHarness>>;
const operator = { actor: 'test-operator', organizationId: org } as const;
const admin = { ...operator, actor: 'test-admin' } as const;

beforeAll(async () => { harness = await createHarness(); });
afterAll(async () => { await harness?.close(); });

async function fixture(suffix: string) {
  const projectId = 'durable-' + suffix;
  const target = await harness.targets.register({ projectId, displayName: suffix, defaultRegion: 'europe-west1' });
  const apps = applications(harness.pool, org);
  const app = await apps.createApplication({ name: suffix });
  const env = await apps.createEnvironment(app.id, { name: 'dev', cloudTargetId: target.id, protectionTier: 'standard' });
  const id = randomUUID();
  await harness.pool.query(`INSERT INTO managed_resources (organization_id,environment_id,id,resource_type,name,spec,applied_spec,status)
    VALUES ($1,$2,$3,'database','main-db','{}','{}','healthy')`, [org, env.id, id]);
  return { id, env, target, projectId };
}

test('admission releases the only connection and excludes operations, structural changes, teardown and cross-org aliases', async () => {
  const { id, env, projectId } = await fixture('admission');
  const one = createDatabase(harness.pool.options.connectionString!);
  one.options.max = 1;
  one.options.connectionTimeoutMillis = 500;
  const port = new FakeDatabaseAdminAdapter();
  let complete!: () => void;
  const blocked = new Promise<void>(resolve => { complete = resolve; });
  const submit = port.submitMutation.bind(port);
  const entered = vi.spyOn(port, 'submitMutation').mockImplementation(async (...args) => {
    await blocked;
    return submit(...args);
  });
  const service = databaseAdministration(one, operator, port);
  const day2 = day2Operations(harness.pool, harness.boss, operator);
  const structural = managedExtras(harness.pool, harness.boss, org);
  const teardown = cloudAuditsAndTeardown(harness.pool, harness.boss, org);
  const otherOrg = randomUUID();
  await harness.pool.query("INSERT INTO organizations (id,name) VALUES ($1,'alias')", [otherOrg]);
  const otherTarget = await harness.forOrganization(otherOrg).register({ projectId, displayName: 'alias', defaultRegion: 'europe-west1' });
  const alias = randomUUID();
  await harness.pool.query(`INSERT INTO external_resources (organization_id,id,cloud_target_id,resource_type,native_name,region)
    VALUES ($1,$2,$3,'database','main-db','europe-west1')`, [otherOrg, alias, otherTarget.id]);
  const other = databaseAdministration(one, { ...operator, organizationId: otherOrg }, port);
  const running = service.createDatabase(id, { name: 'tenant' });
  try {
    await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce(), { timeout: WAIT_TIME_MS });
    expect((await one.query('SELECT 1 AS ready')).rows).toEqual([{ ready: 1 }]);
    await expect(other.createDatabase(alias, { name: 'alias_tenant' })).rejects.toMatchObject({ status: 404 });
    await expect(other.listMutations(alias)).rejects.toMatchObject({ status: 404 });
    await expect(day2.triggerDatabaseBackup('managed', id)).rejects.toThrow('active operation');
    await expect(structural.upsertDatabase(env.id, {
      name: 'other-db', postgresVersion: 'POSTGRES_16', tierPreset: 'micro', storageGb: 20,
    })).rejects.toThrow('administration mutation');
    await expect(teardown.requestTeardown(env.id, undefined, new Set(['permanent_delete']))).rejects.toThrow('administration mutation');
  } finally {
    complete();
    await running;
    await one.end();
  }

  const op = await day2.triggerDatabaseBackup('managed', id);
  const mutation = () => databaseAdministration(harness.pool, operator, port).createDatabase(id, { name: 'blocked' });
  await expect(mutation()).rejects.toMatchObject({ status: 409 });
  await harness.pool.query("UPDATE operations SET status='failed' WHERE id=$1", [op.id]);
  const { change } = await structural.upsertDatabase(env.id, {
    name: 'other-db', postgresVersion: 'POSTGRES_16', tierPreset: 'micro', storageGb: 20,
  });
  await expect(mutation()).rejects.toMatchObject({ status: 409 });
  await harness.pool.query("UPDATE structural_changes SET status='failed' WHERE id=$1", [change.id]);
  await teardown.requestTeardown(env.id, { databaseBackup: { mode: 'none' } }, new Set(['skip_safety_step', 'permanent_delete']));
  await expect(mutation()).rejects.toMatchObject({ status: 409 });
});

test('an environment in install conflict asks first; a confirmed mutation runs and is recorded with the answer', async () => {
  const { id, env } = await fixture('copied');
  await recordInstallConflict(harness.pool, { organizationId: org, environmentId: env.id, kind: 'state_marker',
    otherInstallId: '0b1d2c3e-4f50-4a6b-8c7d-9e0f1a2b3c4d' });
  const port = new FakeDatabaseAdminAdapter();
  const service = databaseAdministration(harness.pool, operator, port);
  await expect(service.createDatabase(id, { name: 'copied' })).rejects.toMatchObject({
    status: 409, code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'copied_database' })] });
  expect((await harness.pool.query('SELECT 1 FROM database_admin_mutations WHERE environment_id = $1', [env.id])).rowCount).toBe(0);
  const { mutation } = await service.createDatabase(id, { name: 'copied' }, new Set(['copied_database']));
  expect(mutation).toMatchObject({ status: 'succeeded' });
  const { rows: [row] } = await harness.pool.query<{ confirmed_overrides: string[] }>(
    'SELECT confirmed_overrides FROM database_admin_mutations WHERE id = $1', [mutation.id]);
  expect(row.confirmed_overrides).toEqual(['copied_database']);
});

test('a pending operation resumes from its persisted handle and audits the authenticated actor', async () => {
  const { id, projectId } = await fixture('polling');
  const port = new FakeDatabaseAdminAdapter();
  const submit = vi.spyOn(port, 'submitMutation');
  vi.spyOn(port, 'getCloudSqlOperation').mockImplementationOnce(async handle => ({ status: 'RUNNING', handle }));
  const service = databaseAdministration(harness.pool, operator, port);
  const { mutation } = await service.createDatabase(id, { name: 'polling' });
  expect(mutation).toMatchObject({ status: 'running', stage: 'polling', providerOperation: { projectId } });
  await expect(service.createDatabase(id, { name: 'forbidden', actor: 'spoofed' })).rejects.toMatchObject({ status: 400 });
  // Any signed-in account may reconcile; Soldeck has no roles of its own.
  await expect(service.reconcileMutation(id, mutation.id)).resolves.toMatchObject({ status: 'succeeded' });
  expect(submit).toHaveBeenCalledOnce();
  const { rows } = await harness.pool.query("SELECT actor,outcome FROM audit_log WHERE details->>'mutationId'=$1 ORDER BY id", [mutation.id]);
  expect(rows).toEqual([{ actor: operator.actor, outcome: 'requested' }, { actor: operator.actor, outcome: 'succeeded' }]);
});

test.each([undefined, 'attach_provider_operation'])('a rejected handle write requires verification with action %s', async action => {
  const { id, projectId } = await fixture(action ? 'explicit-handle' : 'legacy-handle');
  const port = new FakeDatabaseAdminAdapter();
  const handle = { projectId, operationName: 'accepted-first' };
  const submit = vi.spyOn(port, 'submitMutation').mockImplementation(async (t, input) => {
    if (input.kind === 'create_database') await port.createDatabase(t, input.name);
    return handle;
  });
  const query = harness.pool.query.bind(harness.pool);
  // eslint-disable-next-line @typescript-eslint/no-misused-promises -- pg's query has a callback overload that returns void; this stand-in replaces the promise form only.
  const failure = vi.spyOn(harness.pool, 'query').mockImplementation(((sql: string, values: unknown[]) => {
    if (typeof sql === 'string' && sql.includes("SET stage='polling', provider_operation_project=")) {
      return Promise.reject(new Error('handle persistence unavailable'));
    }
    return query(sql, values);
  }) as typeof harness.pool.query);
  const service = databaseAdministration(harness.pool, admin, port);
  let record;
  try {
    record = (await service.createDatabase(id, { name: 'accepted' })).mutation;
  } finally {
    failure.mockRestore();
  }
  expect(record).toMatchObject({ status: 'running', stage: 'submitting' });
  await harness.pool.query('UPDATE database_admin_mutations SET reconcile_after=NULL WHERE id=$1', [record.id]);
  await reconcileDatabaseAdminMutations(harness.pool, port);
  expect(await service.getMutation(id, record.id)).toMatchObject({ status: 'recovery_required', stage: 'submission_unknown' });
  await expect(service.createDatabase(id, { name: 'second' })).rejects.toMatchObject({ status: 409 });
  await expect(service.reconcileMutation(id, record.id, { status: 'succeeded' })).rejects.toMatchObject({ status: 400 });
  await expect(service.reconcileMutation(id, record.id, { action: 'cancel' })).rejects.toMatchObject({ status: 409 });
  const verifier = Object.assign(port, { verifyMutationOperation: vi.fn().mockResolvedValue(undefined) });
  const body = action ? { action, providerOperation: handle } : { providerOperation: handle };
  await expect(databaseAdministration(harness.pool, admin, verifier).reconcileMutation(id, record.id, body))
    .resolves.toMatchObject({ status: 'succeeded', providerOperation: handle });
  expect(verifier.verifyMutationOperation).toHaveBeenCalledOnce();
  expect(submit).toHaveBeenCalledOnce();
});

test('an expired mutation lease cannot persist a late provider handle', async () => {
  const { id, projectId } = await fixture('lease-loss');
  const port = new FakeDatabaseAdminAdapter();
  const submit = vi.spyOn(port, 'submitMutation').mockImplementation(async () => {
    await harness.pool.query("UPDATE database_admin_mutations SET worker_lease_expires_at=clock_timestamp()-interval '1 second' WHERE database_id=$1", [id]);
    await reconcileDatabaseAdminMutations(harness.pool, port);
    return { projectId, operationName: 'late' };
  });
  const service = databaseAdministration(harness.pool, admin, port);
  const { mutation } = await service.createDatabase(id, { name: 'late_handle' });
  expect(mutation).toMatchObject({ stage: 'submission_unknown', status: 'recovery_required' });
  expect(mutation.providerOperation).toBeUndefined();
  expect(submit).toHaveBeenCalledOnce();
});

test('a stale claimant cannot read a successor worker lease', async () => {
  const { id, env, target, projectId } = await fixture('claim-takeover');
  const mutationId = randomUUID();
  await harness.pool.query(`INSERT INTO database_admin_mutations
    (organization_id,id,database_id,cloud_target_id,application_id,environment_id,project_id,instance_name,
      region,kind,object_name,requested_by,requested_role,status,stage)
    VALUES ($1,$2,$3,$4,$5,$6,$7,'main-db','europe-west1','create_database','takeover',
      'test-operator','operator','running','reserved')`,
  [org, mutationId, id, target.id, env.applicationId, env.id, projectId]);
  let successorToken: string | null | undefined;
  const proxy = {
    async query(sql: string, values: string[]) {
      const result = await harness.pool.query(sql, values);
      if (sql.startsWith('UPDATE database_admin_mutations')) {
        await harness.pool.query(`UPDATE database_admin_mutations
          SET worker_lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [mutationId]);
        const successor = await claimAdminMutation(harness.pool, org, mutationId);
        successorToken = successor?.worker_lease_token;
        expect(successorToken).toEqual(expect.any(String));
        expect(successorToken).not.toBe(values[2]);
      }
      return result;
    },
  } as typeof harness.pool;
  await expect(claimAdminMutation(proxy, org, mutationId)).resolves.toBeUndefined();
  await expect(harness.pool.query('SELECT worker_lease_token FROM database_admin_mutations WHERE id = $1', [mutationId]))
    .resolves.toMatchObject({ rows: [{ worker_lease_token: successorToken }] });
});

test('worker startup takes over an expired reservation before Cloud SQL submission', async () => {
  const { id, env, target, projectId } = await fixture('startup');
  const mutationId = randomUUID();
  await harness.pool.query(`INSERT INTO database_admin_mutations
    (organization_id,id,database_id,cloud_target_id,application_id,environment_id,project_id,instance_name,
      region,kind,object_name,requested_by,requested_role,status,stage,worker_lease_token,worker_lease_expires_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,'main-db','europe-west1','create_database','recovered',
      'test-operator','operator','running','reserved',gen_random_uuid(),clock_timestamp()-interval '1 second')`,
  [org, mutationId, id, target.id, env.applicationId, env.id, projectId]);
  const port = new FakeDatabaseAdminAdapter();
  const submit = vi.spyOn(port, 'submitMutation');
  await runDatabaseAdminWorker(harness.pool, harness.boss, port);
  try {
    await expect(databaseAdministration(harness.pool, operator, port).getMutation(id, mutationId))
      .resolves.toMatchObject({ status: 'succeeded', stage: 'complete' });
    expect(submit).toHaveBeenCalledOnce();
  } finally {
    await harness.boss.offWork('database-admin-reconciliation');
  }
});

test.each(['cancel', 'retry_with_password'])('password re-entry recovery supports %s', async action => {
  const { id, env, target, projectId } = await fixture(action === 'cancel' ? 'cancel-password' : 'retry-password');
  const mutationId = randomUUID();
  await harness.pool.query(`INSERT INTO database_admin_mutations
    (organization_id,id,database_id,cloud_target_id,application_id,environment_id,project_id,instance_name,
      region,kind,object_name,user_type,requested_by,requested_role,status,stage)
    VALUES ($1,$2,$3,$4,$5,$6,$7,'main-db','europe-west1','create_user','recovered',
      'BUILT_IN','test-operator','operator','running','reserved')`,
  [org, mutationId, id, target.id, env.applicationId, env.id, projectId]);
  const port = new FakeDatabaseAdminAdapter();
  const submit = vi.spyOn(port, 'submitMutation');
  const service = databaseAdministration(harness.pool, admin, port);
  const password = 'correct-horse-test-password';
  expect(await service.reconcileMutation(id, mutationId)).toMatchObject({
    status: 'recovery_required', recoveryCode: 'PASSWORD_REENTRY_REQUIRED',
  });
  await harness.pool.query(`UPDATE database_admin_mutations
    SET worker_lease_expires_at=clock_timestamp()+interval '2 minutes' WHERE id=$1`, [mutationId]);
  await expect(service.reconcileMutation(id, mutationId, { action, password })).rejects.toMatchObject({ status: 409 });
  await harness.pool.query(`UPDATE database_admin_mutations
    SET worker_lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1`, [mutationId]);
  if (action === 'retry_with_password') {
    for (const invalid of [undefined, '', 12345678, 'short', 'nul\0password', 'x'.repeat(1025)]) {
      await expect(service.reconcileMutation(id, mutationId, { action, password: invalid })).rejects.toMatchObject({ status: 400 });
    }
  }
  const result = await service.reconcileMutation(id, mutationId, action === 'cancel' ? { action } : { action, password });
  expect(result).toMatchObject({ status: action === 'cancel' ? 'failed' : 'succeeded', stage: 'complete' });
  expect(result.recoveryCode).toBeUndefined();
  if (action === 'cancel') expect(submit).not.toHaveBeenCalled();
  else {
    expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id }),
      { kind: 'create_user', user: { name: 'recovered', type: 'BUILT_IN' }, password });
  }
  const { rows: [persisted] } = await harness.pool.query('SELECT * FROM database_admin_mutations WHERE id=$1', [mutationId]);
  expect(persisted.reservation_released_at).toBeInstanceOf(Date);
  const { rows: audit } = await harness.pool.query(
    "SELECT actor,outcome,details FROM audit_log WHERE details->>'mutationId'=$1 ORDER BY id", [mutationId]);
  expect(audit[0]).toMatchObject({ actor: admin.actor, outcome: 'reconciled', details: { recoveryAction: action } });
  expect(JSON.stringify([result, persisted, audit])).not.toContain(password);
  await expect(service.createDatabase(id, { name: 'next_mutation' })).resolves.toMatchObject({
    mutation: { status: 'succeeded' },
  });
});

test('migrations 12 and 13 backfill legacy attribution once and preserve earlier evidence', async () => {
  const { id, target, projectId } = await fixture('migration');
  const operationId = randomUUID();
  await harness.pool.query(`
    DROP TABLE operation_transfer_grants;
    DROP TABLE database_admin_mutations;
    ALTER TABLE operations DROP COLUMN requested_by, DROP COLUMN requested_role, DROP COLUMN confirmed_by;
    DELETE FROM soldeck_migrations WHERE version IN (12,13,15,16);
  `);
  await harness.pool.query(`INSERT INTO operations
    (organization_id,id,operation_type,ownership,resource_id,resource_name,cloud_target_id,status,parameters,reconciliation)
    VALUES ($1,$2,'db_restart','managed',$3,'main-db',$4,'running',$5,'{"state":"polling"}')`,
  [org, operationId, id, target.id, { projectId }]);
  await harness.pool.query(`INSERT INTO operation_provider_steps
    (organization_id,operation_id,step_key,attempt_id,state,submission_started_at,provider_operation_project,provider_operation_name)
    VALUES ($1,$2,'primary',gen_random_uuid(),'submitted',clock_timestamp(),$3,'original-handle')`,
  [org, operationId, projectId]);
  const { rows: originalAudit } = await harness.pool.query('SELECT * FROM audit_log ORDER BY id');
  await migrate(harness.pool);
  await migrate(harness.pool);
  const { rows } = await harness.pool.query('SELECT version FROM soldeck_migrations WHERE version IN (11,12,13) ORDER BY version');
  expect(rows).toEqual([{ version: 11 }, { version: 12 }, { version: 13 }]);
  const { rows: [operation] } = await harness.pool.query(
    'SELECT requested_by,requested_role,confirmed_by,reconciliation FROM operations WHERE id=$1', [operationId]);
  expect(operation).toEqual({
    requested_by: 'legacy local operator', requested_role: 'operator', confirmed_by: null,
    reconciliation: { state: 'polling' },
  });
  const { rows: [step] } = await harness.pool.query(
    'SELECT state,provider_operation_name FROM operation_provider_steps WHERE operation_id=$1', [operationId]);
  expect(step).toEqual({ state: 'submitted', provider_operation_name: 'original-handle' });
  expect((await harness.pool.query('SELECT * FROM audit_log ORDER BY id')).rows).toEqual(originalAudit);
});

test('release_unsubmitted enforces tenant scope, active lease exclusion, full evidence, no matching ops, and atomic audit release', async () => {
  const { id, projectId } = await fixture('release-unsubmitted');
  const port = new FakeDatabaseAdminAdapter();
  const submit = vi.spyOn(port, 'submitMutation').mockRejectedValueOnce(new Error('network reset before send'));
  const adminService = databaseAdministration(harness.pool, admin, port);
  const foreignService = databaseAdministration(harness.pool, { actor: 'foreign-admin', organizationId: randomUUID() }, port);

  const { mutation } = await adminService.createDatabase(id, { name: 'never_sent_db' });
  expect(mutation).toMatchObject({ status: 'recovery_required', stage: 'submission_unknown', recoveryCode: 'SQL_SUBMISSION_UNKNOWN' });

  const validRelease = {
    action: 'release_unsubmitted',
    mutationConfirmation: mutation.id,
    evidenceRef: 'gcp-audit-query-2026-11-27-001',
    explanation: 'Worker died before HTTP connect; Cloud Audit Logs confirmed zero sqladmin calls.',
    auditCoverageVerified: true,
    executorStoppedVerified: true,
  };

  // Rejects cross-tenant requests.
  await expect(foreignService.reconcileMutation(id, mutation.id, validRelease)).rejects.toMatchObject({ status: 404 });

  // Rejects incomplete evidence / wrong mutation confirmation.
  await expect(adminService.reconcileMutation(id, mutation.id, { ...validRelease, mutationConfirmation: 'wrong' })).rejects.toMatchObject({ status: 400 });
  await expect(adminService.reconcileMutation(id, mutation.id, { ...validRelease, evidenceRef: '' })).rejects.toMatchObject({ status: 400 });
  await expect(adminService.reconcileMutation(id, mutation.id, { ...validRelease, explanation: 'too short' })).rejects.toMatchObject({ status: 400 });
  await expect(adminService.reconcileMutation(id, mutation.id, { ...validRelease, auditCoverageVerified: false })).rejects.toMatchObject({ status: 400 });
  await expect(adminService.reconcileMutation(id, mutation.id, { ...validRelease, executorStoppedVerified: false })).rejects.toMatchObject({ status: 400 });

  // Rejects when an active executor lease is still held.
  await harness.pool.query(
    `UPDATE database_admin_mutations SET worker_lease_expires_at=clock_timestamp()+interval '2 minutes' WHERE id=$1`,
    [mutation.id],
  );
  await expect(adminService.reconcileMutation(id, mutation.id, validRelease)).rejects.toMatchObject({ status: 409 });
  await harness.pool.query(
    `UPDATE database_admin_mutations SET worker_lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1`,
    [mutation.id],
  );

  // Rejects if Cloud SQL shows a matching or ambiguous operation in the window!
  const verifySpy = vi.spyOn(port, 'verifyNoMatchingOperation').mockResolvedValueOnce({
    verified: false,
    matchingOperationName: 'op-found-99',
    reason: 'Found matching Cloud SQL CREATE_DATABASE operation "op-found-99".',
  });
  await expect(adminService.reconcileMutation(id, mutation.id, validRelease)).rejects.toMatchObject({ status: 409 });
  expect(verifySpy).toHaveBeenCalledOnce();

  // Succeeds when verified unsubmitted: marks failed (verified_unsubmitted), records evidence & actor, releases reservation, never resubmits.
  const released = await adminService.reconcileMutation(id, mutation.id, validRelease);
  expect(released).toMatchObject({
    status: 'failed',
    stage: 'complete',
    failureReason: 'verified_unsubmitted',
  });
  expect(submit).toHaveBeenCalledOnce();
  const { rows: [persisted] } = await harness.pool.query(
    'SELECT reservation_released_at, failure_reason, recovery_evidence FROM database_admin_mutations WHERE id=$1',
    [mutation.id],
  );
  expect(persisted.reservation_released_at).toBeInstanceOf(Date);
  expect(persisted.failure_reason).toBe('verified_unsubmitted');
  expect(persisted.recovery_evidence).toMatchObject({
    evidenceRef: validRelease.evidenceRef,
    verifiedBy: admin.actor,
    auditCoverageVerified: true,
    executorStoppedVerified: true,
  });
  const { rows: [audit] } = await harness.pool.query(
    "SELECT actor, details FROM audit_log WHERE outcome='reconciled' AND details->>'mutationId'=$1",
    [mutation.id],
  );
  expect(audit).toMatchObject({
    actor: admin.actor,
    details: { recoveryAction: 'release_unsubmitted', failureReason: 'verified_unsubmitted', evidenceRef: validRelease.evidenceRef },
  });
  // Next mutation succeeds immediately because reservation was released.
  await expect(adminService.createDatabase(id, { name: 'after_release' })).resolves.toMatchObject({
    mutation: { status: 'succeeded' },
  });
  expect(projectId).toContain('durable-');
});

test('attach_provider_operation passes fixed endedAt bound and worker postcondition blocks wrong-object completion and sql_succeeded restart', async () => {
  // 1. Fixed endedAt bound passed from mutation snapshot updated_at.
  const f1 = await fixture('h3-bounded-endedat');
  const port1 = new FakeDatabaseAdminAdapter();
  vi.spyOn(port1, 'submitMutation').mockRejectedValueOnce(new Error('lost response'));
  const svc1 = databaseAdministration(harness.pool, admin, port1);
  const { mutation: m1 } = await svc1.createDatabase(f1.id, { name: 'target_db' });
  const { rows: [snap] } = await harness.pool.query<{ updated_at: Date }>(
    'SELECT updated_at FROM database_admin_mutations WHERE id=$1',
    [m1.id],
  );
  let capturedEndedAt: Date | undefined;
  const verifier1 = Object.assign(port1, {
    verifyMutationOperation: async (_t: unknown, _kind: unknown, _handle: unknown, _started: unknown, ctx?: { endedAt?: Date }) => {
      capturedEndedAt = ctx?.endedAt;
      throw new Error('operation after window');
    },
  });
  await expect(
    databaseAdministration(harness.pool, admin, verifier1).reconcileMutation(f1.id, m1.id, {
      action: 'attach_provider_operation',
      providerOperation: { projectId: f1.projectId, operationName: 'op-late' },
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(capturedEndedAt?.toISOString()).toBe(snap.updated_at.toISOString());

  // 2. Attached create_user completes DONE for wrong object (user absent or wrong type) -> returns to SQL_SUBMISSION_UNKNOWN with ZERO secret publication!
  const f2 = await fixture('h3-wrong-object-user');
  const port2 = new FakeDatabaseAdminAdapter();
  const pubSpy = vi.spyOn(port2, 'publishDestinationPassword');
  vi.spyOn(port2, 'submitMutation').mockRejectedValueOnce(new Error('lost response'));
  const svc2 = databaseAdministration(harness.pool, admin, port2);
  const { mutation: m2 } = await svc2.createUser(f2.id, {
    name: 'intended_user',
    type: 'BUILT_IN',
    password: 'Strong-Password-2026!',
    secretId: 'user-secret',
  });
  const verifier2 = Object.assign(port2, { verifyMutationOperation: async () => {} });
  // Provider has an unrelated IAM user of same name (wrong type!) instead of BUILT_IN.
  await port2.createUser(
    { organizationId: org, id: f2.id, cloudTargetId: randomUUID(), projectId: f2.projectId, name: 'x', region: 'europe-west1', applicationId: null, environmentId: null, environmentName: null, protectionTier: 'standard' },
    { name: 'intended_user', type: 'CLOUD_IAM_USER' },
  );
  const attachedWrongType = await databaseAdministration(harness.pool, admin, verifier2).reconcileMutation(f2.id, m2.id, {
    action: 'attach_provider_operation',
    providerOperation: { projectId: f2.projectId, operationName: 'op-unrelated' },
  });
  expect(attachedWrongType).toMatchObject({
    status: 'recovery_required',
    stage: 'submission_unknown',
    recoveryCode: 'SQL_SUBMISSION_UNKNOWN',
  });
  expect(pubSpy).not.toHaveBeenCalled();

  // 3. Direct restart at stage='sql_succeeded' still enforces postcondition before publishing password!
  await harness.pool.query(
    `UPDATE database_admin_mutations SET status='running', stage='sql_succeeded', recovery_code=NULL, reconcile_after=NULL WHERE id=$1`,
    [m2.id],
  );
  const restarted = await svc2.reconcileMutation(f2.id, m2.id);
  expect(restarted).toMatchObject({
    status: 'recovery_required',
    stage: 'submission_unknown',
    recoveryCode: 'SQL_SUBMISSION_UNKNOWN',
  });
  expect(pubSpy).not.toHaveBeenCalled();

  // 4. Delete database whose target is STILL present returns to SQL_SUBMISSION_UNKNOWN; lookup error retries without advancing!
  const f3 = await fixture('h3-del-present');
  const port3 = new FakeDatabaseAdminAdapter();
  const svc3 = databaseAdministration(harness.pool, admin, port3);
  await svc3.createDatabase(f3.id, { name: 'keep_me' });
  vi.spyOn(port3, 'submitMutation').mockRejectedValueOnce(new Error('lost response'));
  const { mutation: m3 } = await svc3.deleteDatabase(f3.id, { name: 'keep_me' });
  const verifier3 = Object.assign(port3, { verifyMutationOperation: async () => {} });
  // Lookup error retries without advancing to succeeded.
  vi.spyOn(port3, 'listDatabases').mockRejectedValueOnce(new Error('transient sqladmin outage'));
  const retried = await databaseAdministration(harness.pool, admin, verifier3).reconcileMutation(f3.id, m3.id, {
    action: 'attach_provider_operation',
    providerOperation: { projectId: f3.projectId, operationName: 'op-del-1' },
  });
  expect(retried).toMatchObject({ status: 'running', stage: 'polling' });
  // Next reconcile sees keep_me STILL present -> returns to SQL_SUBMISSION_UNKNOWN!
  const mismatch = await svc3.reconcileMutation(f3.id, m3.id);
  expect(mismatch).toMatchObject({
    status: 'recovery_required',
    stage: 'submission_unknown',
    recoveryCode: 'SQL_SUBMISSION_UNKNOWN',
  });
});
