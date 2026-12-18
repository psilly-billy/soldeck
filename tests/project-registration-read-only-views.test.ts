/**
 * Looking never writes: every page and every GET route, opened for a project the account reaches,
 * leaves what Soldeck stores as it was. Before, opening a project page created an application and
 * an environment and wrote two Activity entries; GET requests are not checked for another site's
 * page, so any page on the web could cause that write by navigation.
 *
 * Every page file and every route file with a GET is opened, each dynamic segment filled with the
 * id of a row of the visible project (by the segment's rule in project-scope.ts). A page is rendered
 * as Next.js renders it: the async server components inside what it returns run too, and so do the
 * layouts; every async server component the app defines must have run inside some page. Before and after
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
 * string (`?changeId=`, `?managedResourceId=`, `?job=`) are opened with it, so their main path runs.
 *
 * One GET may write, and only one thing: GitHub's return from "Connect GitHub" (`/api/github/app/callback`)
 * stores the connection the person just approved on GitHub. GitHub sends the browser back with a GET;
 * it runs only with the signed setup cookie and one-time code of a setup this browser started with a
 * POST from Soldeck's own page. A separate test opens the three GitHub App routes with an App set up and
 * checks that the return writes the connection and nothing else, and the other two write nothing.
 *
 * Every handler must answer as it does for a real user: a thrown error, a 5xx or a 4xx that is not
 * listed in `EXPECTED_ANSWERS` (with the reason) fails the test, so a route that only failed early
 * cannot pass without having run. Routes whose dependencies reach Google Cloud get fakes of what
 * Google answers (project creation, project deletion and the deleted-projects list). A project
 * deleted from Soldeck, which Google no longer shows to the account, is on the deleted list; reading
 * the list must not record it as deleted for good (Google answers the same for a lost role).
 */
import { afterAll, beforeAll, expect, inject, test, vi } from 'vitest';
import { accessCookie } from './access-cookie';
import {
  ASYNC_NOT_RUN, asyncServerComponentNames, fakeGitHubApp, mainPathAddress, mainPathQuery, REDIRECTING_PAGES, renderServerTree, seedMainPathRows,
  type MainPathRows,
} from './route-walk-fakes';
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
/**
 * Project creation and project deletion refuse to run in tests without fakes (their defaults would
 * reach Google Cloud). The route files build their routes with no arguments, so the fakes are given
 * here (tests/route-walk-fakes.ts, shared with the hidden-or-missing walks).
 */
vi.mock('../apps/web/src/project-deletion-api', async importOriginal => (await import('./route-walk-fakes')).projectDeletionApiWithFakes(importOriginal));
vi.mock('../apps/web/src/project-creation-api', async importOriginal => (await import('./route-walk-fakes')).projectCreationApiWithFakes(importOriginal));
// The root layout's fonts are made by Next.js's compiler; outside it the font functions only name a class.
const fonts = vi.hoisted(() => () => ({ DM_Sans: () => ({ variable: 'font-sans' }), Geist_Mono: () => ({ variable: 'font-mono' }) }));
vi.mock('next/font/google', fonts);
vi.mock('../apps/web/node_modules/next/font/google/index.js', fonts);
vi.mock('next/headers', nav.headers);
vi.mock('../apps/web/node_modules/next/headers.js', nav.headers);
vi.mock('next/navigation', nav.navigation);
vi.mock('../apps/web/node_modules/next/navigation.js', nav.navigation);

type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response> | Response;
type PageModule = { default: (props: unknown) => unknown; generateMetadata?: (props: unknown) => unknown };
const routeModules = import.meta.glob<{ GET?: Handler }>('../apps/web/src/app/api/**/route.ts');
const pageModules = import.meta.glob<PageModule>('../apps/web/src/app/**/page.tsx');
const layoutModules = import.meta.glob<PageModule>('../apps/web/src/app/**/layout.tsx');
const BASE = 'http://127.0.0.1:3999';

/** Tables a read may write, and why: each keeps what Google answered, never something the user did. */
const READ_CACHES: Record<string, string> = {
  account_project_reach: 'which stored projects Google shows the signed-in account, remembered for 15 minutes (docs/adr/0006)',
  account_project_access: 'what Google lets the signed-in account do in a project (its IAM permissions), remembered for 15 minutes',
  billing_cost_snapshots: 'the last billing figures read from Google, and the lease that keeps two reads of them from running at once',
};

/**
 * Answers other than 2xx that a GET gives here without having failed, by template (and query), with
 * why. Each is what a real user would see in the same state; anything not listed fails the test.
 */
const EXPECTED_ANSWERS: Record<string, { status: number; why: string }> = {
  '/api/health': { status: 503, why: 'no worker runs in this test, and the health check says so' },
  '/api/github/app/callback': { status: 503, why: 'no GitHub App is set up on this install; the answer says how to set one up' },
  '/api/github/app/setup': { status: 503, why: 'no GitHub App is set up on this install; the answer says how to set one up' },
  '/api/github/app/start': { status: 503, why: 'no GitHub App is set up on this install; the answer says how to set one up' },
  '/api/cloud-targets/[id]/records-copies': { status: 404, why: 'without `?job=` it names no listing request; the answer says to start it again' },
  '/api/cloud-targets/[id]/records-copies/rebuild': { status: 404, why: 'without `?job=` it names no rebuild request; the answer says to start it again' },
  '/api/buckets/[origin]/[id]/observe': { status: 404, why: 'it reads the bucket from Google Cloud, and the fake cloud holds no bucket of that name; the answer says the bucket is missing' },
  '/api/jobs/[origin]/[id]/executions/[executionName]/logs': { status: 404, why: 'the execution name is made up: the fake cloud has no execution of that name' },
};

/** Pages that only send the browser to their current address (older addresses), and the start of where they send it. */
const EXPECTED_REDIRECTS: Record<string, string> = {
  ...Object.fromEntries(Object.entries(REDIRECTING_PAGES).map(([template, { answer }]) => [template, answer])),
  '/projects/[id]?tab=activity': 'REDIRECT /projects/',
};

/** One Soldeck-made resource of each kind, and a project deleted from Soldeck that Google no longer shows (route-walk-fakes.ts). */
let mainPath: MainPathRows;

let world: ScopeWorld;
/** A change stuck in "planning" whose job is gone, and an orphaned rollback (see the header). */
const deadWork = { change: '', rollback: '', ownership: '', expiredPreview: '', environment: '' };
beforeAll(async () => {
  world = await startScopeWorld('readonly', await createTestDatabase({ template: inject('soldeckTemplateDatabase') }));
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
  // One resource of each kind; the service applied once; a project deleted from Soldeck by this
  // account inside the 30 days, which Google shows to nobody now (403/404); a records-copy listing
  // and an environment rebuild queued as "Find copies" and "Rebuild this environment here" queue them.
  mainPath = await seedMainPathRows(world, 'readonly');
}, 120_000);

/** Query strings a route is opened with besides none: the ones that reach its single-row path. */
function queriesFor(template: string): string[] {
  if (template === '/api/environments/[id]/changes') return ['', `?changeId=${deadWork.change}`];
  if (template === '/api/environments/[id]/deployments') return ['', `?managedResourceId=${world.visible.rows.managed_resources}`];
  const query = mainPathQuery(world, mainPath)[template];
  // The records requests are also opened without `?job=` (EXPECTED_ANSWERS).
  if (template.includes('/records-copies')) return ['', `?${query}`];
  return [query ? `?${query}` : ''];
}

afterAll(async () => {
  await world?.stop();
});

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

async function fill(template: string): Promise<{ address: string; params: Record<string, string> }> {
  const { addressRules } = await import('../apps/web/src/project-scope');
  const { pathname, params } = mainPathAddress(world, mainPath, addressRules, template);
  return { address: pathname, params };
}

test('no page and no GET route writes what Soldeck stores', async () => {
  const writes: string[] = [];
  /** Handlers that did not run their main path: thrown, 5xx, or a 4xx not in EXPECTED_ANSWERS. */
  const failures: string[] = [];
  /** The listed answers that were given: a listed answer no handler gives any more is taken off the list. */
  const seen = new Set<string>();
  /** The async server components that ran inside the pages' trees. */
  const rendered: string[] = [];
  let opened = 0;
  for (const [file, load] of Object.entries(routeModules)) {
    const template = file.replace('../apps/web/src/app', '').replace(/\/route\.ts$/, '');
    const handler = (await load()).GET;
    if (!handler) continue;
    const { address, params } = await fill(template);
    for (const query of queriesFor(template)) {
      const before = await fingerprint();
      const answer = await Promise.resolve(handler(new Request(`${BASE}${address}${query}`, { headers: { cookie: accessCookie() } }),
        { params: Promise.resolve(params) })).catch((error: unknown) => error);
      opened += 1;
      if (!(answer instanceof Response)) failures.push(`GET ${template}${query}: threw ${String((answer as Error)?.message ?? answer)}`);
      else if (answer.status >= 300) {
        const key = EXPECTED_ANSWERS[`${template}${query}`] ? `${template}${query}` : template;
        const expected = EXPECTED_ANSWERS[key];
        if (expected?.status === answer.status) seen.add(key);
        else {
          failures.push(`GET ${template}${query}: ${answer.status} ${(await answer.text()).slice(0, 200)}`);
        }
      }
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
      // The page is rendered as Next.js renders it: the async server components in what it returns run too.
      const shown = await Promise.resolve().then(() => page.default(props))
        .then(async tree => { await renderServerTree(tree, rendered); return 'shown'; })
        .catch((error: unknown) => error instanceof nav.Navigation ? error.what : `threw ${String((error as Error)?.message ?? error)}`);
      const expected = EXPECTED_REDIRECTS[`${template}${query}`];
      if (expected && shown.startsWith(expected)) seen.add(`${template}${query}`);
      else if (shown !== 'shown') failures.push(`page ${template}${query}: ${shown}`);
      if (page.generateMetadata) {
        await Promise.resolve().then(() => page.generateMetadata!(props)).catch((error: unknown) => {
          if (!(error instanceof nav.Navigation)) failures.push(`page ${template}${query} (title): threw ${String((error as Error)?.message ?? error)}`);
        });
      }
      opened += 1;
      const tables = changed(before, await fingerprint());
      if (tables.length) writes.push(`page ${template}${query}: ${tables.join(', ')}`);
    }
  }
  // Every layout is rendered too (around a page's content), with its async server components.
  for (const [file, load] of Object.entries(layoutModules)) {
    nav.state.path = '/';
    const before = await fingerprint();
    const layout = await load();
    const shown = await Promise.resolve().then(() => layout.default({ children: null }))
      .then(async tree => { await renderServerTree(tree, rendered); return 'shown'; })
      .catch((error: unknown) => `threw ${String((error as Error)?.message ?? error)}`);
    if (shown !== 'shown') failures.push(`layout ${file}: ${shown}`);
    opened += 1;
    const tables = changed(before, await fingerprint());
    if (tables.length) writes.push(`layout ${file}: ${tables.join(', ')}`);
  }
  expect(opened).toBeGreaterThan(50);
  // Every async server component the app defines ran inside some page (else a page that shows it is not walked).
  expect((await asyncServerComponentNames()).filter(name => !rendered.includes(name)), ASYNC_NOT_RUN).toEqual([]);
  expect(failures).toEqual([]);
  expect(Object.keys({ ...EXPECTED_ANSWERS, ...EXPECTED_REDIRECTS }).filter(key => !seen.has(key))).toEqual([]);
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
});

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
});

test('with a GitHub App set up, only GitHub\'s return writes, and it writes only the connection', async () => {
  const github = await fakeGitHubApp(BASE);
  try {
    const route = async (step: string) => routeModules[`../apps/web/src/app/api/github/app/${step}/route.ts`]!() as Promise<{
      GET: Handler; POST?: Handler;
    }>;
    const none = { params: Promise.resolve({}) };
    const serviceId = mainPath.kinds.service;
    const get = async (step: string, query: string, setup = '') => {
      const before = await fingerprint();
      const answer = await (await route(step)).GET(new Request(`${BASE}/api/github/app/${step}${query}`, {
        headers: { cookie: [accessCookie(), setup].filter(Boolean).join('; ') },
      }), none);
      return { answer, tables: changed(before, await fingerprint()) };
    };
    const setupCookie = (answer: Response) => answer.headers.get('set-cookie')!.split(';')[0]!;
    const nonce = (answer: Response) => new URL(answer.headers.get('location')!).searchParams.get('state')!;

    // The page that starts setup: shown, and nothing stored.
    const page = await get('start', `?serviceId=${serviceId}`);
    expect(page.answer.status).toBe(200);
    expect(page.tables).toEqual([]);

    // Started with a POST from Soldeck's own page, which sets the signed setup cookie.
    const started = await (await route('start')).POST!(new Request(`${BASE}/api/github/app/start`, {
      method: 'POST', body: new URLSearchParams({ serviceId }),
      headers: { cookie: accessCookie(), origin: BASE, 'sec-fetch-site': 'same-origin' },
    }), none);
    expect(started.status).toBe(303);

    // GitHub's return from the installation: on to GitHub's consent, nothing stored.
    const consent = await get('setup', `?installation_id=4242&state=${nonce(started)}`, setupCookie(started));
    expect(consent.answer.status).toBe(303);
    expect(consent.tables).toEqual([]);

    // Without the setup cookie the return is refused and stores nothing.
    const forged = await get('callback', `?code=temporary&state=${nonce(consent.answer)}`);
    expect(forged.answer.status).toBe(403);
    expect(forged.tables).toEqual([]);

    // GitHub's return from the consent: the connection is stored, and nothing else.
    const finished = await get('callback', `?code=temporary&state=${nonce(consent.answer)}`, setupCookie(consent.answer));
    expect(finished.answer.status).toBe(303);
    expect(finished.answer.headers.get('location')).toContain('githubSetup=connected');
    expect(finished.tables.sort()).toEqual(['github_app_connections', 'github_app_installations']);
    expect(github.fetch).toHaveBeenCalled();
  } finally {
    github.restore();
  }
});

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
});
