import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { applications, createDatabase, DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { databaseAdministration } from '../packages/db/src/database-admin';
import { databaseAdminHandler } from '../apps/web/src/database-admin-api';
import { GcpDatabaseAdminAdapter } from '../packages/gcp/src/gcp-database-admin';
import { FakeDatabaseAdminAdapter } from '../packages/gcp/src/fakes/gcp-database-admin';
import type { DatabaseTarget } from '../packages/core/src/database-admin';
import { DatabaseAdminProviderError, databaseObjectName, databaseUserName, databaseUserType } from '../packages/core/src/database-admin';
import { createHarness } from './harness';

/** A 409 "Are you sure?" answer naming exactly this warning (packages/core/src/overrides.ts). */
const needs = (code: string) => expect.objectContaining({
  code: 'confirmation_required', warnings: [expect.objectContaining({ code })],
});

let harness: Awaited<ReturnType<typeof createHarness>>;
beforeAll(async () => { harness = await createHarness(); }, 30000);
afterAll(async () => { await harness?.close(); }, 20000);

test.each(['', '../postgres', 'a/b', 'name\u0000', 'a'.repeat(64), '123bad', 'analytics\n'])('rejects unsafe SQL object name %j', name => {
  expect(() => databaseObjectName(name)).toThrow();
});
test('validates IAM types and normalizes service account names', () => {
  expect(() => databaseUserType('admin')).toThrow();
  expect(() => databaseUserName('not-an-email', 'CLOUD_IAM_USER')).toThrow();
  expect(() => databaseUserName('user@example.com', 'CLOUD_IAM_SERVICE_ACCOUNT')).toThrow();
  expect(databaseUserName('worker@project.iam.gserviceaccount.com', 'CLOUD_IAM_SERVICE_ACCOUNT')).toBe('worker@project.iam');
});

test('managed and external administration is scoped, protected, audited and never persists credentials', async () => {
  const target = await harness.targets.register({ projectId: 'soldeck-admin-test', displayName: 'Admin test', defaultRegion: 'europe-west1' });
  const apps = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
  const app = await apps.createApplication({ name: 'admin-test' });
  const env = await apps.createEnvironment(app.id, { name: 'prod', cloudTargetId: target.id, protectionTier: 'protected' });
  const id = randomUUID(), externalId = randomUUID();
  await harness.pool.query(`INSERT INTO managed_resources (organization_id,environment_id,id,resource_type,name,spec,applied_spec,status)
    VALUES ($1,$2,$3,'database','main-db','{}','{}','healthy')`, [DEFAULT_ORGANIZATION_ID, env.id, id]);
  await harness.pool.query(`INSERT INTO external_resources (organization_id,id,cloud_target_id,resource_type,native_name,region)
    VALUES ($1,$2,$3,'database','outside-db','europe-west1')`, [DEFAULT_ORGANIZATION_ID, externalId, target.id]);
  const port = new FakeDatabaseAdminAdapter();
  const service = databaseAdministration(harness.pool, { actor: 'test-admin', organizationId: DEFAULT_ORGANIZATION_ID }, port);
  const operator = databaseAdministration(harness.pool, { actor: 'test-operator', organizationId: DEFAULT_ORGANIZATION_ID }, port);
  const get = async () => service;
  const request = (method: string, body?: unknown) => new Request('http://localhost/api/databases/x/users', {
    method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const replicas = await databaseAdminHandler(id, 'replicas', request('GET'), get);
  expect(replicas.headers.get('cache-control')).toBe('no-store');
  expect(await replicas.json()).toEqual({ replicas: [] });
  const invalid = await databaseAdminHandler(id, 'users', request('POST', { name: 'user', unexpected: true }), get);
  expect(invalid.status).toBe(400);
  for (const [contentType, body, status] of [
    ['text/plain', '{}', 415],
    ['application/json', '{invalid', 400],
    ['Application/JSON; charset=utf-8', '[]', 400],
  ] as const) {
    const getUnexpected = vi.fn(get);
    const malformed = await databaseAdminHandler(id, 'users', new Request('http://localhost', {
      method: 'POST', headers: { 'content-type': contentType }, body,
    }), getUnexpected);
    expect(malformed.status).toBe(status);
    expect(getUnexpected).not.toHaveBeenCalled();
  }
  await expect(service.createUser(id, { name: 'no_password' })).rejects.toThrow('Secret Manager secret ID');
  expect((await service.details(id)).protectionTier).toBe('protected');
  expect((await service.details(externalId)).connectionName).toContain('outside-db');
  await harness.pool.query('UPDATE external_resources SET native_name=$1 WHERE id=$2', ['main-db', externalId]);
  await expect(service.deleteDatabase(externalId, { name: 'analytics' })).rejects.toThrow('not found');
  await harness.pool.query('UPDATE external_resources SET native_name=$1 WHERE id=$2', ['outside-db', externalId]);
  await expect(databaseAdministration(harness.pool, { actor: 'test-operator', organizationId: randomUUID() }, port).details(id)).rejects.toThrow('not found');
  const created = await databaseAdminHandler(id, 'logical-databases', request('POST', { name: 'analytics' }), get);
  expect(created.status).toBe(201);
  expect(await service.listDatabases(id)).toContainEqual({ name: 'analytics' });
  await expect(service.deleteDatabase(id, { name: 'analytics' })).rejects.toThrow('Type "prod"');
  // A built-in database is an "Are you sure?" warning (accepted at the end of this test).
  await expect(service.deleteDatabase(id, { name: 'postgres', confirmation: 'prod' })).rejects.toMatchObject(needs('system_resource'));
  await service.deleteDatabase(id, { name: 'analytics', confirmation: 'prod' });
  const password = 'NeverPersist-\n"<sensitive>-432';
  // Protected built-in user creation requires the exact Environment confirmation.
  await expect(service.createUser(id, { name: 'app_user', password })).rejects.toThrow('Type "prod"');
  const response = await databaseAdminHandler(id, 'users', request('POST', { name: 'app_user', password, confirmation: 'prod' }), get);
  expect(response.status).toBe(201);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toMatchObject({ name: 'app_user', type: 'BUILT_IN' });
  expect(JSON.stringify(await service.listUsers(id))).not.toContain(password);
  // Passwordless IAM users retain standard operator creation policy.
  await operator.createUser(id, { name: 'reader@example.com', type: 'CLOUD_IAM_USER' });
  await service.createUser(id, { name: 'job@project.iam.gserviceaccount.com', type: 'CLOUD_IAM_SERVICE_ACCOUNT' });
  expect(await service.listUsers(id)).toContainEqual({ name: 'job@project.iam', type: 'CLOUD_IAM_SERVICE_ACCOUNT', host: undefined });
  await expect(service.createUser(id, { name: 'bad@example.com', type: 'CLOUD_IAM_USER', password })).rejects.toThrow('passwordless');
  await expect(service.rotatePassword(id, {
    name: 'app_user',
    password,
    cutoverStrategy: 'manual_maintenance',
    maintenanceAcknowledged: true,
  })).rejects.toThrow('Type "prod"');
  const preparedManual = await service.rotatePassword(id, {
    name: 'app_user',
    password,
    confirmation: 'prod',
    cutoverStrategy: 'manual_maintenance',
    maintenanceAcknowledged: true,
  });
  expect(preparedManual.mutation).toMatchObject({ status: 'recovery_required', recoveryCode: 'CUTOVER_APPROVAL_REQUIRED' });
  const afterManualSql = await service.reconcileMutation(id, preparedManual.mutation.id, {
    action: 'confirm_cutover',
    confirmation: 'prod',
    password,
    planDigest: preparedManual.mutation.cutoverPlanDigest,
  });
  expect(afterManualSql).toMatchObject({ status: 'recovery_required', recoveryCode: 'MANUAL_CUTOVER_REQUIRED' });
  expect(await service.reconcileMutation(id, preparedManual.mutation.id, {
    action: 'complete_manual_cutover',
    confirmation: 'prod',
    verificationNote: 'Verified application credentials updated in maintenance window.',
  })).toMatchObject({ status: 'succeeded' });
  await expect(service.rotatePassword(id, {
    name: 'reader@example.com',
    password,
    confirmation: 'prod',
    cutoverStrategy: 'manual_maintenance',
    maintenanceAcknowledged: true,
  })).rejects.toThrow('IAM users');
  const saved = vi.spyOn(port, 'savePassword');
  port.seedSecret('soldeck-admin-test', 'database-password', {
    'managed-by': 'soldeck',
    'soldeck-org': DEFAULT_ORGANIZATION_ID,
    'soldeck-env': env.id,
  });
  await expect(service.createUser(id, { name: 'saved_user', secretId: 'database-password' })).rejects.toThrow('Type "prod"');
  await expect(service.createUser(id, { name: 'saved_user', secretId: 'database-password', confirmation: 'wrong' })).rejects.toThrow('Type "prod"');
  expect(saved).not.toHaveBeenCalled();
  const stored = await service.createUser(id, { name: 'saved_user', secretId: 'database-password', confirmation: 'prod' });
  expect(stored).not.toHaveProperty('password');
  expect(saved).toHaveBeenCalledOnce();
  const savedRot = await service.rotatePassword(id, {
    name: 'saved_user',
    secretId: 'database-password',
    confirmation: 'prod',
    cutoverStrategy: 'manual_maintenance',
    maintenanceAcknowledged: true,
  });
  await service.reconcileMutation(id, savedRot.mutation.id, {
    action: 'confirm_cutover',
    confirmation: 'prod',
    planDigest: savedRot.mutation.cutoverPlanDigest,
  });
  await service.reconcileMutation(id, savedRot.mutation.id, {
    action: 'complete_manual_cutover',
    confirmation: 'prod',
    verificationNote: 'Verified saved_user secret cutover completed.',
  });
  await expect(service.deleteUser(id, { name: 'postgres', confirmation: 'prod' })).rejects.toMatchObject(needs('system_resource'));
  expect((await service.listUsers(id)).map(user => user.name)).toContain('postgres');
  await expect(service.deleteUser(id, { name: 'app_user' })).rejects.toThrow('Type "prod"');
  await service.deleteUser(id, { name: 'app_user', confirmation: 'prod' });
  vi.spyOn(port, 'submitMutation').mockRejectedValueOnce(new DatabaseAdminProviderError(true));
  const failure = await databaseAdminHandler(id, 'users', request('POST', { name: 'failed_user', password, confirmation: 'prod' }), get);
  expect(failure.status).toBe(502);
  expect(await failure.text()).not.toContain('sensitive');
  const audit = await harness.pool.query('SELECT action,outcome,details FROM audit_log WHERE cloud_target_id=$1', [target.id]);
  expect(audit.rows).toContainEqual(expect.objectContaining({ action: 'database_user_created', outcome: 'failed' }));
  expect(JSON.stringify(audit.rows)).not.toContain('sensitive');
  const persisted = await harness.pool.query(`SELECT spec,applied_spec FROM managed_resources WHERE id=$1`, [id]);
  expect(JSON.stringify(persisted.rows)).not.toContain('sensitive');
  expect((await harness.pool.query('SELECT * FROM operations')).rows).toHaveLength(0);
  const singlePool = createDatabase(harness.pool.options.connectionString!);
  singlePool.options.max = 1;
  try {
    await databaseAdministration(singlePool, { actor: 'test-operator', organizationId: DEFAULT_ORGANIZATION_ID }, port).createDatabase(id, { name: 'single_connection' });
  } finally { await singlePool.end(); }
  // Any signed-in account may delete a built-in database once it accepts the warning; the override is recorded.
  await operator.deleteDatabase(id, { name: 'postgres', confirmation: 'prod' }, new Set(['system_resource']));
  expect((await service.listDatabases(id)).map(database => database.name)).not.toContain('postgres');
  const accepted = await harness.pool.query(`SELECT 1 FROM audit_log
    WHERE cloud_target_id=$1 AND details->'acceptedOverrides' ? 'system_resource'`, [target.id]);
  expect(accepted.rowCount).toBe(1);
  await harness.pool.query('UPDATE cloud_targets SET disconnected_at=clock_timestamp() WHERE id=$1', [target.id]);
  await expect(service.details(id)).rejects.toThrow('disconnected');
}, 30000);

test('real administration acts as the signed-in account, maps metadata, polls operations and filters provider credentials', async () => {
  const t: DatabaseTarget = {
    organizationId: DEFAULT_ORGANIZATION_ID,
    id: 'id', name: 'main', projectId: 'test-project', region: 'europe-west1', cloudTargetId: 'target',
    applicationId: 'app-1', environmentId: 'env-1', environmentName: 'staging', protectionTier: 'standard',
  };
  const calls: { url: string; method: string; body?: unknown }[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input), method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer runtime');
    if (url.endsWith('/instances/main')) return Response.json({ connectionName: 'test-project:europe-west1:main', state: 'RUNNABLE',
      ipAddresses: [{ type: 'PRIVATE', ipAddress: '10.1.0.2' }, { type: 'PRIMARY', ipAddress: '35.1.2.3' }],
      settings: { activationPolicy: 'NEVER', availabilityType: 'REGIONAL', dataDiskSizeGb: '25', storageAutoResizeLimit: '100',
        backupConfiguration: { backupRetentionSettings: { retainedBackups: 3 } },
        databaseFlags: [{ name: 'cloudsql.iam_authentication', value: 'on' }, { name: 'log_min_duration_statement', value: '-1' }] } });
    if (url.endsWith('/users') && method === 'GET') return Response.json({ items: [{ name: 'app', type: 'BUILT_IN', password: 'provider-secret' }] });
    if (url.endsWith('/databases') && method === 'GET') return Response.json({ items: [{ name: 'postgres' }] });
    if (url.includes('/secrets/password') && method === 'GET') return Response.json({}, { status: 404 });
    if (url.includes('secretmanager')) return Response.json({ name: 'projects/test-project/secrets/password/versions/1' });
    if (url.includes('/operations/')) return Response.json({ status: 'DONE' });
    return Response.json({ name: 'operation-1', status: 'PENDING' });
  };
  const adapter = new GcpDatabaseAdminAdapter({ fetchImpl, accessToken: 'runtime', pollIntervalMs: 0 });
  expect(await adapter.details(t)).toMatchObject({
    privateIp: '10.1.0.2',
    publicIp: '35.1.2.3',
    activationPolicy: 'NEVER',
    availabilityType: 'REGIONAL',
    diskSizeGb: 25,
    iamAuthEnabled: true,
    cloudSqlProxyCommand: 'cloud-sql-proxy test-project:europe-west1:main --private-ip',
    connectionUrlTemplate: 'postgresql://<USER>:<PASSWORD>@127.0.0.1:5432/<DATABASE>',
    directPrivateConnectionUrlTemplate: 'postgresql://<USER>:<PASSWORD>@10.1.0.2:5432/<DATABASE>?sslmode=require',
  });
  expect(await adapter.details(t)).toMatchObject({ diskAutoresizeLimitGb: 100, backupRetentionCount: 3,
    databaseFlags: expect.arrayContaining([{ name: 'log_min_duration_statement', value: '-1' }]) });
  expect(await adapter.listUsers(t)).toEqual([{ name: 'app', type: 'BUILT_IN' }]);
  await adapter.listDatabases(t);
  const handle = await adapter.submitMutation(t, { kind: 'create_database', name: 'analytics' });
  expect(await adapter.getCloudSqlOperation(handle)).toEqual({ status: 'DONE', handle, errors: [] });
  await adapter.submitMutation(t, { kind: 'delete_database', name: 'analytics' });
  await adapter.submitMutation(t, { kind: 'create_user', user: { name: 'app', type: 'BUILT_IN' }, password: 'test-password' });
  await adapter.submitMutation(t, { kind: 'rotate_password', name: 'app', password: 'new-password' });
  await adapter.submitMutation(t, { kind: 'delete_user', name: 'app' });
  expect(await adapter.publishDestinationPassword(t, 'password', 'new-password')).toEqual({ secretId: 'password', secretVersion: '1' });
  expect(calls.every(call => !/iamcredentials|serviceAccounts/.test(call.url))).toBe(true);
  expect(calls).toContainEqual(expect.objectContaining({ method: 'PUT', body: { name: 'app', password: 'new-password' } }));
  expect(calls).toContainEqual(expect.objectContaining({
    method: 'POST',
    body: {
      replication: { automatic: {} },
      labels: {
        'managed-by': 'soldeck',
        'soldeck-org': DEFAULT_ORGANIZATION_ID,
        'soldeck-env': 'env-1',
      },
    },
  }));
  expect(calls).toContainEqual(expect.objectContaining({ method: 'POST', body: { payload: { data: Buffer.from('new-password').toString('base64') } } }));
  expect(calls.some(c => c.url.includes('/operations/operation-1'))).toBe(true);
});

test('Cloud SQL polling redacts credential representations and the access token', async () => {
  const target: DatabaseTarget = {
    organizationId: DEFAULT_ORGANIZATION_ID,
    id: 'id', name: 'main', projectId: 'test-project', region: 'europe-west1', cloudTargetId: 'target',
    applicationId: null, environmentId: null, environmentName: null, protectionTier: null,
  };
  const password = '"credential\n??"';
  const escapedPassword = JSON.stringify(password).slice(1, -1);
  const base64Password = Buffer.from(password).toString('base64');
  const base64UrlPassword = Buffer.from(password).toString('base64url');
  const fetchImpl: typeof fetch = async input => {
    const url = String(input);
    if (url.includes('/operations/')) {
      return Response.json({
        error: { message: [password, escapedPassword, base64Password, base64UrlPassword, 'runtime'].join(' ') },
      }, { status: 403 });
    }
    return Response.json({ name: 'poll-id', status: 'PENDING' });
  };
  const adapter = new GcpDatabaseAdminAdapter({ fetchImpl, accessToken: 'runtime', pollIntervalMs: 0 });
  const handle = await adapter.submitMutation(target, { kind: 'rotate_password', name: 'app', password });
  await expect(adapter.getCloudSqlOperation(handle)).rejects.toThrow(/^Database administration provider request failed\.$/);
});

test('secret ownership, rollout sync, external DB restrictions, and Protected create-with-secret enforcement', async () => {
  const projectId = 'soldeck-secret-own-test';
  const target = await harness.targets.register({ projectId, displayName: 'Secret ownership', defaultRegion: 'europe-west1' });
  const apps = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
  const app = await apps.createApplication({ name: 'secret-own-app' });
  const envA = await apps.createEnvironment(app.id, { name: 'prod-a', cloudTargetId: target.id, protectionTier: 'protected' });
  const envB = await apps.createEnvironment(app.id, { name: 'staging-b', cloudTargetId: target.id, protectionTier: 'standard' });

  const dbA = randomUUID();
  const dbExternal = randomUUID();
  const ownSecretId = randomUUID();
  const envBSecretId = randomUUID();
  const otherOrgId = randomUUID();
  const otherTargetId = randomUUID();
  const otherAppId = randomUUID();
  const otherEnvId = randomUUID();
  const otherOrgSecretId = randomUUID();

  await harness.pool.query(
    `INSERT INTO managed_resources (organization_id, environment_id, id, resource_type, name, spec, applied_spec, status)
     VALUES ($1, $2, $3, 'database', 'db-a', '{}', '{}', 'healthy'),
            ($1, $2, $4, 'secret', 'own-secret', '{"name":"own-secret","hasValue":true}', '{"name":"own-secret","hasValue":true}', 'healthy'),
            ($1, $5, $6, 'secret', 'env-b-secret', '{"name":"env-b-secret","hasValue":true}', '{"name":"env-b-secret","hasValue":true}', 'healthy')`,
    [DEFAULT_ORGANIZATION_ID, envA.id, dbA, ownSecretId, envB.id, envBSecretId],
  );
  await harness.pool.query(
    `INSERT INTO external_resources (organization_id, id, cloud_target_id, resource_type, native_name, region)
     VALUES ($1, $2, $3, 'database', 'ext-db', 'europe-west1')`,
    [DEFAULT_ORGANIZATION_ID, dbExternal, target.id],
  );

  // Conflicting secret registered in another organization on the same GCP project.
  await harness.pool.query(
    `INSERT INTO organizations (id, name) VALUES ($1, 'Other org')`,
    [otherOrgId],
  );
  await harness.pool.query(
    `INSERT INTO cloud_targets (organization_id, id, project_id, display_name, default_region, status)
     VALUES ($1, $2, $3, 'Other org target', 'europe-west1', 'healthy')`,
    [otherOrgId, otherTargetId, projectId],
  );
  await harness.pool.query(
    `INSERT INTO applications (organization_id, id, name) VALUES ($1, $2, 'other-org-app')`,
    [otherOrgId, otherAppId],
  );
  await harness.pool.query(
    `INSERT INTO environments (organization_id, id, application_id, name, cloud_target_id, protection_tier)
     VALUES ($1, $2, $3, 'other-env', $4, 'standard')`,
    [otherOrgId, otherEnvId, otherAppId, otherTargetId],
  );
  await harness.pool.query(
    `INSERT INTO managed_resources (organization_id, environment_id, id, resource_type, name, spec, applied_spec, status)
     VALUES ($1, $2, $3, 'secret', 'other-org-secret', '{}', '{}', 'healthy')`,
    [otherOrgId, otherEnvId, otherOrgSecretId],
  );

  const port = new FakeDatabaseAdminAdapter();
  const boss = { send: vi.fn().mockResolvedValue('job-1') } as unknown as Parameters<typeof databaseAdministration>[3];
  const service = databaseAdministration(harness.pool, { actor: 'test-admin', organizationId: DEFAULT_ORGANIZATION_ID }, port, boss);
  const operatorService = databaseAdministration(harness.pool, { actor: 'test-operator', organizationId: DEFAULT_ORGANIZATION_ID }, port, boss);
  const createUserSpy = vi.spyOn(port, 'createUser');
  const savePasswordSpy = vi.spyOn(port, 'savePassword');

  // 1. Existing same-environment managed secret with valid ownership labels succeeds and triggers rollout sync.
  port.seedSecret(projectId, 'own-secret', {
    'managed-by': 'soldeck',
    'soldeck-org': DEFAULT_ORGANIZATION_ID,
    'soldeck-env': envA.id,
  }, 2);
  const createdWithOwn = await service.createUser(dbA, {
    name: 'own_user',
    secretId: 'own-secret',
    confirmation: 'prod-a',
  });
  expect(createdWithOwn).toMatchObject({
    name: 'own_user',
    type: 'BUILT_IN',
    secretId: 'own-secret',
    secretVersion: '3',
  });
  expect(['queued', 'awaiting_confirmation']).toContain(createdWithOwn.secretRollout);
  expect((boss?.send as ReturnType<typeof vi.fn>)).toHaveBeenCalled();
  // Mark the queued rollout completed so subsequent operations on envA are not blocked by the environment lock.
  await harness.pool.query(
    `UPDATE structural_changes SET status = 'succeeded' WHERE organization_id = $1 AND environment_id = $2`,
    [DEFAULT_ORGANIZATION_ID, envA.id],
  );

  // 2. New secret name succeeds on Protected env with confirmation and receives full ownership labels.
  const createdWithNew = await service.createUser(dbA, {
    name: 'new_secret_user',
    secretId: 'brand-new-secret',
    confirmation: 'prod-a',
  });
  expect(createdWithNew).toMatchObject({ name: 'new_secret_user', secretId: 'brand-new-secret', secretVersion: '1' });
  expect(port.getSecretMetadata(projectId, 'brand-new-secret')?.labels).toEqual({
    'managed-by': 'soldeck',
    'soldeck-org': DEFAULT_ORGANIZATION_ID,
    'soldeck-env': envA.id,
    'soldeck-install': (await harness.pool.query('SELECT soldeck_current_install_id()::text AS id')).rows[0].id,
  });

  // 3. Conflicting DB registrations (other environment or other org) reject BEFORE savePassword or createUser.
  createUserSpy.mockClear();
  savePasswordSpy.mockClear();
  await expect(service.createUser(dbA, {
    name: 'cross_env_user',
    secretId: 'env-b-secret',
    confirmation: 'prod-a',
  })).rejects.toThrow('not owned by this Environment');
  await expect(service.createUser(dbA, {
    name: 'cross_org_user',
    secretId: 'other-org-secret',
    confirmation: 'prod-a',
  })).rejects.toThrow('not owned by this Environment');
  expect(savePasswordSpy).not.toHaveBeenCalled();
  expect(createUserSpy).not.toHaveBeenCalled();

  // 4. Unlabeled / partially labeled / foreign-labeled provider secrets reject without addVersion or Cloud SQL mutation.
  port.seedSecret(projectId, 'unlabeled-secret', undefined, 1);
  port.seedSecret(projectId, 'partial-secret', { 'managed-by': 'soldeck', 'soldeck-org': DEFAULT_ORGANIZATION_ID }, 1);
  port.seedSecret(projectId, 'foreign-env-secret', { 'managed-by': 'soldeck', 'soldeck-org': DEFAULT_ORGANIZATION_ID, 'soldeck-env': envB.id }, 1);
  for (const secretId of ['unlabeled-secret', 'partial-secret', 'foreign-env-secret']) {
    createUserSpy.mockClear();
    await expect(service.createUser(dbA, {
      name: 'blocked_user',
      secretId,
      confirmation: 'prod-a',
    })).rejects.toThrow('not owned by this Environment');
    expect(createUserSpy).not.toHaveBeenCalled();
    expect(port.getSecretMetadata(projectId, secretId)?.version).toBe(1);
  }

  // 5. Explicit-password built-in creation on Protected env requires the typed confirmation; IAM creation needs none.
  await expect(service.createUser(dbA, { name: 'explicit_user', password: 'StrongPassword123!' }))
    .rejects.toThrow('Type "prod-a"');
  const explicit = await service.createUser(dbA, { name: 'explicit_user', password: 'StrongPassword123!', confirmation: 'prod-a' });
  expect(explicit).toMatchObject({ name: 'explicit_user', type: 'BUILT_IN' });
  const iam = await operatorService.createUser(dbA, { name: 'iam@example.com', type: 'CLOUD_IAM_USER' });
  expect(iam).toMatchObject({ name: 'iam@example.com', type: 'CLOUD_IAM_USER' });

  // 6. External database rejects Secret Manager storage while explicit-password & IAM workflows stay usable.
  createUserSpy.mockClear();
  savePasswordSpy.mockClear();
  await expect(service.createUser(dbExternal, { name: 'ext_secret_user', secretId: 'any-secret' }))
    .rejects.toThrow('Managed Databases with an Environment');
  expect(savePasswordSpy).not.toHaveBeenCalled();
  expect(createUserSpy).not.toHaveBeenCalled();

  const extExplicit = await service.createUser(dbExternal, { name: 'ext_pw_user', password: 'ExternalPassword123!' });
  expect(extExplicit).toMatchObject({ name: 'ext_pw_user', type: 'BUILT_IN' });
  await expect(service.rotatePassword(dbExternal, {
    name: 'ext_pw_user',
    secretId: 'any-secret',
    cutoverStrategy: 'manual_maintenance',
    maintenanceAcknowledged: true,
  })).rejects.toThrow('Managed Databases with an Environment');
  const extRot = await service.rotatePassword(dbExternal, {
    name: 'ext_pw_user',
    password: 'RotatedExternal123!',
    cutoverStrategy: 'manual_maintenance',
    maintenanceAcknowledged: true,
  });
  expect(extRot.mutation).toMatchObject({ status: 'recovery_required', recoveryCode: 'CUTOVER_APPROVAL_REQUIRED' });
  await service.reconcileMutation(dbExternal, extRot.mutation.id, {
    action: 'confirm_cutover',
    password: 'RotatedExternal123!',
    planDigest: extRot.mutation.cutoverPlanDigest,
  });
  await expect(service.reconcileMutation(dbExternal, extRot.mutation.id, {
    action: 'complete_manual_cutover',
    verificationNote: 'Updated external clients with new password.',
  })).resolves.toMatchObject({ status: 'succeeded' });
}, 30000);

test('GcpDatabaseAdminAdapter enforces secret labels, 403/409 fail-closed rules, Protected confirmation, and direct private URL formatting', async () => {
  const managedProtected: DatabaseTarget = {
    organizationId: DEFAULT_ORGANIZATION_ID,
    id: 'db-1',
    name: 'prod-db',
    projectId: 'gcp-proj',
    region: 'europe-west1',
    cloudTargetId: 'ct-1',
    applicationId: 'app-1',
    environmentId: 'env-prod',
    environmentName: 'prod',
    protectionTier: 'protected',
  };

  // Protected confirmation enforced directly in adapter before any provider call.
  const unusedFetch = vi.fn<typeof fetch>();
  const guardedAdapter = new GcpDatabaseAdminAdapter({ fetchImpl: unusedFetch, accessToken: 'runtime', pollIntervalMs: 0 });
  await expect(guardedAdapter.publishDestinationPassword(managedProtected, 'db-pass', 'SecretPass123!')).rejects.toThrow('Type "prod"');
  expect(unusedFetch).not.toHaveBeenCalled();

  // Provider 403 on GET does NOT attempt secret creation or addVersion.
  const calls403: string[] = [];
  const adapter403 = new GcpDatabaseAdminAdapter({
    accessToken: 'runtime',
    pollIntervalMs: 0,
    fetchImpl: async (input, init) => {
      const url = String(input);
      calls403.push(`${init?.method ?? 'GET'} ${url}`);
      return Response.json({ error: { message: 'denied' } }, { status: 403 });
    },
  });
  await expect(adapter403.publishDestinationPassword(managedProtected, 'secret-403', 'SecretPass123!', 'prod'))
    .rejects.toThrow('insufficient permissions');
  expect(calls403.some(c => c.startsWith('POST ') && c.includes('secretmanager'))).toBe(false);

  // Create-race 409 after 404 aborts cleanly and does NOT append a version.
  const calls409: string[] = [];
  const adapter409 = new GcpDatabaseAdminAdapter({
    accessToken: 'runtime',
    pollIntervalMs: 0,
    fetchImpl: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls409.push(`${method} ${url}`);
      if (method === 'GET' && url.includes('/secrets/race-secret')) return Response.json({}, { status: 404 });
      if (method === 'POST' && url.includes('?secretId=race-secret')) return Response.json({}, { status: 409 });
      return Response.json({ name: 'unexpected' });
    },
  });
  await expect(adapter409.publishDestinationPassword(managedProtected, 'race-secret', 'SecretPass123!', 'prod'))
    .rejects.toThrow('already exists');
  expect(calls409.some(c => c.includes(':addVersion'))).toBe(false);

  // Unlabeled / partially labeled / foreign-labeled provider secrets reject without addVersion.
  for (const labels of [
    undefined,
    { 'managed-by': 'soldeck', 'soldeck-org': DEFAULT_ORGANIZATION_ID },
    { 'managed-by': 'soldeck', 'soldeck-org': DEFAULT_ORGANIZATION_ID, 'soldeck-env': 'other-env' },
  ]) {
    const callsBad: string[] = [];
    const adapterBad = new GcpDatabaseAdminAdapter({
      accessToken: 'runtime',
      pollIntervalMs: 0,
      fetchImpl: async (input, init) => {
        const url = String(input);
        callsBad.push(`${init?.method ?? 'GET'} ${url}`);
        return Response.json(labels ? { labels } : {});
      },
    });
    await expect(adapterBad.publishDestinationPassword(managedProtected, 'foreign-secret', 'SecretPass123!', 'prod'))
      .rejects.toThrow('not owned by this Environment');
    expect(callsBad.some(c => c.includes(':addVersion'))).toBe(false);
  }

  // Private-IP absent must return null directPrivateConnectionUrlTemplate (never substitute public IP),
  // and IPv6 private IP must be bracketed.
  const detailsAdapter = (ipAddresses: { type: string; ipAddress: string }[]) => new GcpDatabaseAdminAdapter({
    accessToken: 'runtime',
    pollIntervalMs: 0,
    fetchImpl: async () => {
      return Response.json({ connectionName: 'gcp-proj:europe-west1:prod-db', state: 'RUNNABLE', ipAddresses });
    },
  });
  const publicOnly = await detailsAdapter([{ type: 'PRIMARY', ipAddress: '34.1.2.3' }]).details(managedProtected);
  expect(publicOnly.privateIp).toBeNull();
  expect(publicOnly.publicIp).toBe('34.1.2.3');
  expect(publicOnly.directPrivateConnectionUrlTemplate).toBeNull();

  const ipv6Private = await detailsAdapter([{ type: 'PRIVATE', ipAddress: 'fd20::10' }]).details(managedProtected);
  expect(ipv6Private.directPrivateConnectionUrlTemplate).toBe('postgresql://<USER>:<PASSWORD>@[fd20::10]:5432/<DATABASE>?sslmode=require');
  expect(ipv6Private.connectionUrlTemplate).toBe('postgresql://<USER>:<PASSWORD>@127.0.0.1:5432/<DATABASE>');
  expect(ipv6Private.cloudSqlProxyCommand).toBe('cloud-sql-proxy gcp-proj:europe-west1:prod-db --private-ip');
});
