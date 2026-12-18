import { afterAll, beforeAll, expect, inject, test } from 'vitest';
import { cloudTargets, createDatabase, DEFAULT_ORGANIZATION_ID, migrate } from '../packages/db/src/index';
import {
  deleteProjectAccess, findAccessProject, isProjectAccessFresh, listProjectAccess, PROJECT_ACCESS_ERROR_TTL_MS,
  PROJECT_ACCESS_TTL_MS, readCachedProjectAccess, resolveProjectAccess, upsertProjectAccess,
} from '../packages/db/src/account-access';
import { clearSoldeckSession, readSoldeckSession, saveSoldeckSession } from '../packages/db/src/soldeck-session';
import {
  ALL_CHECKED_PERMISSIONS, summarizeProjectAccess,
} from '../packages/core/src/gcp-permissions';
import { FakeAccountAccessAdapter } from '../packages/core/src/fakes/gcp-permissions';
import { projectAccessRoute } from '../apps/web/src/project-access-api';
import { createTestDatabase, type TestDatabase } from './test-database';

let database: TestDatabase;
let pool: ReturnType<typeof createDatabase>;
const boss = { createQueue: async () => undefined, send: async () => 'job' } as never;

beforeAll(async () => {
  const created = await createTestDatabase({ template: inject('soldeckTemplateDatabase') });
  database = created;
  pool = createDatabase(database.url);
  pool.options.max = 2;
  if (!created.migrated) await migrate(pool);
});

afterAll(async () => {
  try {
    await pool?.end();
  } finally {
    await database?.drop();
  }
});

test('migration 049 adds the session and access tables and nothing else needs them', async () => {
  const { rows } = await pool.query<{ version: number }>('SELECT max(version)::int AS version FROM soldeck_migrations');
  expect(rows[0]!.version).toBeGreaterThanOrEqual(49);
  const tables = await pool.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables WHERE table_name IN ('soldeck_session', 'account_project_access') ORDER BY 1`,
  );
  expect(tables.rows.map(row => row.table_name)).toEqual(['account_project_access', 'soldeck_session']);
  // No token, refresh token or password column exists.
  const columns = await pool.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns WHERE table_name = 'soldeck_session' ORDER BY ordinal_position`,
  );
  expect(columns.rows.map(row => row.column_name)).toEqual(['singleton', 'account', 'signed_in_at']);
});

test('the Soldeck session is a single row: save replaces, clear forgets', async () => {
  expect(await readSoldeckSession(pool)).toBeNull();
  const first = await saveSoldeckSession(pool, 'ada@example.com');
  expect(first).toMatchObject({ account: 'ada@example.com', signedInAt: expect.any(String) });
  await saveSoldeckSession(pool, 'grace@example.com');
  expect(await readSoldeckSession(pool)).toMatchObject({ account: 'grace@example.com' });
  expect((await pool.query('SELECT count(*)::int AS n FROM soldeck_session')).rows[0].n).toBe(1);
  expect(await clearSoldeckSession(pool)).toBe('grace@example.com');
  expect(await readSoldeckSession(pool)).toBeNull();
  expect(await clearSoldeckSession(pool)).toBeNull();
});

test('project access is cached per account and project, listed and forgotten per account', async () => {
  const access = summarizeProjectAccess('shop-prod', ['run.services.list', 'run.services.update'], 'Ada@Example.com');
  const stored = await upsertProjectAccess(pool, access);
  expect(stored).toMatchObject({ projectId: 'shop-prod', account: 'ada@example.com', granted: ['run.services.list', 'run.services.update'] });
  expect(await readCachedProjectAccess(pool, 'ADA@example.com', 'shop-prod')).toEqual(stored);
  await upsertProjectAccess(pool, { ...summarizeProjectAccess('shop-dev', [], 'ada@example.com'), error: 'Google Cloud could not be reached.' });
  await upsertProjectAccess(pool, summarizeProjectAccess('shop-prod', [], 'grace@example.com'));
  expect((await listProjectAccess(pool, 'ada@example.com')).map(entry => [entry.projectId, entry.error ?? null]))
    .toEqual([['shop-dev', 'Google Cloud could not be reached.'], ['shop-prod', null]]);
  expect(await deleteProjectAccess(pool, 'ada@example.com')).toBe(2);
  expect(await listProjectAccess(pool, 'ada@example.com')).toEqual([]);
  expect(await listProjectAccess(pool, 'grace@example.com')).toHaveLength(1);
});

test('freshness: 15 minutes for an answer, one minute for a failed check', () => {
  const now = Date.parse('2026-12-06T12:00:00Z');
  const at = (ms: number) => new Date(now - ms).toISOString();
  expect(isProjectAccessFresh({ checkedAt: at(PROJECT_ACCESS_TTL_MS - 1) }, now)).toBe(true);
  expect(isProjectAccessFresh({ checkedAt: at(PROJECT_ACCESS_TTL_MS) }, now)).toBe(false);
  expect(isProjectAccessFresh({ checkedAt: at(PROJECT_ACCESS_ERROR_TTL_MS - 1), error: 'x' }, now)).toBe(true);
  expect(isProjectAccessFresh({ checkedAt: at(PROJECT_ACCESS_ERROR_TTL_MS), error: 'x' }, now)).toBe(false);
});

test('resolveProjectAccess asks Google once, reuses the answer while fresh, and refreshes on demand', async () => {
  const port = new FakeAccountAccessAdapter();
  port.grantedByProject.set('cache-proj', ['run.services.list']);
  const first = await resolveProjectAccess(pool, port, 'you@example.com', 'cache-proj');
  expect(first).toMatchObject({ projectId: 'cache-proj', granted: ['run.services.list'], level: 'read_only' });
  await resolveProjectAccess(pool, port, 'you@example.com', 'cache-proj');
  expect(port.checks).toEqual(['cache-proj']);

  // Fifteen minutes later the cached answer is stale: Google is asked again.
  port.grantedByProject.set('cache-proj', ALL_CHECKED_PERMISSIONS);
  const later = await resolveProjectAccess(pool, port, 'you@example.com', 'cache-proj', { now: Date.now() + PROJECT_ACCESS_TTL_MS + 1 });
  expect(later.level).toBe('full');
  expect(port.checks).toHaveLength(2);

  await resolveProjectAccess(pool, port, 'you@example.com', 'cache-proj', { refresh: true });
  expect(port.checks).toHaveLength(3);

  // Concurrent checks of the same project share one request to Google.
  await Promise.all([1, 2, 3].map(() => resolveProjectAccess(pool, port, 'you@example.com', 'cache-proj', { refresh: true })));
  expect(port.checks).toHaveLength(4);
});

test('resolveProjectAccess never throws for "denied" or a failure: it records the error and gates nothing', async () => {
  const port = new FakeAccountAccessAdapter();
  port.errorsByProject.set('denied-proj', "Google says you can't read this project.");
  const denied = await resolveProjectAccess(pool, port, 'you@example.com', 'denied-proj');
  expect(denied).toMatchObject({ granted: [], error: "Google says you can't read this project." });

  const broken = { ...port, checkProject: async () => { throw new Error('Network down'); } } as unknown as FakeAccountAccessAdapter;
  const failed = await resolveProjectAccess(pool, broken, 'you@example.com', 'broken-proj');
  expect(failed).toMatchObject({ projectId: 'broken-proj', granted: [], error: 'Network down' });
});

test('findAccessProject resolves a Cloud Target id or a project id within the Organization only', async () => {
  const targets = cloudTargets(pool, boss, DEFAULT_ORGANIZATION_ID);
  const target = await targets.register({ projectId: 'access-proj-1', displayName: 'Access Shop', defaultRegion: 'us-central1' });
  expect(await findAccessProject(pool, DEFAULT_ORGANIZATION_ID, target.id))
    .toEqual({ cloudTargetId: target.id, projectId: 'access-proj-1', name: 'Access Shop' });
  expect(await findAccessProject(pool, DEFAULT_ORGANIZATION_ID, 'access-proj-1'))
    .toEqual({ cloudTargetId: target.id, projectId: 'access-proj-1', name: 'Access Shop' });
  expect(await findAccessProject(pool, DEFAULT_ORGANIZATION_ID, 'not-connected-proj'))
    .toEqual({ cloudTargetId: null, projectId: 'not-connected-proj', name: 'not-connected-proj' });
  expect(await findAccessProject(pool, '22222222-2222-4222-8222-222222222222', target.id)).toBeNull();
  expect(await findAccessProject(pool, DEFAULT_ORGANIZATION_ID, 'Not A Project!')).toBeNull();
});

test('GET /api/cloud-targets/{id}/access answers the project and the access, and ?refresh=1 asks Google again', async () => {
  const targets = cloudTargets(pool, boss, DEFAULT_ORGANIZATION_ID);
  const target = await targets.register({ projectId: 'access-route-proj', displayName: 'Route Shop', defaultRegion: 'us-central1' });
  const port = new FakeAccountAccessAdapter();
  port.grantedByProject.set('access-route-proj', ['run.services.list']);
  const route = projectAccessRoute(async () => ({ pool, accounts: port }));
  const context = (id: string) => ({ params: Promise.resolve({ id }) });

  const response = await route.GET(new Request(`http://127.0.0.1/api/cloud-targets/${target.id}/access`), context(target.id));
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toMatchObject({
    project: { cloudTargetId: target.id, projectId: 'access-route-proj', name: 'Route Shop' },
    access: { projectId: 'access-route-proj', account: 'you@example.com', granted: ['run.services.list'] },
  });
  await route.GET(new Request(`http://127.0.0.1/api/cloud-targets/${target.id}/access`), context(target.id));
  expect(port.checks).toHaveLength(1);
  await route.GET(new Request(`http://127.0.0.1/api/cloud-targets/${target.id}/access?refresh=1`), context(target.id));
  expect(port.checks).toHaveLength(2);

  const missing = await route.GET(new Request('http://127.0.0.1/api/cloud-targets/x/access'),
    context('33333333-3333-4333-8333-333333333333'));
  expect(missing.status).toBe(404);
});
