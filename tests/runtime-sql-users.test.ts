import { artifactDigest, artifactJson, readArtifact, structuralPlanKey } from '../packages/gcp/src/structural-artifact-store';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import { expect, test, vi } from 'vitest';
import { cloudSqlRuntimeUserPort, computeDesiredRuntimeSqlUsers, reconcileRuntimeSqlUsers, type RuntimeSqlUserPort } from '../packages/gcp/src/runtime-sql-user-reconciler';
import { parseDatabaseSpec, parseJobSpec } from '../packages/core/src/managed-extras';

const target = {
  organizationId: 'org', environmentId: 'env', projectId: 'project', region: 'us-central1',
  changeId: 'change', resourceId: 'db',
};
const prefix = structuralPlanKey(target, 'plan');
const desired = computeDesiredRuntimeSqlUsers(target, [
  { id: 'db', resourceType: 'database', spec: parseDatabaseSpec({
    name: 'primary', postgresVersion: 'POSTGRES_16', tierPreset: 'small', storageGb: 20,
    iamAuthEnabled: true, boundWorkloads: ['worker'], pointInTimeRecovery: true,
    readReplicas: [{ name: 'reader', tierPreset: 'small', storageGb: 20 }],
  }) },
  { id: 'job', resourceType: 'job', spec: parseJobSpec({ name: 'worker', cpuPreset: '1', memoryPreset: '1Gi' }) },
]);

test('computes a canonical workload SQL IAM username for the primary only', () => {
  expect(desired).toEqual([{
    projectId: 'project', instanceName: 'primary', workloadType: 'job', workloadId: 'job',
    name: expect.stringMatching(/^sdw-[0-9a-f]{26}@project\.iam$/), type: 'CLOUD_IAM_SERVICE_ACCOUNT',
  }]);
});

test('resumes polling the recorded operation without submitting a second creation', async () => {
  const store = new InMemoryStructuralArtifactStore();
  let visible = false;
  const port = {
    list: vi.fn(async () => visible ? [desired[0]] : []),
    pending: vi.fn(async () => []),
    create: vi.fn(async () => {
      expect(await store.list(prefix + '/sql-users/')).toMatchObject({ kind: 'ok', value: [expect.any(String)] });
      return { name: 'operation', status: 'PENDING' };
    }),
    operation: vi.fn<RuntimeSqlUserPort['operation']>().mockRejectedValueOnce(new Error('transient'))
      .mockImplementation(async () => {
        visible = true;
        return { name: 'operation', status: 'DONE' };
      }),
  };
  await expect(reconcileRuntimeSqlUsers(store, prefix, desired, port)).rejects.toThrow('transient');
  await reconcileRuntimeSqlUsers(store, prefix, desired, port);
  expect(port.create).toHaveBeenCalledTimes(1);
  expect(port.operation).toHaveBeenLastCalledWith(desired[0], 'operation');
});

test('fails a conflicting user without submitting any mutation', async () => {
  const store = new InMemoryStructuralArtifactStore();
  const port = {
    list: vi.fn(async () => [{ name: desired[0].name, type: 'BUILT_IN' }]),
    create: vi.fn(), pending: vi.fn(), operation: vi.fn(),
  };
  await expect(reconcileRuntimeSqlUsers(store, prefix, desired, port)).rejects.toThrow('conflicting user type');
  expect(port.create).not.toHaveBeenCalled();
});


test('discovers the exact user after an ambiguous create response', async () => {
  const store = new InMemoryStructuralArtifactStore();
  let visible = false;
  const port = {
    list: vi.fn(async () => visible ? [desired[0]] : []),
    pending: vi.fn(async () => []),
    create: vi.fn(async () => {
      visible = true;
      throw new Error('connection interrupted');
    }),
    operation: vi.fn(),
  };
  await expect(reconcileRuntimeSqlUsers(store, prefix, desired, port)).rejects.toThrow('connection interrupted');
  await reconcileRuntimeSqlUsers(store, prefix, desired, port);
  expect(port.create).toHaveBeenCalledTimes(1);
  expect(port.operation).not.toHaveBeenCalled();
});

test('requests SQL v1, pages on CREATE_USER, and refreshes bearer credentials only once per 401', async () => {
  const resolveToken = vi.fn(async refresh => refresh ? 'fresh' : 'expired');
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json({
      items: [
        { name: 'create', status: 'PENDING', operationType: 'CREATE_USER' },
        { name: 'done', status: 'DONE', operationType: 'CREATE_USER' },
        { name: 'unrelated', status: 'PENDING', operationType: 'INSERT_USER' },
      ],
      nextPageToken: 'next',
    }))
    .mockResolvedValueOnce(Response.json({ items: [{ name: 'paged', status: 'RUNNING', operationType: 'CREATE_USER' }] }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }));
  const port = cloudSqlRuntimeUserPort(resolveToken, fetchImpl);
  expect((await port.pending(desired[0])).map(operation => operation.name)).toEqual(['create', 'paged']);
  await expect(port.create(desired[0])).rejects.toThrow('HTTP 401');
  const operations = 'https://sqladmin.googleapis.com/v1/projects/project/operations?instance=primary';
  const users = 'https://sqladmin.googleapis.com/v1/projects/project/instances/primary/users';
  expect(fetchImpl.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
    [operations, 'GET'],
    [operations, 'GET'],
    [operations + '&pageToken=next', 'GET'],
    [users, 'POST'],
    [users, 'POST'],
  ]);
  expect(fetchImpl.mock.calls.every(([url]) => !String(url).includes('/sql/v1/'))).toBe(true);
  expect(resolveToken.mock.calls).toEqual([[false], [true], [false], [false], [true]]);
  expect(new Headers(fetchImpl.mock.calls[4][1]?.headers).get('authorization')).toBe('Bearer fresh');
  expect(fetchImpl.mock.calls[4][1]?.method).toBe('POST');
});

test('lists and creates users and polls operations on exact Cloud SQL v1 paths', async () => {
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ items: [] }))
    .mockResolvedValueOnce(Response.json({ name: 'insert-user', status: 'PENDING' }))
    .mockResolvedValueOnce(Response.json({ name: 'insert-user', status: 'DONE' }));
  const port = cloudSqlRuntimeUserPort(async () => 'test-token', fetchImpl);
  const user = desired[0];
  await port.list(user);
  const created = await port.create(user);
  await port.operation(user, created.name);
  const project = 'https://sqladmin.googleapis.com/v1/projects/project';
  expect(fetchImpl.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
    [project + '/instances/primary/users', 'GET'],
    [project + '/instances/primary/users', 'POST'],
    [project + '/operations/insert-user', 'GET'],
  ]);
  expect(fetchImpl.mock.calls.every(([url]) => !String(url).includes('/sql/v1/'))).toBe(true);
});

test.each([0, 1, 2])('a lost POST response recovers safely with %i pending instance operations', async pendingCount => {
  const store = new InMemoryStructuralArtifactStore();
  let visible = false;
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (init?.method === 'POST') throw new Error('connection interrupted');
    if (path.endsWith('/users')) return Response.json({ items: visible ? [desired[0]] : [] });
    if (path.endsWith('/operations')) return Response.json({
      items: Array.from({ length: pendingCount }, (_, id) => ({
        name: 'op-' + id, status: 'RUNNING', operationType: 'CREATE_USER',
      })),
    });
    visible = true;
    return Response.json({ name: 'op-0', status: 'DONE' });
  });
  const tokenProvider = vi.fn(async () => 'token');
  await expect(reconcileRuntimeSqlUsers(store, prefix, desired, cloudSqlRuntimeUserPort(tokenProvider, fetchImpl)))
    .rejects.toThrow('connection interrupted');
  const recovery = reconcileRuntimeSqlUsers(store, prefix, desired, cloudSqlRuntimeUserPort(tokenProvider, fetchImpl));
  if (pendingCount === 1) await expect(recovery).resolves.toBeUndefined();
  else await expect(recovery).rejects.toThrow(pendingCount === 0 ? 'connection interrupted' : 'outcome is uncertain');
  expect(fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(pendingCount === 0 ? 2 : 1);
  expect(fetchImpl.mock.calls.filter(([url]) => String(url).endsWith('/operations/op-0'))).toHaveLength(pendingCount === 1 ? 1 : 0);
});

test('concurrent SQL user writers submit one create after writing the intent', async () => {
  const store = new InMemoryStructuralArtifactStore();
  const port: RuntimeSqlUserPort = {
    list: vi.fn(async () => []),
    pending: vi.fn(async () => []),
    create: vi.fn(async () => ({ name: 'op', status: 'DONE' })),
    operation: vi.fn(),
  };
  const results = await Promise.allSettled([
    reconcileRuntimeSqlUsers(store, prefix, desired, port),
    reconcileRuntimeSqlUsers(store, prefix, desired, port),
  ]);
  expect(results).toContainEqual({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('changed concurrently') }) });
  expect(port.create).toHaveBeenCalledTimes(1);
});

const identity = artifactDigest(artifactJson([desired[0].projectId, desired[0].instanceName, desired[0].name, desired[0].type]));
const journalKey = prefix + '/sql-users/' + identity + '.json';
const failedOperation = { name: 'old', status: 'DONE', error: { errors: [{ code: 'CREATE_FAILED' }] } };

test.each(['recorded failed operation', 'intent with no candidate', 'intent with a failed candidate'])(
  'reclaims %s and persists a single new attempt even when that attempt fails', async scenario => {
    const store = new InMemoryStructuralArtifactStore();
    const recorded = scenario === 'recorded failed operation';
    const seed = await store.putImmutable(journalKey, artifactJson({ identity, operation: recorded ? 'old' : undefined }));
    const pending = vi.fn<RuntimeSqlUserPort['pending']>().mockResolvedValue([]);
    if (scenario === 'intent with a failed candidate') {
      pending.mockResolvedValueOnce([{ ...failedOperation, name: 'old' }]);
    }
    const create = vi.fn(async () => {
      const checkpoint = (await readArtifact(store, journalKey))!;
      expect(checkpoint.generation).not.toBe(seed.kind === 'ok' ? seed.value : undefined);
      expect(JSON.parse(checkpoint.bytes.toString())).toEqual({ identity });
      return { ...failedOperation, name: 'new' };
    });
    const port = {
      list: vi.fn(async () => []), pending, create,
      operation: vi.fn(async () => failedOperation),
    } satisfies RuntimeSqlUserPort;
    await expect(reconcileRuntimeSqlUsers(store, prefix, desired, port)).rejects.toThrow('creation failed');
    expect(create).toHaveBeenCalledOnce();
    expect(JSON.parse((await readArtifact(store, journalKey))!.bytes.toString())).toEqual({ identity, operation: 'new' });
  },
);

test.each(['exact', 'conflicting'])('checks an appearing %s user after a failed recorded operation', async type => {
  const store = new InMemoryStructuralArtifactStore();
  await store.putImmutable(journalKey, artifactJson({ identity, operation: 'old' }));
  const port: RuntimeSqlUserPort = {
    list: vi.fn<RuntimeSqlUserPort['list']>().mockResolvedValueOnce([]).mockResolvedValue([
      { ...desired[0], type: type === 'exact' ? desired[0].type : 'BUILT_IN' },
    ]),
    pending: vi.fn(), create: vi.fn(), operation: vi.fn(async () => failedOperation),
  };
  const result = reconcileRuntimeSqlUsers(store, prefix, desired, port);
  if (type === 'exact') await expect(result).resolves.toBeUndefined();
  else await expect(result).rejects.toThrow('conflicting user type');
  expect(port.create).not.toHaveBeenCalled();
  expect(port.pending).not.toHaveBeenCalled();
});

test.each(['pending query failure', 'active candidate', 'unknown status', 'missing operation', 'successful operation'])(
  'keeps a recorded handle with %s without creating again', async failure => {
    const store = new InMemoryStructuralArtifactStore();
    await store.putImmutable(journalKey, artifactJson({ identity, operation: 'old' }));
    const pending = vi.fn<RuntimeSqlUserPort['pending']>().mockResolvedValue([{ name: 'active', status: 'RUNNING' }]);
    const operation = vi.fn<RuntimeSqlUserPort['operation']>().mockResolvedValue(failedOperation);
    if (failure === 'pending query failure') pending.mockRejectedValue(new Error('cannot list operations'));
    if (failure === 'missing operation') operation.mockRejectedValue(new Error('operation unavailable'));
    if (failure === 'unknown status') operation.mockResolvedValue({ name: 'old', status: 'UNKNOWN' });
    if (failure === 'successful operation') operation.mockResolvedValue({ name: 'old', status: 'DONE' });
    const port = { list: vi.fn(async () => []), create: vi.fn(), operation, pending } satisfies RuntimeSqlUserPort;
    await expect(reconcileRuntimeSqlUsers(store, prefix, desired, port)).rejects.toThrow(
      /outcome is uncertain|cannot list operations|operation unavailable|did not return the created user/,
    );
    if (failure === 'successful operation') expect(pending).not.toHaveBeenCalled();
    expect(port.create).not.toHaveBeenCalled();
    expect(JSON.parse((await readArtifact(store, journalKey))!.bytes.toString())).toEqual({ identity, operation: 'old' });
  },
);

test('handleless intent fails closed without creating again when the pending candidate succeeds DONE while user remains absent', async () => {
  const store = new InMemoryStructuralArtifactStore();
  await store.putImmutable(journalKey, artifactJson({ identity }));
  const port: RuntimeSqlUserPort = {
    list: vi.fn(async () => []),
    pending: vi.fn<RuntimeSqlUserPort['pending']>()
      .mockResolvedValueOnce([{ name: 'op-pending-ok', status: 'DONE' }])
      .mockResolvedValue([]),
    create: vi.fn(),
    operation: vi.fn(),
  };
  await expect(reconcileRuntimeSqlUsers(store, prefix, desired, port)).rejects.toThrow('did not return the created user');
  expect(port.create).not.toHaveBeenCalled();
});
