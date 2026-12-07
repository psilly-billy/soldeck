/**
 * Walks the whole API route table (every `route.ts` under apps/web/src/app/api) as a Google
 * account that cannot reach one of the stored projects, and fails when any route answers with
 * something from that project (round 21).
 *
 * The routes run against the real web runtime on a throw-away database with the in-memory cloud
 * adapters (SOLDECK_USE_FAKE_CLOUD): nothing leaves the process and no server listens on any port.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { Pool } from 'pg';
import type { GoogleProjectLifecycle } from '../packages/core/src/project-deletion';
import { createTestDatabase, type TestDatabase } from './test-database';

type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response> | Response;
type RouteModule = Partial<Record<'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', Handler>>;

const routeFiles = import.meta.glob<RouteModule>('../apps/web/src/app/api/**/route.ts');
const BASE = 'http://127.0.0.1:3999';
const ORG = '00000000-0000-0000-0000-000000000001';
const VISIBLE_PROJECT = 'example-visible-0001';
const HIDDEN_PROJECT = 'example-hidden-0001';

/** Routes that never touch a project: signing in and out, health, GitHub's own callbacks. */
const NOT_PROJECT_ROUTES = /^(auth\/|health$|webhooks\/|github\/app\/)/;
/** Never called by the walk: it would sign the test account out. */
const SKIPPED = new Set(['DELETE auth/session', 'POST auth/session']);

let database: TestDatabase;
let pool: Pool;
let stop: () => Promise<void>;
let organizationId = ORG;

interface Seeded {
  targetId: string; environmentId: string; applicationId: string; managedResourceId: string; externalResourceId: string;
  operationId: string; deploymentId: string; auditId: string;
}
let hidden: Seeded;
let visible: Seeded;
/** Google's answer per project for the account under test. */
const googleStates = new Map<string, GoogleProjectLifecycle['state']>();

async function seed(projectId: string, label: string): Promise<Seeded> {
  const { cloudTargets, applications } = await import('../packages/db/src/index');
  const { getRuntime } = await import('../apps/web/src/runtime');
  const { boss } = await getRuntime();
  const target = await cloudTargets(pool, boss, organizationId).register({ projectId, displayName: `${label} Project`, defaultRegion: 'europe-west1' });
  const environment = await applications(pool, organizationId).createProjectEnvironment(target.id, { name: `${label.toLowerCase()}-env`, protectionTier: 'standard' });
  const one = async (sql: string, values: unknown[]) => String((await pool.query<{ id: string }>(sql, values)).rows[0]!.id);
  const managedResourceId = await one(
    `INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, status)
     VALUES ($1, $2, 'service', $3, '{}'::jsonb, 'healthy') RETURNING id`,
    [organizationId, environment.id, `${label.toLowerCase()}-svc`]);
  const externalResourceId = await one(
    `INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region)
     VALUES ($1, $2, 'service', $3, 'europe-west1') RETURNING id`,
    [organizationId, target.id, `${label.toLowerCase()}-ext`]);
  const operationId = await one(
    `INSERT INTO operations (organization_id, operation_type, ownership, resource_id, resource_name, cloud_target_id, environment_id, status)
     VALUES ($1, 'db_backup', 'managed', $2, $3, $4, $5, 'succeeded') RETURNING id`,
    [organizationId, managedResourceId, `${label.toLowerCase()}-svc`, target.id, environment.id]);
  const deploymentId = await one(
    `INSERT INTO deployments (organization_id, environment_id, managed_resource_id, source_config, commit_sha, actor, status)
     VALUES ($1, $2, $3, '{}'::jsonb, 'abc1234', 'someone@example.com', 'succeeded') RETURNING id`,
    [organizationId, environment.id, managedResourceId]);
  const auditId = await one(
    `INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id, actor, action, outcome, details)
     VALUES ($1, $2, $3, $4, 'someone@example.com', 'environment_created', 'succeeded', $5::jsonb) RETURNING id`,
    [organizationId, environment.applicationId, environment.id, target.id, JSON.stringify({ projectId, name: `${label.toLowerCase()}-env` })]);
  return {
    targetId: target.id, environmentId: environment.id, applicationId: environment.applicationId,
    managedResourceId, externalResourceId, operationId, deploymentId, auditId,
  };
}

beforeAll(async () => {
  database = await createTestDatabase();
  vi.stubEnv('DATABASE_URL', database.url);
  vi.stubEnv('SOLDECK_USE_FAKE_CLOUD', 'true');
  const { getRuntime } = await import('../apps/web/src/runtime');
  const runtime = await getRuntime();
  pool = runtime.pool;
  stop = async () => {
    await runtime.boss.stop({ close: true }).catch(() => {});
    await pool.end().catch(() => {});
  };
  organizationId = (await import('../packages/db/src/index')).DEFAULT_ORGANIZATION_ID;
  visible = await seed(VISIBLE_PROJECT, 'Visible');
  hidden = await seed(HIDDEN_PROJECT, 'Hidden');
  googleStates.set(VISIBLE_PROJECT, 'ACTIVE');
  googleStates.set(HIDDEN_PROJECT, 'NOT_VISIBLE');
  const { setProjectScopeDependencies } = await import('../apps/web/src/project-scope');
  setProjectScopeDependencies(async () => ({
    pool,
    probe: { readProject: async projectId => ({ state: googleStates.get(projectId) ?? 'NOT_VISIBLE', deleteTime: null }) },
  }));
}, 60_000);

afterAll(async () => {
  const { setProjectScopeDependencies } = await import('../apps/web/src/project-scope');
  setProjectScopeDependencies(null);
  await stop?.();
  await database?.drop();
  vi.unstubAllEnvs();
}, 60_000);

/** Everything that must never appear in an answer to the account that cannot reach the hidden project. */
function hiddenMarkers(): string[] {
  return [HIDDEN_PROJECT, 'Hidden Project', 'hidden-env', 'hidden-svc', 'hidden-ext',
    hidden.targetId, hidden.environmentId, hidden.applicationId, hidden.managedResourceId, hidden.externalResourceId,
    hidden.operationId, hidden.deploymentId];
}

function leaks(text: string): string[] {
  return hiddenMarkers().filter(marker => text.includes(marker));
}

interface Route { name: string; segments: string[]; module: RouteModule }

async function routes(): Promise<Route[]> {
  const found: Route[] = [];
  for (const [file, load] of Object.entries(routeFiles)) {
    const name = file.replace(/^.*\/app\/api\//, '').replace(/\/route\.ts$/, '');
    found.push({ name, segments: name.split('/'), module: await load() });
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

const OTHER_PARAMS: Record<string, string> = {
  discoveryId: randomUUID(), backupId: 'backup-1', mutationId: randomUUID(), email: 'sa@example.iam.gserviceaccount.com',
  executionName: 'execution-1', domain: 'example.com', stream: 'logs',
};

function call(route: Route, method: keyof RouteModule, params: Record<string, string>, options: { query?: string; body?: unknown } = {}) {
  const path = route.segments.map(segment => {
    const name = /^\[(.+)\]$/.exec(segment)?.[1];
    return name ? encodeURIComponent(params[name] ?? OTHER_PARAMS[name] ?? 'x') : segment;
  }).join('/');
  const all: Record<string, string> = {};
  for (const segment of route.segments) {
    const name = /^\[(.+)\]$/.exec(segment)?.[1];
    if (name) all[name] = params[name] ?? OTHER_PARAMS[name] ?? 'x';
  }
  const init: RequestInit = { method };
  if (method !== 'GET') {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(options.body ?? {});
  }
  const request = new Request(`${BASE}/api/${path}${options.query ?? ''}`, init);
  return Promise.resolve(route.module[method]!(request, { params: Promise.resolve(all) }));
}

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

describe('an account that cannot reach a stored project', () => {
  test('every route that takes an id answers 404 "Not found." for anything in that project', async () => {
    const ids: [string, string][] = [
      ['project', hidden.targetId], ['environment', hidden.environmentId], ['application', hidden.applicationId],
      ['managed resource', hidden.managedResourceId], ['external resource', hidden.externalResourceId],
      ['operation', hidden.operationId], ['deployment', hidden.deploymentId],
    ];
    const failures: string[] = [];
    let calls = 0;
    for (const route of await routes()) {
      if (!route.segments.includes('[id]')) continue;
      for (const method of METHODS) {
        if (!route.module[method]) continue;
        for (const [kind, id] of ids) {
          const origin = id === hidden.managedResourceId ? 'managed' : 'external';
          const response = await call(route, method, { id, origin });
          calls++;
          const text = await response.text();
          if (response.status !== 404 || text !== JSON.stringify({ error: 'Not found.' })) {
            failures.push(`${method} ${route.name} with the hidden ${kind}: ${response.status} ${text.slice(0, 160)}`);
          }
        }
      }
    }
    expect(failures).toEqual([]);
    expect(calls).toBeGreaterThan(500);
  }, 240_000);

  test('no route without an id shows anything of that project, and naming it in the query or the body is 404', async () => {
    const failures: string[] = [];
    const named = {
      cloudTargetId: hidden.targetId, environmentId: hidden.environmentId, applicationId: hidden.applicationId, projectId: HIDDEN_PROJECT,
    };
    for (const route of await routes()) {
      if (route.segments.some(segment => segment.startsWith('['))) continue;
      const projectRoute = !NOT_PROJECT_ROUTES.test(route.name);
      if (route.module.GET) {
        const plain = await call(route, 'GET', {});
        const text = await plain.text();
        if (leaks(text).length) failures.push(`GET ${route.name} shows ${leaks(text).join(', ')}`);
        if (projectRoute) {
          for (const [key, value] of Object.entries(named)) {
            const response = await call(route, 'GET', {}, { query: `?${key}=${value}` });
            const body = await response.text();
            if (response.status !== 404 || leaks(body).length) {
              failures.push(`GET ${route.name}?${key}= the hidden one: ${response.status} ${body.slice(0, 160)}`);
            }
          }
        }
      }
      for (const method of METHODS.filter(name => name !== 'GET')) {
        if (!route.module[method] || SKIPPED.has(`${method} ${route.name}`) || !projectRoute) continue;
        for (const [key, value] of Object.entries(named)) {
          const response = await call(route, method, {}, { body: { [key]: value } });
          const body = await response.text();
          if (response.status !== 404 || leaks(body).length) {
            failures.push(`${method} ${route.name} with ${key} of the hidden one in the body: ${response.status} ${body.slice(0, 160)}`);
          }
        }
      }
    }
    expect(failures).toEqual([]);
  }, 240_000);

  test('one Activity entry of that project is not found by its number', async () => {
    const route = (await routes()).find(found => found.name === 'audit-log/[id]')!;
    const response = await call(route, 'GET', { id: hidden.auditId });
    expect(response.status).toBe(404);
    expect(leaks(await response.text())).toEqual([]);
    expect((await call(route, 'GET', { id: visible.auditId })).status).toBe(200);
  });

  test('the project it can reach is all there', async () => {
    const all = await routes();
    const list = await call(all.find(found => found.name === 'cloud-targets')!, 'GET', {});
    const text = await list.text();
    expect(list.status).toBe(200);
    expect(text).toContain(VISIBLE_PROJECT);
    expect((await call(all.find(found => found.name === 'environments/[id]')!, 'GET', { id: visible.environmentId })).status).toBe(200);
    expect((await call(all.find(found => found.name === 'operations/[id]')!, 'GET', { id: visible.operationId })).status).toBe(200);
  });

  test('nothing was deleted: an account that can reach the project sees it again, with its history', async () => {
    const { expireProjectReach } = await import('../packages/db/src/project-reach');
    googleStates.set(HIDDEN_PROJECT, 'ACTIVE');
    await expireProjectReach(pool, 'you@example.com');
    try {
      const all = await routes();
      const list = await (await call(all.find(found => found.name === 'cloud-targets')!, 'GET', {})).text();
      expect(list).toContain(HIDDEN_PROJECT);
      expect((await call(all.find(found => found.name === 'environments/[id]')!, 'GET', { id: hidden.environmentId })).status).toBe(200);
      expect((await call(all.find(found => found.name === 'audit-log/[id]')!, 'GET', { id: hidden.auditId })).status).toBe(200);
    } finally {
      googleStates.set(HIDDEN_PROJECT, 'NOT_VISIBLE');
      await expireProjectReach(pool, 'you@example.com');
    }
  });

  test('signing in as another account switches what is shown at once, and an account with no project sees an empty Soldeck', async () => {
    const { FakeAccountAccessAdapter } = await import('../packages/core/src/gcp-permissions');
    const { createMemoryGoogleSessionStore, setGoogleSessionDependencies } = await import('../apps/web/src/google-session');
    const all = await routes();
    const get = async (name: string) => {
      const response = await call(all.find(found => found.name === name)!, 'GET', {});
      return { status: response.status, text: await response.text() };
    };
    const signInAs = (account: string, reachable: string[]) => {
      const accounts = new FakeAccountAccessAdapter();
      accounts.account = account;
      setGoogleSessionDependencies({ accounts, store: createMemoryGoogleSessionStore(account) });
      for (const projectId of [VISIBLE_PROJECT, HIDDEN_PROJECT]) googleStates.set(projectId, reachable.includes(projectId) ? 'ACTIVE' : 'NOT_VISIBLE');
    };
    const lists = ['cloud-targets', 'applications', 'activity', 'audit-log', 'operations', 'external-resources', 'account/discovery'];
    try {
      // The other account reaches exactly the project the first one cannot.
      signInAs('other@example.com', [HIDDEN_PROJECT]);
      for (const name of lists) {
        const { status, text } = await get(name);
        expect(status, name).toBe(200);
        for (const marker of [VISIBLE_PROJECT, 'Visible Project', 'visible-env', 'visible-svc', 'visible-ext', visible.targetId, visible.environmentId]) {
          expect(text.includes(marker), `${name} shows ${marker} of the previous account`).toBe(false);
        }
      }
      expect((await get('cloud-targets')).text).toContain(HIDDEN_PROJECT);
      expect((await get('activity')).text).toContain('hidden-env');
      expect((await call(all.find(found => found.name === 'environments/[id]')!, 'GET', { id: visible.environmentId })).status).toBe(404);
      expect((await call(all.find(found => found.name === 'environments/[id]')!, 'GET', { id: hidden.environmentId })).status).toBe(200);

      // An account that reaches none of the stored projects: no list names anything.
      signInAs('nobody@example.com', []);
      for (const name of lists) {
        const { status, text } = await get(name);
        expect(status, name).toBe(200);
        expect(leaks(text), name).toEqual([]);
        expect(text.includes(VISIBLE_PROJECT) || text.includes(visible.targetId), name).toBe(false);
      }
      expect(JSON.parse((await get('cloud-targets')).text)).toEqual([]);
      expect(JSON.parse((await get('applications')).text)).toEqual([]);
    } finally {
      setGoogleSessionDependencies(null);
      googleStates.set(VISIBLE_PROJECT, 'ACTIVE');
      googleStates.set(HIDDEN_PROJECT, 'NOT_VISIBLE');
    }
  });

  test('every table whose rows belong to a project is one the id lookup knows', async () => {
    const { PROJECT_SCOPED_ID_TABLES } = await import('../packages/db/src/project-reach');
    const { rows } = await pool.query<{ table_name: string }>(`
      SELECT DISTINCT c.table_name FROM information_schema.columns c
      JOIN information_schema.columns i ON i.table_schema = c.table_schema AND i.table_name = c.table_name
        AND i.column_name IN ('id', 'discovery_id') AND i.data_type = 'uuid'
      WHERE c.table_schema = 'public' AND c.column_name IN ('cloud_target_id', 'environment_id', 'application_id', 'operation_id')`);
    const unknown = rows.map(row => row.table_name).filter(name => !(PROJECT_SCOPED_ID_TABLES as readonly string[]).includes(name));
    expect(unknown).toEqual([]);
  });
});
