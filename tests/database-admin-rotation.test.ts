import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { GcpDatabaseAdminAdapter } from '../packages/gcp/src/gcp-database-admin';
import { FakeDatabaseAdminAdapter } from '../packages/gcp/src/fakes/gcp-database-admin';
import { DatabaseAdminProviderError } from '../packages/core/src/database-admin';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { runStructuralWorker, STRUCTURAL_CHANGE_QUEUE } from '../packages/db/src/managed-resources';
import { applications, databaseAdministration, DEFAULT_ORGANIZATION_ID as org } from '../packages/db/src/index';
import { plainMessage } from '../apps/web/src/lib/plain-messages';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

let harness: Awaited<ReturnType<typeof createHarness>>;
const actor = { actor: 'rotation-admin', organizationId: org } as const;
const password = 'Never-persist-this\n"credential"';

beforeAll(async () => { harness = await createHarness(); });
afterAll(async () => { await harness?.close(); });

async function fixture(name: string) {
  const projectId = 'rot-test-' + name.slice(0, 20);
  const target = await harness.targets.register({ projectId, displayName: name, defaultRegion: 'europe-west1' });
  const apps = applications(harness.pool, org);
  const app = await apps.createApplication({ name });
  const env = await apps.createEnvironment(app.id, { name: 'prod', cloudTargetId: target.id, protectionTier: 'protected' });
  const id = randomUUID();
  await harness.pool.query(`INSERT INTO managed_resources (organization_id,environment_id,id,resource_type,name,spec,applied_spec,status)
    VALUES ($1,$2,$3,'database','main-db','{}','{}','healthy'),
      ($1,$2,$4,'secret','db-password','{"name":"db-password","hasValue":true,"version":"1"}',
        '{"name":"db-password","hasValue":true,"version":"1"}','healthy')`, [org, env.id, id, randomUUID()]);
  const port = new FakeDatabaseAdminAdapter();
  port.seedSecret(projectId, 'db-password', { 'managed-by': 'soldeck', 'soldeck-org': org, 'soldeck-env': env.id }, 1);
  port.seedSecretVersion(projectId, 'db-password', '1', 'old-secret-version-1');
  const service = databaseAdministration(harness.pool, actor, port, harness.boss);
  await service.createUser(id, { name: 'app_user', password: 'old-secret-version-1', confirmation: 'prod' });
  const rotate = (cutoverStrategy: 'managed_maintenance' | 'manual_maintenance' = 'manual_maintenance') =>
    service.rotatePassword(id, {
      name: 'app_user',
      password,
      secretId: 'db-password',
      confirmation: 'prod',
      cutoverStrategy,
      maintenanceAcknowledged: true,
    });
  return { id, env, projectId, port, service, rotate };
}

test('definitive pre-SQL publication failure leaves SQL untouched and destroys the staged version', async () => {
  const f = await fixture('pub-rejected');
  const submit = vi.spyOn(f.port, 'submitMutation');
  vi.spyOn(f.port, 'publishDestinationPassword').mockRejectedValueOnce(new DatabaseAdminProviderError(true));
  const cleanup = vi.spyOn(f.port, 'cleanupStagingSecret');
  await expect(f.rotate('manual_maintenance')).rejects.toMatchObject({ status: 502 });
  expect(submit).not.toHaveBeenCalled();
  expect(f.port.getSecretMetadata(f.projectId, 'db-password')?.version).toBe(1);
  expect(cleanup).toHaveBeenCalledOnce();
  const [mutation] = await f.service.listMutations(f.id);
  expect(mutation).toMatchObject({ status: 'failed', cleanupState: 'complete' });
});

test('SQL rejection or failure after cutover approval destroys staging and never repeats SQL', async () => {
  for (const reason of ['rejected', 'failed'] as const) {
    const f = await fixture('sql-' + reason);
    const prepared = await f.rotate('manual_maintenance');
    expect(prepared.mutation).toMatchObject({ status: 'recovery_required', recoveryCode: 'CUTOVER_APPROVAL_REQUIRED' });
    if (reason === 'rejected') vi.spyOn(f.port, 'submitMutation').mockRejectedValueOnce(new DatabaseAdminProviderError(true));
    else vi.spyOn(f.port, 'getCloudSqlOperation').mockImplementationOnce(async handle => ({
      status: 'DONE', handle, errors: [{ code: 'INVALID', message: password }],
    }));
    const cleanup = vi.spyOn(f.port, 'cleanupStagingSecret');
    const result = await f.service.reconcileMutation(f.id, prepared.mutation.id, {
      action: 'confirm_cutover',
      confirmation: 'prod',
      planDigest: prepared.mutation.cutoverPlanDigest,
    });
    expect(result).toMatchObject({ status: 'failed', cleanupState: 'complete' });
    expect(cleanup).toHaveBeenCalledOnce();
    expect(JSON.stringify(result)).not.toContain('Never-persist');
  }
});

test('adopt_destination_version verifies payload with timingSafeEqual and rejects wrong version, disabled version, or missing staging', async () => {
  const f = await fixture('publish-unknown');
  const publishOnce = f.port.publishDestinationPassword.bind(f.port);
  const publish = vi.spyOn(f.port, 'publishDestinationPassword').mockImplementationOnce(async (...args) => {
    await publishOnce(...args);
    throw new Error('The response was lost: ' + password);
  });
  const submit = vi.spyOn(f.port, 'submitMutation');
  const { mutation } = await f.rotate('manual_maintenance');
  expect(mutation).toMatchObject({ status: 'recovery_required', recoveryCode: 'SECRET_PUBLICATION_AMBIGUOUS' });
  expect(submit).not.toHaveBeenCalled();
  expect(JSON.stringify(mutation)).not.toContain('Never-persist');
  expect(f.port.getSecretMetadata(f.projectId, 'db-password')?.version).toBe(2);
  expect(publish).toHaveBeenCalledOnce();

  const adopt = (secretVersion: string) =>
    f.service.reconcileMutation(f.id, mutation.id, { action: 'adopt_destination_version', secretVersion });

  // Non-numeric rejected 400; non-existent version 3 rejected 409; OLD enabled version 1 (wrong payload!) rejected 409!
  await expect(adopt('latest')).rejects.toMatchObject({ status: 400 });
  await expect(adopt('3')).rejects.toMatchObject({ status: 409 });
  await expect(adopt('1')).rejects.toMatchObject({ status: 409 });

  // Disabled version 2 rejected 409!
  f.port.disableSecretVersion(f.projectId, 'db-password', '2');
  await expect(adopt('2')).rejects.toMatchObject({ status: 409 });

  // Re-enable by adopting on fresh fixture with matching payload v2 -> transitions safely to CUTOVER_APPROVAL_REQUIRED.
  const f2 = await fixture('publish-adopt-ok');
  const pub2 = f2.port.publishDestinationPassword.bind(f2.port);
  vi.spyOn(f2.port, 'publishDestinationPassword').mockImplementationOnce(async (...args) => {
    await pub2(...args);
    throw new Error('network lost');
  });
  const m2 = (await f2.rotate('manual_maintenance')).mutation;
  expect(m2.recoveryCode).toBe('SECRET_PUBLICATION_AMBIGUOUS');
  // Adopting version 1 (wrong payload) fails; adopting version 2 (matching payload) succeeds!
  await expect(f2.service.reconcileMutation(f2.id, m2.id, { action: 'adopt_destination_version', secretVersion: '1' }))
    .rejects.toMatchObject({ status: 409 });
  const adopted = await f2.service.reconcileMutation(f2.id, m2.id, { action: 'adopt_destination_version', secretVersion: '2' });
  expect(adopted).toMatchObject({
    status: 'recovery_required',
    stage: 'awaiting_cutover_approval',
    recoveryCode: 'CUTOVER_APPROVAL_REQUIRED',
    secretVersion: '2',
  });
  const persisted = JSON.stringify([
    adopted,
    (await harness.pool.query('SELECT * FROM database_admin_mutations WHERE database_id=$1', [f2.id])).rows,
    (await harness.pool.query('SELECT * FROM audit_log WHERE environment_id=$1', [f2.env.id])).rows,
  ]);
  for (const value of [password, JSON.stringify(password).slice(1, -1), Buffer.from(password).toString('base64')]) {
    expect(persisted).not.toContain(value);
  }
});

test('cancelling ambiguous staging or pre-SQL cutover releases the reservation and cleans staging', async () => {
  const f = await fixture('staging-cancel');
  vi.spyOn(f.port, 'stagePassword').mockRejectedValueOnce(new Error('staging response was lost'));
  const { mutation } = await f.rotate('manual_maintenance');
  const secretId = 'soldeck-stage-' + mutation.id.replaceAll('-', '');
  const versions = ['1', '2'].map(secretVersion => ({ secretId, secretVersion }));
  const inspect = vi.spyOn(f.port, 'inspectStagingSecret').mockResolvedValue({ versions });
  const cleanup = vi.spyOn(f.port, 'cleanupStagingSecret').mockRejectedValueOnce(new Error('cleanup unavailable'));
  const submit = vi.spyOn(f.port, 'submitMutation');
  expect(await f.service.reconcileMutation(f.id, mutation.id)).toMatchObject({
    status: 'recovery_required', recoveryCode: 'STAGING_SECRET_AMBIGUOUS',
  });
  expect(await f.service.reconcileMutation(f.id, mutation.id, { action: 'cancel' })).toMatchObject({
    status: 'failed', stage: 'complete', cleanupState: 'failed',
  });
  expect(submit).not.toHaveBeenCalled();
  await expect(f.service.createDatabase(f.id, { name: 'next_mutation' })).resolves.toMatchObject({
    mutation: { status: 'succeeded' },
  });
  expect(await f.service.reconcileMutation(f.id, mutation.id)).toMatchObject({ status: 'failed', cleanupState: 'complete' });
  expect(inspect).toHaveBeenLastCalledWith(expect.objectContaining({ id: f.id }), mutation.id, true);
  expect(cleanup.mock.calls.map(([, ref]) => ref)).toEqual([versions[0], ...versions]);
});

test('managed cutover rollout reports structural change status without double confirmation', async () => {
  const f = await fixture('rollout-managed');
  const tofu = new FakeOpenTofuExecutionAdapter();
  const serviceWithVerifier = databaseAdministration(harness.pool, actor, f.port, harness.boss, {
    verifyPlanBundle: tofu.verifyPlanBundle.bind(tofu),
  });
  await runStructuralWorker(harness.pool, harness.boss, tofu);
  try {
    const { mutation } = await serviceWithVerifier.rotatePassword(f.id, {
      name: 'app_user',
      password,
      secretId: 'db-password',
      confirmation: 'prod',
      cutoverStrategy: 'managed_maintenance',
      maintenanceAcknowledged: true,
    });
    await vi.waitFor(async () => {
      const { rows: [change] } = await harness.pool.query<{ status: string }>(
        'SELECT status FROM structural_changes WHERE id=$1',
        [mutation.cutoverPlanChangeId],
      );
      expect(change?.status).toBe('awaiting_confirmation');
    }, { timeout: WAIT_TIME_MS });
    const awaiting = await serviceWithVerifier.reconcileMutation(f.id, mutation.id);
    expect(awaiting.recoveryCode).toBe('CUTOVER_APPROVAL_REQUIRED');
    await serviceWithVerifier.reconcileMutation(f.id, mutation.id, {
      action: 'confirm_cutover',
      confirmation: 'prod',
      planDigest: awaiting.cutoverPlanDigest!,
    });
    await vi.waitFor(async () => {
      const done = await serviceWithVerifier.reconcileMutation(f.id, mutation.id);
      expect(done).toMatchObject({ status: 'succeeded', rolloutChangeStatus: 'succeeded', cleanupState: 'complete' });
      expect(done.rolloutAppliedAt).toEqual(expect.any(String));
    }, { timeout: WAIT_TIME_MS });
  } finally {
    await harness.boss.offWork(STRUCTURAL_CHANGE_QUEUE);
  }
});

test('the GCP adapter verifies ownership, enabled state, and constant-time payload equality without leaking secrets', async () => {
  const target = {
    organizationId: org, id: randomUUID(), cloudTargetId: randomUUID(), projectId: 'soldeck-verify-test',
    name: 'main', region: 'europe-west1', applicationId: null, environmentId: randomUUID(),
    environmentName: 'prod', protectionTier: 'protected' as const,
  };
  let owner = target.environmentId;
  let state = 'ENABLED';
  let storedPayload = password;
  const fetchImpl = vi.fn<typeof fetch>(async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/secrets/db-password')) {
      return Response.json({ labels: { 'managed-by': 'soldeck', 'soldeck-org': org, 'soldeck-env': owner } });
    }
    if (url.pathname.endsWith('/secrets/db-password/versions/2')) return Response.json({ state });
    if (url.pathname.endsWith('/secrets/db-password/versions/2:access')) {
      return Response.json({ payload: { data: Buffer.from(storedPayload, 'utf8').toString('base64') } });
    }
    return Response.json({}, { status: 404 });
  });
  const adapter = new GcpDatabaseAdminAdapter({ fetchImpl, accessToken: 'runtime', account: 'you@example.com' });
  const verify = (secretVersion: string, expected?: string) =>
    adapter.verifyDestinationSecretVersion(target, { secretId: 'db-password', secretVersion }, expected);

  await expect(verify('2', password)).resolves.toBeUndefined();
  // Wrong payload (same or different length) rejected without leaking either password.
  storedPayload = 'wrong-password-payload';
  await expect(verify('2', password)).rejects.toThrow(/^Database administration provider request failed\.$/);
  storedPayload = password;
  await expect(verify('3', password)).rejects.toThrow();
  state = 'DISABLED';
  await expect(verify('2', password)).rejects.toThrow();
  state = 'ENABLED';
  owner = randomUUID();
  await expect(verify('2', password)).rejects.toThrow();
  fetchImpl.mockClear();
  await expect(verify('latest', password)).rejects.toThrow();
  expect(fetchImpl).not.toHaveBeenCalled();
});

test('GCP adapter verifyMutationOperation rejects wrong principal, multiple candidates across pages, wrong object state, and rotation without audit evidence', async () => {
  const target = {
    organizationId: org, id: randomUUID(), cloudTargetId: randomUUID(), projectId: 'soldeck-m4-test',
    name: 'main', region: 'europe-west1', applicationId: null, environmentId: randomUUID(),
    environmentName: 'prod', protectionTier: 'protected' as const,
  };
  const startedAt = new Date('2026-11-27T12:00:00Z');
  const signedInUser = 'you@example.com';
  let opResponse: Record<string, unknown> = {
    name: 'op-1', targetId: 'main', operationType: 'CREATE_DATABASE',
    status: 'DONE', insertTime: '2026-11-27T12:00:05Z', user: signedInUser,
  };
  let page1Ops: Record<string, unknown>[] = [opResponse];
  let page2Ops: Record<string, unknown>[] = [];
  let databases: { name: string }[] = [{ name: 'analytics' }];

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === 'logging.googleapis.com') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { filter?: string };
      if (body.filter?.includes('audit-1')) {
        return Response.json({
          entries: [{
            insertId: 'audit-1',
            logName: 'projects/soldeck-m4-test/logs/cloudaudit.googleapis.com%2Fdata_access',
            timestamp: '2026-11-27T12:00:05Z',
            resource: { labels: { project_id: 'soldeck-m4-test', database_id: 'soldeck-m4-test:main' } },
            operation: { first: true, id: 'op-1', producer: 'cloudsql.googleapis.com' },
            protoPayload: {
              serviceName: 'cloudsql.googleapis.com',
              methodName: 'cloudsql.databases.create',
              resourceName: 'projects/soldeck-m4-test/instances/main',
              authenticationInfo: { principalEmail: signedInUser },
              request: { instance: 'main', project: 'soldeck-m4-test', body: { name: 'analytics' } },
              response: { name: 'op-1', targetId: 'main' },
            },
          }],
        });
      }
      if (body.filter?.includes('audit-rot-1')) {
        return Response.json({
          entries: [{
            insertId: 'audit-rot-1',
            logName: 'projects/soldeck-m4-test/logs/cloudaudit.googleapis.com%2Fdata_access',
            timestamp: '2026-11-27T12:00:05Z',
            resource: { labels: { project_id: 'soldeck-m4-test', database_id: 'soldeck-m4-test:main' } },
            operation: { first: true, id: 'op-1', producer: 'cloudsql.googleapis.com' },
            protoPayload: {
              serviceName: 'cloudsql.googleapis.com',
              methodName: 'cloudsql.users.update',
              resourceName: 'projects/soldeck-m4-test/instances/main',
              authenticationInfo: { principalEmail: signedInUser },
              request: { instance: 'main', project: 'soldeck-m4-test', name: 'app_user', body: { name: 'app_user' } },
              response: { name: 'op-1', targetId: 'main' },
            },
          }],
        });
      }
      return Response.json({ entries: [] });
    }
    if (url.pathname.endsWith('/operations/op-1')) return Response.json(opResponse);
    if (url.pathname.endsWith('/operations')) {
      const token = url.searchParams.get('pageToken');
      if (!token) return Response.json({ items: page1Ops, ...(page2Ops.length ? { nextPageToken: 'p2' } : {}) });
      return Response.json({ items: page2Ops });
    }
    if (url.pathname.endsWith('/databases')) return Response.json({ items: databases });
    return Response.json({});
  };
  const adapter = new GcpDatabaseAdminAdapter({ fetchImpl, accessToken: 'runtime', account: 'you@example.com' });
  const handle = { projectId: target.projectId, operationName: 'op-1' };

  // 1. Valid unique completed create_database matching live object passes.
  await expect(
    adapter.verifyMutationOperation(target, 'create_database', handle, startedAt, { objectName: 'analytics', startedAt }),
  ).resolves.toBeUndefined();

  // 2. Wrong object (analytics missing from live databases) fails!
  databases = [{ name: 'other_db' }];
  await expect(
    adapter.verifyMutationOperation(target, 'create_database', handle, startedAt, { objectName: 'analytics', startedAt }),
  ).rejects.toThrow('live logical database state');
  databases = [{ name: 'analytics' }];

  // 3. Multiple same-type candidates across pages without audit evidence fails; with verified Cloud Audit Log entry passes.
  page2Ops = [{ name: 'op-2', targetId: 'main', operationType: 'CREATE_DATABASE', status: 'DONE', insertTime: '2026-11-27T12:00:10Z', user: signedInUser }];
  await expect(
    adapter.verifyMutationOperation(target, 'create_database', handle, startedAt, { objectName: 'analytics', startedAt }),
  ).rejects.toThrow('Verified Cloud Audit Log evidence');
  await expect(
    adapter.verifyMutationOperation(target, 'create_database', handle, startedAt, {
      objectName: 'analytics',
      startedAt,
      auditEvidence: { logEntryId: 'audit-1', summary: 'Confirmed analytics creation' },
    }),
  ).resolves.toBeUndefined();
  page2Ops = [];

  // 4. Wrong initiating principal fails!
  opResponse = { ...opResponse, user: 'intruder@evil.iam.gserviceaccount.com' };
  await expect(
    adapter.verifyMutationOperation(target, 'create_database', handle, startedAt, { objectName: 'analytics', startedAt }),
  ).rejects.toThrow('principal');

  // 5. Password rotation ALWAYS requires verified Cloud Audit Log evidence!
  opResponse = { name: 'op-1', targetId: 'main', operationType: 'UPDATE_USER', status: 'DONE', insertTime: '2026-11-27T12:00:05Z', user: signedInUser };
  page1Ops = [opResponse];
  await expect(
    adapter.verifyMutationOperation(target, 'rotate_password', handle, startedAt, { objectName: 'app_user', startedAt }),
  ).rejects.toThrow('Verified Cloud Audit Log evidence');
  await expect(
    adapter.verifyMutationOperation(target, 'rotate_password', handle, startedAt, {
      objectName: 'app_user',
      startedAt,
      auditEvidence: { logEntryId: 'audit-rot-1', summary: 'Verified UPDATE_USER for app_user' },
    }),
  ).resolves.toBeUndefined();
});

test('GCP adapter disableDestinationSecretVersion disables enabled owned numeric versions idempotently and rejects invalid targets', async () => {
  const target = {
    organizationId: org, id: randomUUID(), cloudTargetId: randomUUID(), projectId: 'soldeck-disable-test',
    name: 'main', region: 'europe-west1', applicationId: null, environmentId: randomUUID(),
    environmentName: 'prod', protectionTier: 'protected' as const,
  };
  let versionState = 'ENABLED';
  const disableCalls: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/secrets/db-password')) {
      return Response.json({ labels: { 'managed-by': 'soldeck', 'soldeck-org': org, 'soldeck-env': target.environmentId } });
    }
    if (url.pathname.endsWith('/versions/2:disable') && init?.method === 'POST') {
      disableCalls.push(url.pathname);
      versionState = 'DISABLED';
      return Response.json({ state: 'DISABLED' });
    }
    if (url.pathname.endsWith('/versions/2')) return Response.json({ state: versionState });
    return Response.json({}, { status: 404 });
  };
  const adapter = new GcpDatabaseAdminAdapter({ fetchImpl, accessToken: 'runtime', account: 'you@example.com' });
  await adapter.disableDestinationSecretVersion(target, { secretId: 'db-password', secretVersion: '2' });
  expect(disableCalls).toHaveLength(1);
  // Second call is idempotent on DISABLED version.
  await adapter.disableDestinationSecretVersion(target, { secretId: 'db-password', secretVersion: '2' });
  expect(disableCalls).toHaveLength(1);
  // Rejects non-numeric 'latest'.
  await expect(adapter.disableDestinationSecretVersion(target, { secretId: 'db-password', secretVersion: 'latest' })).rejects.toThrow();
});

test('GCP adapter fails closed when Cloud SQL operation pagination exceeds the 50-page cap', async () => {
  const target = {
    organizationId: org, id: randomUUID(), cloudTargetId: randomUUID(), projectId: 'soldeck-cap-test',
    name: 'main', region: 'europe-west1', applicationId: null, environmentId: randomUUID(),
    environmentName: 'prod', protectionTier: 'protected' as const,
  };
  const startedAt = new Date('2026-11-27T12:00:00Z');
  const signedInUser = 'you@example.com';
  const fetchImpl: typeof fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/operations/op-1')) {
      return Response.json({
        name: 'op-1', targetId: 'main', operationType: 'CREATE_DATABASE',
        status: 'DONE', insertTime: '2026-11-27T12:00:05Z', user: signedInUser,
      });
    }
    if (url.pathname.endsWith('/operations')) {
      const page = Number(url.searchParams.get('pageToken') ?? '1');
      // 51st page contains a matching operation beyond the 50-page cap.
      if (page === 51) {
        return Response.json({
          items: [{
            name: 'op-page-51', targetId: 'main', operationType: 'CREATE_DATABASE',
            status: 'DONE', insertTime: '2026-11-27T12:00:10Z', user: signedInUser,
          }],
        });
      }
      return Response.json({ items: [], nextPageToken: String(page + 1) });
    }
    return Response.json({ items: [] });
  };
  const adapter = new GcpDatabaseAdminAdapter({ fetchImpl, accessToken: 'runtime', account: 'you@example.com' });
  await expect(
    adapter.verifyMutationOperation(target, 'create_database', { projectId: target.projectId, operationName: 'op-1' }, startedAt, {
      objectName: 'analytics',
      startedAt,
    }),
  ).rejects.toThrow('pagination limit');
  await expect(
    adapter.verifyNoMatchingOperation(target, 'create_database', { objectName: 'analytics', startedAt }),
  ).rejects.toThrow('pagination limit');
});

test('recovery refusals explain themselves in plain words', async () => {
  const f = await fixture('plain-refusals');
  const prepared = await f.rotate('manual_maintenance');
  expect(prepared.mutation).toMatchObject({ status: 'recovery_required', recoveryCode: 'CUTOVER_APPROVAL_REQUIRED' });
  const submit = vi.spyOn(f.port, 'submitMutation');
  const refusal = async (body: Record<string, unknown>) => {
    const error = await f.service.reconcileMutation(f.id, prepared.mutation.id, body as never).then(() => null, (e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    return error!.message;
  };
  // A stale preview fingerprint is refused, and the message says what to do next.
  expect(await refusal({ action: 'confirm_cutover', confirmation: 'prod', planDigest: 'b'.repeat(64) }))
    .toBe('The switch-over preview changed after you opened it. Refresh the page and review it again before you approve.');
  expect(await refusal({ action: 'no_such_action' })).toBe('Choose a supported recovery action for this database change.');
  // An unknown change id is a 404; the worker-side wording is mapped to plain words when it is shown.
  const missing = await f.service.reconcileMutation(f.id, randomUUID(), {}).then(() => null, (e: Error & { status?: number }) => e);
  expect(missing?.status).toBe(404);
  expect(plainMessage(missing!.message)).toBe('This database change was not found.');
  expect(submit).not.toHaveBeenCalled();
});
