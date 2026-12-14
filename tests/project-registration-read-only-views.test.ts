/**
 * Looking never writes: every page and every GET route, opened for a project the account reaches,
 * leaves what Soldeck stores as it was. Before, opening a project page created an application and
 * an environment and wrote two Activity entries; GET requests are not checked for another site's
 * page, so any page on the web could cause that write by navigation.
 *
 * Every page file and every route file with a GET is opened, each dynamic segment filled with the
 * id of a row of the visible project (by the segment's rule in project-scope.ts). Before and after
 * each, every table Soldeck keeps is read: its number of rows and the newest transaction that wrote
 * one (`xmin`), so an insert, an update and a delete all show. Only the tables that remember what
 * Google answered (`READ_CACHES`, with the reason) may change: those are copies of a read, not
 * something the user did. Queued background jobs are counted too, so a GET that only queued work shows.
 *
 * The project also holds work whose background job died (a change stuck in "planning" with no job,
 * and a rollback left "rolling out" by a stopped web process). Recording those as failed is the
 * worker's job: a read shows them as they are stored. The same goes for an ownership change (adopt or
 * release) stuck in "planning" with no job, and for an adoption preview whose time to confirm ran
 * out: a read shows the first as stored and the second as expired, and writes neither. The project's
 * sync is also left "queued" with its job gone: the worker's discovery sweep records it as failed. Routes that answer one row through a query
 * string (`?changeId=`, `?managedResourceId=`) are opened with it, so their main path runs.
 */
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { accessCookie } from './access-cookie';
import { startScopeWorld, type ScopeWorld } from './scope-fixtures';
import { createTestDatabase } from './test-database';

const nav = vi.hoisted(() => {
  class Navigation extends Error {
    constructor(readonly what: string) { super(what); }
  }
  const state = { path: '/', cookie: '' };
  return {
    Navigation,
    state,
    headers: () => ({
      headers: async () => new Headers({ host: '127.0.0.1:3999', cookie: state.cookie, 'x-soldeck-path': state.path }),
      cookies: async () => ({ get: () => undefined }),
    }),
    navigation: () => ({
      redirect: (url: string) => { throw new Navigation(`REDIRECT ${url}`); },
      notFound: () => { throw new Navigation('NOT FOUND'); },
      useRouter: () => ({ push() {}, refresh() {}, replace() {} }),
      usePathname: () => '/',
      useSearchParams: () => new URLSearchParams(),
    }),
  };
});
vi.mock('next/headers', nav.headers);
vi.mock('../apps/web/node_modules/next/headers.js', nav.headers);
vi.mock('next/navigation', nav.navigation);
vi.mock('../apps/web/node_modules/next/navigation.js', nav.navigation);

type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response> | Response;
type PageModule = { default: (props: unknown) => unknown; generateMetadata?: (props: unknown) => unknown };
const routeModules = import.meta.glob<{ GET?: Handler }>('../apps/web/src/app/api/**/route.ts');
const pageModules = import.meta.glob<PageModule>('../apps/web/src/app/**/page.tsx');
const BASE = 'http://127.0.0.1:3999';

/** Tables a read may write, and why: each keeps what Google answered, never something the user did. */
const READ_CACHES: Record<string, string> = {
  account_project_reach: 'which stored projects Google shows the signed-in account, remembered for 15 minutes (docs/adr/0006)',
  account_project_access: 'what Google lets the signed-in account do in a project (its IAM permissions), remembered for 15 minutes',
  billing_cost_snapshots: 'the last billing figures read from Google, and the lease that keeps two reads of them from running at once',
};

let world: ScopeWorld;
/** A change stuck in "planning" whose job is gone, and an orphaned rollback (see the header). */
const deadWork = { change: '', rollback: '', ownership: '', expiredPreview: '', environment: '' };

beforeAll(async () => {
  world = await startScopeWorld('readonly', await createTestDatabase());
  nav.state.cookie = accessCookie();
  const { rows: [{ environment_id: environmentId, organization_id: organizationId }] } = await world.pool.query<{
    environment_id: string; organization_id: string;
  }>('SELECT environment_id, organization_id FROM managed_resources WHERE id = $1', [world.visible.rows.managed_resources]);
  deadWork.change = (await world.pool.query<{ id: string }>(`INSERT INTO structural_changes
      (organization_id, environment_id, resource_id, action, status, created_at)
    VALUES ($1, $2, $3, 'plan_apply', 'planning', clock_timestamp() - interval '1 hour') RETURNING id`,
  [organizationId, environmentId, world.visible.rows.managed_resources])).rows[0]!.id;
  deadWork.rollback = (await world.pool.query<{ id: string }>(`INSERT INTO deployments
      (organization_id, environment_id, managed_resource_id, source_config, commit_sha, actor, status, revision_name)
    VALUES ($1, $2, $3, '{}'::jsonb, 'abc1234', 'someone@example.com', 'rolling_out', 'seen-svc-00001-abc') RETURNING id`,
  [organizationId, environmentId, world.visible.rows.managed_resources])).rows[0]!.id;
  deadWork.environment = environmentId;
  // A sync whose job is gone (pg-boss has no such job): only the worker records it as failed.
  await world.pool.query(`UPDATE discovery_runs SET
      inventory = jsonb_build_object('status', 'queued', 'jobId', gen_random_uuid()::text, 'coverage', '[]'::jsonb),
      architecture = jsonb_build_object('status', 'queued', 'jobId', gen_random_uuid()::text)
    WHERE discovery_id = $1`, [world.visible.rows.discovery_runs]);
  const { rows: [target] } = await world.pool.query<{ id: string; project: string }>(
    'SELECT ct.id, ct.project_id AS project FROM environments e JOIN cloud_targets ct ON ct.id = e.cloud_target_id WHERE e.id = $1',
    [environmentId]);
  deadWork.ownership = (await world.pool.query<{ id: string }>(`INSERT INTO resource_ownership_changes
      (organization_id, environment_id, cloud_target_id, actor, request_id, request_digest, action, status, project_id, region,
       native_name, managed_resource_id)
    VALUES ($1, $2, $3, 'someone@example.com', gen_random_uuid()::text, 'digest', 'adopt', 'planning', $4, 'europe-west1',
      'dead-adoption', gen_random_uuid()) RETURNING id`, [organizationId, environmentId, target!.id, target!.project])).rows[0]!.id;
  // One active ownership change per environment: the preview waits in a second environment of the project.
  const { applications } = await import('../packages/db/src/index');
  const second = await applications(world.pool, organizationId).createProjectEnvironment(target!.id, { name: 'second', protectionTier: 'standard' });
  deadWork.expiredPreview = (await world.pool.query<{ id: string }>(`INSERT INTO resource_ownership_changes
      (organization_id, environment_id, cloud_target_id, actor, request_id, request_digest, action, status, project_id, region,
       native_name, managed_resource_id, expires_at)
    VALUES ($1, $2, $3, 'someone@example.com', gen_random_uuid()::text, 'digest', 'adopt', 'awaiting_confirmation', $4, 'europe-west1',
      'expired-adoption', gen_random_uuid(), clock_timestamp() - interval '1 hour') RETURNING id`,
  [organizationId, second.id, target!.id, target!.project])).rows[0]!.id;
}, 120_000);

/** Query strings a route is opened with besides none: the ones that reach its single-row path. */
function queriesFor(template: string): string[] {
  if (template === '/api/environments/[id]/changes') return ['', `?changeId=${deadWork.change}`];
  if (template === '/api/environments/[id]/deployments') return ['', `?managedResourceId=${world.visible.rows.managed_resources}`];
  return [''];
}

afterAll(async () => {
  await world?.stop();
}, 60_000);

/** Per table: rows and the newest writing transaction. */
async function fingerprint(): Promise<Map<string, string>> {
  const { rows: tables } = await world.pool.query<{ name: string }>(
    `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`);
  const found = new Map<string, string>();
  for (const { name } of tables) {
    if (Object.hasOwn(READ_CACHES, name)) continue;
    const { rows: [row] } = await world.pool.query<{ n: string; x: string }>(
      `SELECT count(*)::text AS n, coalesce(max(xmin::text::bigint), 0)::text AS x FROM "${name}"`);
    found.set(name, `${row!.n}/${row!.x}`);
  }
  const { rows: [jobs] } = await world.pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM pgboss.job WHERE left(name, 10) <> '__pgboss__'`);
  found.set('pgboss.job (queued work)', jobs!.n);
  return found;
}

function changed(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...after].filter(([table, value]) => before.get(table) !== value).map(([table]) => table);
}

/** The value for one dynamic segment: the visible project's row of the table its rule names. */
async function valueFor(template: string, name: string): Promise<string> {
  const { addressRules } = await import('../apps/web/src/project-scope');
  const rule = addressRules(template).get(name)?.rule;
  if (rule && !('exempt' in rule)) {
    for (const table of rule) if (world.visible.rows[table]) return world.visible.rows[table]!;
  }
  if (name === 'origin') return 'managed';
  return 'not-an-id';
}

async function fill(template: string): Promise<{ address: string; params: Record<string, string> }> {
  const params: Record<string, string> = {};
  const parts: string[] = [];
  for (const part of template.split('/').filter(Boolean)) {
    const name = /^\[(.+)\]$/.exec(part)?.[1];
    if (name) {
      params[name] = await valueFor(template, name);
      parts.push(encodeURIComponent(params[name]!));
    } else parts.push(part);
  }
  return { address: `/${parts.join('/')}`, params };
}

test('no page and no GET route writes what Soldeck stores', async () => {
  const writes: string[] = [];
  let opened = 0;
  for (const [file, load] of Object.entries(routeModules)) {
    const template = file.replace('../apps/web/src/app', '').replace(/\/route\.ts$/, '');
    const handler = (await load()).GET;
    if (!handler) continue;
    const { address, params } = await fill(template);
    for (const query of queriesFor(template)) {
      const before = await fingerprint();
      await Promise.resolve(handler(new Request(`${BASE}${address}${query}`, { headers: { cookie: accessCookie() } }),
        { params: Promise.resolve(params) })).catch(() => undefined);
      opened += 1;
      const tables = changed(before, await fingerprint());
      if (tables.length) writes.push(`GET ${template}${query}: ${tables.join(', ')}`);
    }
  }
  for (const [file, load] of Object.entries(pageModules)) {
    const template = file.replace('../apps/web/src/app', '').replace(/\/page\.tsx$/, '') || '/';
    const { address, params } = await fill(template);
    // Every tab of a project page, the default view included.
    for (const query of template === '/projects/[id]' ? ['', '?tab=map', '?tab=settings', '?tab=activity'] : ['']) {
      nav.state.path = `${address}${query}`;
      const before = await fingerprint();
      const page = await load();
      const props = { params: Promise.resolve(params), searchParams: Promise.resolve(Object.fromEntries(new URLSearchParams(query))) };
      await Promise.resolve().then(() => page.default(props)).catch(() => undefined);
      if (page.generateMetadata) await Promise.resolve().then(() => page.generateMetadata!(props)).catch(() => undefined);
      opened += 1;
      const tables = changed(before, await fingerprint());
      if (tables.length) writes.push(`page ${template}${query}: ${tables.join(', ')}`);
    }
  }
  expect(opened).toBeGreaterThan(50);
  expect(writes).toEqual([]);
  // The dead work is still as stored: the worker records it, not a read.
  expect((await world.pool.query('SELECT status FROM structural_changes WHERE id = $1', [deadWork.change])).rows[0]).toEqual({ status: 'planning' });
  expect((await world.pool.query('SELECT status FROM deployments WHERE id = $1', [deadWork.rollback])).rows[0]).toEqual({ status: 'rolling_out' });
  const ownership = await world.pool.query('SELECT status FROM resource_ownership_changes WHERE id = ANY($1::uuid[]) ORDER BY native_name',
    [[deadWork.ownership, deadWork.expiredPreview]]);
  expect(ownership.rows).toEqual([{ status: 'planning' }, { status: 'awaiting_confirmation' }]);
  expect((await world.pool.query(`SELECT inventory->>'status' AS inventory, architecture->>'status' AS architecture
    FROM discovery_runs WHERE discovery_id = $1`, [world.visible.rows.discovery_runs])).rows[0]).toEqual({ inventory: 'queued', architecture: 'queued' });
}, 600_000);

test('the ownership-change routes show a dead change as stored and a preview past its time as expired, writing nothing', async () => {
  const one = await routeModules['../apps/web/src/app/api/ownership-changes/[id]/route.ts']!();
  const list = await routeModules['../apps/web/src/app/api/environments/[id]/ownership-changes/route.ts']!();
  const before = await fingerprint();
  const read = async (id: string) => one.GET!(new Request(`${BASE}/api/ownership-changes/${id}`, { headers: { cookie: accessCookie() } }),
    { params: Promise.resolve({ id }) });
  const dead = await read(deadWork.ownership);
  expect(dead.status).toBe(200);
  expect(await dead.json()).toMatchObject({ id: deadWork.ownership, status: 'planning' });
  const expired = await read(deadWork.expiredPreview);
  expect(expired.status).toBe(200);
  expect(await expired.json()).toMatchObject({ id: deadWork.expiredPreview, status: 'expired' });
  const listed = await list.GET!(new Request(`${BASE}/api/environments/${deadWork.environment}/ownership-changes`,
    { headers: { cookie: accessCookie() } }), { params: Promise.resolve({ id: deadWork.environment }) });
  expect(listed.status).toBe(200);
  expect(JSON.stringify(await listed.json())).toContain(deadWork.ownership);
  expect(changed(before, await fingerprint())).toEqual([]);
}, 60_000);

test('the routes that answer the dead work show it to the account', async () => {
  const route = await routeModules['../apps/web/src/app/api/environments/[id]/changes/route.ts']!();
  const { rows: [{ environment_id: environmentId }] } = await world.pool.query<{ environment_id: string }>(
    'SELECT environment_id FROM structural_changes WHERE id = $1', [deadWork.change]);
  const response = await route.GET!(new Request(`${BASE}/api/environments/${environmentId}/changes?changeId=${deadWork.change}`,
    { headers: { cookie: accessCookie() } }), { params: Promise.resolve({ id: environmentId }) });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ id: deadWork.change, status: 'planning' });
  const deployment = await routeModules['../apps/web/src/app/api/deployments/[id]/route.ts']!();
  const shown = await deployment.GET!(new Request(`${BASE}/api/deployments/${deadWork.rollback}`, { headers: { cookie: accessCookie() } }),
    { params: Promise.resolve({ id: deadWork.rollback }) });
  expect(shown.status).toBe(200);
  expect(await shown.json()).toMatchObject({ id: deadWork.rollback, status: 'rolling_out' });
}, 60_000);

test('a project without an environment is opened without creating one', async () => {
  const { DEFAULT_ORGANIZATION_ID } = await import('../packages/db/src/index');
  const target = world.visible.rows.cloud_targets!;
  // Its environments were forgotten: only the rows are removed, as "Forget this environment" does.
  await world.pool.query(`UPDATE cloud_targets SET status = 'healthy' WHERE id = $1`, [target]);
  const { rows: environments } = await world.pool.query<{ id: string }>(
    'SELECT id FROM environments WHERE organization_id = $1 AND cloud_target_id = $2', [DEFAULT_ORGANIZATION_ID, target]);
  expect(environments.length).toBeGreaterThan(0);
  const before = await world.pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM audit_log`);
  const page = await pageModules['../apps/web/src/app/projects/[id]/page.tsx']!();
  await world.pool.query('BEGIN');
  try {
    await world.pool.query('SET LOCAL session_replication_role = replica');
    await world.pool.query('DELETE FROM environments WHERE cloud_target_id = $1', [target]);
    await world.pool.query('COMMIT');
  } catch (error) {
    await world.pool.query('ROLLBACK');
    throw error;
  }
  nav.state.path = `/projects/${target}`;
  const shown = await page.default({ params: Promise.resolve({ id: target }), searchParams: Promise.resolve({}) }) as { props: Record<string, unknown> };
  expect(shown.props).toMatchObject({ cloudTargetId: target });
  expect((await world.pool.query('SELECT 1 FROM environments WHERE cloud_target_id = $1', [target])).rowCount).toBe(0);
  expect((await world.pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM audit_log`)).rows[0]!.n).toBe(before.rows[0]!.n);
}, 60_000);
