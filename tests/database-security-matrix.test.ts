import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { GET as observeManaged } from '../apps/web/src/app/api/environments/[id]/observe/route';
import * as runtime from '../apps/web/src/runtime';
import { FakeDatabaseAdminAdapter } from '../apps/worker/src/gcp-database-admin';
import { createMemoryGoogleSessionStore, setGoogleSessionDependencies } from '../apps/web/src/google-session';
import { confirmEnvironmentTeardown, listEnvironmentTeardowns, reconcileEnvironmentTeardown, requestEnvironmentTeardown } from '../apps/web/src/audit-teardown-api';
import { databaseAdminHandler, getDatabaseMutationHandler, listDatabaseMutationsHandler, reconcileDatabaseMutationHandler } from '../apps/web/src/database-admin-api';
import { listExternalResources, observeExternalResource, triggerDiscovery } from '../apps/web/src/external-resources-api';
import { managedExtrasRoute } from '../apps/web/src/managed-extras-api';
import { confirmStructuralChange, listStructuralChanges } from '../apps/web/src/managed-resources-api';
import { confirmOperationHandler, createOperationHandler, getOperationHandler, listDatabaseBackupsHandler, listOperationsHandler, triggerDatabaseBackupHandler } from '../apps/web/src/operations-api';
import type { ActorContext } from '../packages/core/src/actor';
import type { ExternalResourceDiscoveryPort } from '../packages/core/src/external-resources';
import { FakeAccountAccessAdapter } from '../packages/core/src/gcp-permissions';
import { applications, databaseAdministration, DEFAULT_ORGANIZATION_ID as org } from '../packages/db/src/index';
import { cloudAuditsAndTeardown } from '../packages/db/src/audit-teardown';
import { managedExtras } from '../packages/db/src/managed-extras';
import { managedResources } from '../packages/db/src/managed-resources';
import { createHarness } from './harness';

const id = randomUUID();
const otherId = randomUUID();
const contexts = { params: Promise.resolve({ id }) };
const secret = 'test-secret+/=quote';

afterEach(() => {
  vi.unstubAllEnvs();
  setGoogleSessionDependencies(null);
});

function request(path: string, method: string, body?: string, contentType = 'application/json') {
  return new Request('http://localhost' + path, {
    method, body,
    headers: body === undefined ? {} : { 'content-type': contentType },
  });
}

type Route = [method: string, path: string, access: 'read' | 'mutate' | 'admin',
  run: (req: Request, factory: () => Promise<never>) => Promise<Response>, body?: object];
const database = '/api/databases/' + id;
const environment = '/api/environments/' + id;
const operation = '/api/operations/' + id;
const confirmation = { confirmationText: 'prod' };
const routes: Route[] = [
  ['GET', database + '/details', 'read', (req, get) => databaseAdminHandler(id, 'details', req, get)],
  ['GET', database + '/replicas', 'read', (req, get) => databaseAdminHandler(id, 'replicas', req, get)],
  ['GET', database + '/logical-databases', 'read', (req, get) => databaseAdminHandler(id, 'logical-databases', req, get)],
  ['POST', database + '/logical-databases', 'mutate', (req, get) => databaseAdminHandler(id, 'logical-databases', req, get), { name: 'db' }],
  ['DELETE', database + '/logical-databases', 'mutate', (req, get) => databaseAdminHandler(id, 'logical-databases', req, get), { name: 'db' }],
  ['GET', database + '/users', 'read', (req, get) => databaseAdminHandler(id, 'users', req, get)],
  ['POST', database + '/users', 'mutate', (req, get) => databaseAdminHandler(id, 'users', req, get), { name: 'usr', password: secret }],
  ['PATCH', database + '/users', 'mutate', (req, get) => databaseAdminHandler(id, 'users', req, get), { name: 'usr', password: secret }],
  ['DELETE', database + '/users', 'mutate', (req, get) => databaseAdminHandler(id, 'users', req, get), { name: 'usr' }],
  ['GET', database + '/backups', 'read', (req, get) => listDatabaseBackupsHandler(id, req, get)],
  ['POST', database + '/backups', 'mutate', (req, get) => triggerDatabaseBackupHandler(id, req, get), {}],
  ['GET', database + '/mutations', 'read', (req, get) => listDatabaseMutationsHandler(id, req, get)],
  ['GET', database + '/mutations/' + otherId, 'read', (req, get) => getDatabaseMutationHandler(id, otherId, req, get)],
  ['POST', database + '/mutations/' + otherId + '/reconcile', 'admin', (req, get) => reconcileDatabaseMutationHandler(id, otherId, req, get)],
  ['GET', environment + '/databases', 'read', (req, get) => managedExtrasRoute('database', get).GET(req, contexts)],
  ['POST', environment + '/databases', 'mutate', (req, get) => managedExtrasRoute('database', get).POST(req, contexts), {}],
  ['DELETE', environment + '/databases', 'mutate', (req, get) => managedExtrasRoute('database', get).DELETE(req, contexts)],
  ['GET', environment + '/changes', 'read', (req, get) => listStructuralChanges(id, get, req)],
  ['POST', '/api/changes/' + id + '/confirm', 'mutate', (req, get) => confirmStructuralChange(id, req, get), confirmation],
  ['GET', environment + '/teardown', 'read', (req, get) => listEnvironmentTeardowns(id, get, req)],
  ['POST', environment + '/teardown', 'mutate', (req, get) => requestEnvironmentTeardown(id, get, req)],
  ['POST', '/api/teardowns/' + id + '/confirm', 'mutate', (req, get) => confirmEnvironmentTeardown(id, req, get), confirmation],
  ['GET', '/api/operations', 'read', (req, get) => listOperationsHandler(req, get)],
  ['POST', '/api/operations', 'mutate', (req, get) => createOperationHandler(req, get), { operationType: 'db_stop', resourceId: id, ownership: 'managed' }],
  ['GET', operation, 'read', (req, get) => getOperationHandler(id, get, req)],
  ['POST', operation + '/confirm', 'mutate', (req, get) => confirmOperationHandler(id, req, get), confirmation],
  ['GET', '/api/external-resources', 'read', (req, get) => listExternalResources(req, get)],
  ['POST', '/api/cloud-targets/' + id + '/discover', 'mutate', (req, get) => triggerDiscovery(id, req, get)],
  ['GET', '/api/external-resources/' + id + '/observe', 'read', (req, get) => observeExternalResource(id, get, {
    observeExternalResource: vi.fn(),
  } as unknown as ExternalResourceDiscoveryPort, req)],
];

test.each(routes)('%s %s refuses a signed-out caller and emits no-store', async (method, path, _access, run, body) => {
  for (const signedIn of [false, true]) {
    if (!signedIn) setGoogleSessionDependencies({ store: createMemoryGoogleSessionStore(null), accounts: new FakeAccountAccessAdapter() });
    const get = vi.fn(async (): Promise<never> => { throw new Error(secret); });
    const response = await run(request(path, method, body && JSON.stringify(body)), get);
    setGoogleSessionDependencies(null);
    // Soldeck has no roles: the signed-in account reaches the service (which throws here); signed out is refused.
    const expected = signedIn ? 500 : 401;
    expect(response.status, signedIn ? 'signed in' : 'signed out').toBe(expected);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(get).toHaveBeenCalledTimes(expected === 500 ? 1 : 0);
    const result = await response.text();
    for (const representation of [secret, Buffer.from(secret).toString('base64'), encodeURIComponent(secret)]) {
      expect(result).not.toContain(representation);
    }
  }
});

let harness: Awaited<ReturnType<typeof createHarness>>;
beforeAll(async () => { harness = await createHarness(); }, 30_000);
afterAll(async () => { await harness?.close(); }, 20_000);

test('lists mutation history only for an in-scope, provisioned Database on a connected Cloud Target', async () => {
  const target = await harness.targets.register({ projectId: 'database-security-matrix', displayName: 'Security matrix', defaultRegion: 'us-central1' });
  const apps = applications(harness.pool, org);
  const app = await apps.createApplication({ name: 'security-matrix' });
  const env = await apps.createEnvironment(app.id, { name: 'prod', cloudTargetId: target.id, protectionTier: 'protected' });
  await harness.pool.query(`INSERT INTO managed_resources (organization_id,environment_id,id,resource_type,name,spec,applied_spec,status)
    VALUES ($1,$2,$3,'database','main-db','{}','{}','healthy'), ($1,$2,$4,'database','pending-db','{}',NULL,'pending')`,
  [org, env.id, id, otherId]);
  const port = new FakeDatabaseAdminAdapter();
  const details = vi.spyOn(port, 'details');
  const get = async (actor: ActorContext) => databaseAdministration(harness.pool, actor, port);
  const admin = await get({ actor: 'admin', organizationId: org });
  const created = await admin.createDatabase(id, { name: 'historical' });
  for (const [databaseId, status] of [[id, 200], [otherId, 404], [randomUUID(), 404]] as const) {
    const response = await listDatabaseMutationsHandler(databaseId, request(database + '/mutations', 'GET'), get);
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toBe('no-store');
    if (status === 200) expect(await response.json()).toMatchObject({ mutations: [{ id: created.mutation.id }] });
  }
  // M7: Protected built-in user creation requires the exact confirmation; passwordless IAM users need none.
  const missingConfirmBuiltIn = await databaseAdminHandler(id, 'users', request(database + '/users', 'POST',
    JSON.stringify({ name: 'app_user', password: secret })), get);
  expect(missingConfirmBuiltIn.status).toBe(409);
  const createdUser = await databaseAdminHandler(id, 'users', request(database + '/users', 'POST',
    JSON.stringify({ name: 'app_user', password: secret, confirmation: 'prod' })), get);
  expect(createdUser.status).toBe(201);
  expect(createdUser.headers.get('cache-control')).toBe('no-store');
  const createdIamUser = await databaseAdminHandler(id, 'users', request(database + '/users', 'POST',
    JSON.stringify({ name: 'reader@example.com', type: 'CLOUD_IAM_USER' })), get);
  expect(createdIamUser.status).toBe(201);
  expect(createdIamUser.headers.get('cache-control')).toBe('no-store');
  const mutations = await harness.pool.query('SELECT to_jsonb(m) AS record FROM database_admin_mutations m WHERE m.database_id=$1', [id]);
  const audit = await harness.pool.query('SELECT to_jsonb(a) AS record FROM audit_log a WHERE a.environment_id=$1', [env.id]);
  const secretSurfaces = [await createdUser.text(), JSON.stringify(mutations.rows), JSON.stringify(audit.rows)];
  for (const surface of secretSurfaces) {
    for (const representation of [secret, Buffer.from(secret).toString('base64'), encodeURIComponent(secret)]) {
      expect(surface).not.toContain(representation);
    }
  }
  vi.stubEnv('SOLDECK_USE_FAKE_CLOUD', 'true');
  const getRuntime = vi.spyOn(runtime, 'getRuntime').mockResolvedValue({
    pool: harness.pool, boss: harness.boss, schemaVersion: 14,
  });
  try {
    for (const [signedIn, status] of [[false, 401], [true, 200]] as const) {
      getRuntime.mockClear();
      if (!signedIn) setGoogleSessionDependencies({ store: createMemoryGoogleSessionStore(null), accounts: new FakeAccountAccessAdapter() });
      const response = await observeManaged(
        request('/api/environments/' + env.id + '/observe?resourceId=' + id, 'GET'),
        { params: Promise.resolve({ id: env.id }) },
      );
      setGoogleSessionDependencies(null);
      expect(response.status).toBe(status);
      expect(getRuntime).toHaveBeenCalledTimes(status === 401 ? 0 : 1);
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
  } finally {
    getRuntime.mockRestore();
  }

  details.mockClear();
  await harness.pool.query('UPDATE cloud_targets SET disconnected_at=clock_timestamp() WHERE id=$1', [target.id]);
  const disconnected = await listDatabaseMutationsHandler(id, request(database + '/mutations', 'GET'), get);
  expect(disconnected.status).toBe(409);
  expect(disconnected.headers.get('cache-control')).toBe('no-store');
  expect(details).not.toHaveBeenCalled();
});

test('lets the signed-in account confirm protected structural changes and teardown', async () => {
  const target = await harness.targets.register({ projectId: 'protected-confirm-matrix', displayName: 'Protected confirmations', defaultRegion: 'us-central1' });
  const apps = applications(harness.pool, org);
  const app = await apps.createApplication({ name: 'confirm-matrix' });
  const changesEnv = await apps.createEnvironment(app.id, { name: 'prod', cloudTargetId: target.id, protectionTier: 'protected' });
  const teardownEnv = await apps.createEnvironment(app.id, { name: 'retired', cloudTargetId: target.id, protectionTier: 'protected' });
  const getResources = async (actor: ActorContext) => managedResources(harness.pool, harness.boss, actor);
  const getTeardowns = async (actor: ActorContext) => cloudAuditsAndTeardown(harness.pool, harness.boss, actor);
  const operator: ActorContext = { actor: 'operator', organizationId: org };
  const { change } = await managedExtras(harness.pool, harness.boss, org).upsertDatabase(changesEnv.id, {
    name: 'main-db', postgresVersion: 'POSTGRES_16', tierPreset: 'micro', storageGb: 20,
  });
  await harness.pool.query(`UPDATE structural_changes SET status='awaiting_confirmation', confirmation_token=gen_random_uuid() WHERE id=$1`, [change.id]);
  const teardown = await (await getTeardowns(operator)).requestTeardown(teardownEnv.id, undefined, new Set(['permanent_delete']));
  const planDigest = 'saved-destroy-plan-digest';
  await harness.pool.query(`UPDATE environment_teardowns SET status='awaiting_confirmation',
    plan_ref=gen_random_uuid(), plan_digest=$2, confirmation_token=gen_random_uuid() WHERE id=$1`, [teardown.id, planDigest]);
  const changeResponse = await confirmStructuralChange(change.id,
    request('/api/changes/' + change.id + '/confirm', 'POST', JSON.stringify(confirmation)), getResources);
  const teardownResponse = await confirmEnvironmentTeardown(teardown.id,
    request('/api/teardowns/' + teardown.id + '/confirm', 'POST', JSON.stringify({ confirmationText: 'retired', planDigest })), getTeardowns);
  for (const response of [changeResponse, teardownResponse]) {
    expect(response.status, await response.text()).toBe(202);
    expect(response.headers.get('cache-control')).toBe('no-store');
  }
  await harness.pool.query("UPDATE environment_teardowns SET status='recovery_required' WHERE id=$1", [teardown.id]);
  const response = await reconcileEnvironmentTeardown(teardown.id,
    request('/api/teardowns/' + teardown.id + '/reconcile', 'POST',
      JSON.stringify({ action: 'replan', confirmationText: 'retired' })), getTeardowns);
  expect(response.status, await response.text()).toBe(202);
  expect(response.headers.get('cache-control')).toBe('no-store');
});

test.each([
  [{ origin: 'http://localhost' }, 500],
  [{ 'sec-fetch-site': 'same-origin' }, 500],
  // A command-line client sends neither header.
  [{}, 500],
  [{ origin: 'https://cross-origin.test', referer: 'http://localhost/console' }, 403],
  [{ 'sec-fetch-site': 'cross-site' }, 403],
  [{ 'sec-fetch-site': 'same-site' }, 403],
])('refuses a mutation another site sent %j', async (headers, status) => {
  const get = vi.fn(async (): Promise<never> => { throw new Error(secret); });
  const req = new Request('http://localhost/api/operations', {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' } as HeadersInit,
    body: JSON.stringify({ operationType: 'db_stop', resourceId: id, ownership: 'managed' }),
  });
  const response = await createOperationHandler(req, get);
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(get).toHaveBeenCalledTimes(status === 500 ? 1 : 0);
});

test.each([
  ['text/plain', '{}', 415],
  ['application/json', '{', 400],
  ['application/json', '{"confirmationText":"prod","extra":true}', 400],
  ['application/json', '{"confirmationText":"prod","__proto__":{"admin":true}}', 400],
  ['application/json', '{"confirmationText":"prod","constructor":{}}', 400],
  ['application/json', '{"confirmationText":"prod","prototype":{}}', 400],
])('rejects malformed confirmation %s %s before service resolution', async (contentType, body, status) => {
  const get = vi.fn(async (): Promise<never> => { throw new Error(secret); });
  const response = await confirmOperationHandler(id, request(operation + '/confirm', 'POST', body, contentType), get);
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(get).not.toHaveBeenCalled();
});

test('real read routes emit Cache-Control: no-store on 200 responses against persisted records', async () => {
  const target = await harness.targets.register({
    projectId: 'idor-success-matrix',
    displayName: 'IDOR and no-store success matrix',
    defaultRegion: 'us-central1',
  });
  const apps = applications(harness.pool, org);
  const app = await apps.createApplication({ name: 'idor-matrix-app' });
  const env = await apps.createEnvironment(app.id, {
    name: 'idor-prod',
    cloudTargetId: target.id,
    protectionTier: 'standard',
  });
  const dbId = randomUUID();
  await harness.pool.query(
    `INSERT INTO managed_resources (organization_id,environment_id,id,resource_type,name,spec,applied_spec,status)
     VALUES ($1,$2,$3,'database','idor-db','{"name":"idor-db","postgresVersion":"POSTGRES_16","tierPreset":"small","storageGb":20,"privateNetworking":true}','{"name":"idor-db","postgresVersion":"POSTGRES_16","tierPreset":"small","storageGb":20,"privateNetworking":true}','healthy')`,
    [org, env.id, dbId],
  );
  const port = new FakeDatabaseAdminAdapter();
  const getAdmin = async (actor: ActorContext) => databaseAdministration(harness.pool, actor, port);
  const getResources = async (actor: ActorContext) => managedResources(harness.pool, harness.boss, actor);
  const getTeardowns = async (actor: ActorContext) => cloudAuditsAndTeardown(harness.pool, harness.boss, actor);
  const getExtras = async (actor: ActorContext) => managedExtras(harness.pool, harness.boss, actor.organizationId);

  // Database admin GET endpoints -> 200 + no-store
  for (const section of ['details', 'replicas', 'logical-databases', 'users'] as const) {
    const okRes = await databaseAdminHandler(dbId, section, request(`/api/databases/${dbId}/${section}`, 'GET'), getAdmin);
    expect(okRes.status, `own ${section}`).toBe(200);
    expect(okRes.headers.get('cache-control'), `own ${section}`).toBe('no-store');
  }

  // Environment databases, structural changes, and teardowns -> 200 + no-store
  const envCtx = { params: Promise.resolve({ id: env.id }) };
  const ownDbs = await managedExtrasRoute('database', getExtras).GET(request(`/api/environments/${env.id}/databases`, 'GET'), envCtx);
  expect(ownDbs.status).toBe(200);
  expect(ownDbs.headers.get('cache-control')).toBe('no-store');

  const ownChanges = await listStructuralChanges(env.id, getResources, request(`/api/environments/${env.id}/changes`, 'GET'));
  expect(ownChanges.status).toBe(200);
  expect(ownChanges.headers.get('cache-control')).toBe('no-store');

  const ownTeardowns = await listEnvironmentTeardowns(env.id, getTeardowns, request(`/api/environments/${env.id}/teardown`, 'GET'));
  expect(ownTeardowns.status).toBe(200);
  expect(ownTeardowns.headers.get('cache-control')).toBe('no-store');
});
