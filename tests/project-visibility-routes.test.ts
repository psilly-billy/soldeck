/**
 * Walks the whole API route table (every `route.ts` under apps/web/src/app/api) as a Google
 * account that cannot reach one of the stored projects, and fails when any route answers with
 * something from that project.
 *
 * Every route is walked with every kind of hidden id in its path, in its query and in its body, and
 * the body is sent in every way a handler could read it: as JSON, as JSON under a `text/plain`
 * content type, as a URL-encoded form and as a multipart form. The only routes left out are the
 * ones named, one by one and with a reason, in `TAKES_NO_PROJECT`.
 *
 * A filter set to the hidden project is compared, on a read, at the address of something the account
 * reaches, with the rows and fakes of Google its main path needs (route-walk-fakes.ts); the answer
 * for an id of nothing must be a success or listed in `FILTERED_READS_NOT_ANSWERED`, so two answers
 * that are alike only because the route failed early are not taken for parity.
 *
 * The routes run against the real web runtime on a throw-away database with the in-memory cloud
 * adapters (SOLDECK_USE_FAKE_CLOUD): nothing leaves the process and no server listens on any port.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, test, vi } from 'vitest';
import type { Pool } from 'pg';
import type { GoogleProjectLifecycle } from '../packages/core/src/project-deletion';
import { accessCookie } from './access-cookie';
import { AllowList, mainPathAddress, mainPathQuery, seedMainPathRows, type MainPathRows, type WalkWorld } from './route-walk-fakes';
import { seedProject, type SeededProject } from './scope-fixtures';
import { createTestDatabase, type TestDatabase } from './test-database';

// Project creation and deletion refuse to run in tests without fakes of Google: with them, their routes run their main path.
vi.mock('../apps/web/src/project-deletion-api', async importOriginal => (await import('./route-walk-fakes')).projectDeletionApiWithFakes(importOriginal));
vi.mock('../apps/web/src/project-creation-api', async importOriginal => (await import('./route-walk-fakes')).projectCreationApiWithFakes(importOriginal));

type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response> | Response;
type RouteModule = Partial<Record<'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', Handler>>;

const routeFiles = import.meta.glob<RouteModule>('../apps/web/src/app/api/**/route.ts');
const BASE = 'http://127.0.0.1:3999';
const ORG = '00000000-0000-0000-0000-000000000001';
const VISIBLE_PROJECT = 'example-visible-0001';
const HIDDEN_PROJECT = 'example-hidden-0001';

/**
 * The routes that take no project at all, so naming a hidden one in the query or the body is not
 * answered 404: each `METHOD path` exactly, with the reason. Anything not listed here is walked.
 * A test below fails when an entry names a route that does not exist.
 */
const TAKES_NO_PROJECT: Record<string, string> = {
  'GET health': 'reports the state of the database, the worker and the sign-in; names no project',
  'GET backup-status': "reports the newest backup of Soldeck's own database from the backups folder; names no project",
  'GET update/status': "reports whether a newer release of Soldeck is out, from GitHub's public release list; names no project",
  'POST update/check': "looks at GitHub's public release list now; reads no body and names no project",
  'POST update/apply': 'starts an update of Soldeck itself; its body is a version and names no project',
  'POST update/cancel': 'cancels an update of Soldeck itself; reads no body and names no project',
  'GET auth/session': 'reports who is signed in; must work while nobody is',
  'POST auth/session': 'signs in as the gcloud account; its body is an action and an email',
  'DELETE auth/session': 'signs out; takes no body',
  'GET auth/google/status': 'reports the running gcloud sign-in; must work while nobody is signed in',
  'POST auth/google/start': 'starts the gcloud sign-in; must work while nobody is signed in',
  'POST auth/google/cancel': 'stops the gcloud sign-in; must work while nobody is signed in',
  'POST auth/google/revoke': 'revokes the gcloud sign-in; its body is a confirmation',
  'GET github/app/setup': 'GitHub sends the browser back here with its own parameters; the environment comes from the saved state',
  'GET github/app/callback': 'GitHub sends the browser back here with its own parameters; the environment comes from the saved state',
};
/**
 * The two requests whose body names, on purpose, a project the account may not reach (docs/adr/0006):
 * the body is left out of the wide net, and the handler answers a hidden project exactly as it
 * answers something that does not exist. The walk compares the two answers instead of expecting 404.
 */
const NAMES_A_HIDDEN_PROJECT_ON_PURPOSE: Record<string, string> = {
  'POST cloud-targets': 'adds a project: Google is asked first, and a project it does not show is refused whether or not Soldeck stores it',
  'POST cloud-targets/unreachable/disconnect': 'disconnects a project this account can no longer reach, by its typed project ID; any other project ID gets one answer',
};
/**
 * Reads that, opened at the address of something the account reaches with a filter set to an id of
 * nothing, answer other than a success, by `METHOD route`: why that is what a real user gets. A
 * listed answer no longer given fails the walk.
 */
const FILTERED_READS_NOT_ANSWERED: Record<string, { answer: number; why: string }> = {
  'GET buckets/[origin]/[id]/observe': { answer: 404, why: 'it reads the bucket from Google Cloud, and the fake cloud holds no bucket of that name; the answer says the bucket is missing' },
  'GET github/app/start': { answer: 503, why: 'no GitHub App is set up here; the answer says how to set one up' },
  'GET jobs/[origin]/[id]/executions': { answer: 400, why: 'it takes only the query it reads (page size and token): any other parameter is refused, for every value alike' },
  'GET jobs/[origin]/[id]/executions/[executionName]/logs': { answer: 400, why: 'it takes only the query it reads: any other parameter is refused, for every value alike' },
};
/** Never called by the walk: it would sign the test account out. */
const SKIPPED = new Set(['DELETE auth/session', 'POST auth/session', 'POST auth/google/revoke']);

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

/** The visible project's rows in every table (scope-fixtures.ts), for the main path of every route. */
let visibleRows: SeededProject;
let mainPath: MainPathRows;

/** One stored project with a row in every table an id can name (scope-fixtures.ts `seedProject`). */
async function seed(projectId: string, label: string): Promise<Seeded & { project: SeededProject }> {
  const { getRuntime } = await import('../apps/web/src/runtime');
  const { boss } = await getRuntime();
  const project = await seedProject(pool, boss, organizationId, projectId, label);
  const { rows } = project;
  return {
    targetId: rows.cloud_targets!, environmentId: rows.environments!, applicationId: rows.applications!,
    managedResourceId: rows.managed_resources!, externalResourceId: rows.external_resources!,
    operationId: rows.operations!, deploymentId: rows.deployments!, auditId: project.auditEntry, project,
  };
}

/** What the main path of a route needs (route-walk-fakes.ts). */
const walkWorld = (): WalkWorld => ({ pool, organizationId, visible: visibleRows });

beforeAll(async () => {
  database = await createTestDatabase({ template: inject('soldeckTemplateDatabase') });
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
  const seenProject = await seed(VISIBLE_PROJECT, 'Visible');
  visible = seenProject;
  visibleRows = seenProject.project;
  hidden = await seed(HIDDEN_PROJECT, 'Hidden');
  mainPath = await seedMainPathRows(walkWorld(), 'visibility');
  googleStates.set(VISIBLE_PROJECT, 'ACTIVE');
  googleStates.set(HIDDEN_PROJECT, 'NOT_VISIBLE');
  // The hidden project is another account's: that account reaches it (so this one cannot disconnect it unseen).
  await pool.query(`INSERT INTO account_project_reach (account, project_id, reachable, checked_at, seen_at)
    VALUES ('other@example.com', $1, true, clock_timestamp(), clock_timestamp())`, [HIDDEN_PROJECT]);
  // The walk calls the sign-in routes: never with the real gcloud (tests/process-guard.ts).
  const { setGoogleSignInFlow } = await import('../apps/web/src/google-sign-in-api');
  const { GcloudSignIn } = await import('../packages/gcp/src/gcloud-sign-in');
  setGoogleSignInFlow(new GcloudSignIn({ findGcloud: () => null, readAdcAccount: async () => null, now: () => new Date(0) }));
  const { setProjectScopeDependencies } = await import('../apps/web/src/project-scope');
  setProjectScopeDependencies(async () => ({
    pool,
    probe: { readProject: async projectId => ({ state: googleStates.get(projectId) ?? 'NOT_VISIBLE', deleteTime: null }) },
  }));
});

afterAll(async () => {
  const { setProjectScopeDependencies } = await import('../apps/web/src/project-scope');
  setProjectScopeDependencies(null);
  (await import('../apps/web/src/google-sign-in-api')).setGoogleSignInFlow(null);
  await stop?.();
  await database?.drop();
  vi.unstubAllEnvs();
});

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

/** The ways a body is sent: every one a handler could read. */
const BODY_KINDS = ['json', 'json sent as text/plain', 'URL-encoded form', 'multipart form'] as const;
type BodyKind = typeof BODY_KINDS[number];

function bodyInit(kind: BodyKind, body: Record<string, unknown>): { headers: Record<string, string>; body: BodyInit } {
  if (kind === 'json') return { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  if (kind === 'json sent as text/plain') return { headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(body) };
  const fields = Object.entries(body).map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)] as [string, string]);
  if (kind === 'URL-encoded form') {
    return { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() };
  }
  const form = new FormData();
  for (const [key, value] of fields) form.set(key, value);
  // The multipart content type, with its boundary, is set by `Request` itself.
  return { headers: {}, body: form };
}

function call(route: Route, method: keyof RouteModule, params: Record<string, string>,
  options: { query?: string; body?: Record<string, unknown>; bodyKind?: BodyKind } = {}) {
  const path = route.segments.map(segment => {
    const name = /^\[(.+)\]$/.exec(segment)?.[1];
    return name ? encodeURIComponent(params[name] ?? OTHER_PARAMS[name] ?? 'x') : segment;
  }).join('/');
  const all: Record<string, string> = {};
  for (const segment of route.segments) {
    const name = /^\[(.+)\]$/.exec(segment)?.[1];
    if (name) all[name] = params[name] ?? OTHER_PARAMS[name] ?? 'x';
  }
  // Every request is one from this user's linked browser (the access key).
  const init: RequestInit = { method, headers: { cookie: accessCookie() } };
  if (method !== 'GET') {
    const sent = bodyInit(options.bodyKind ?? 'json', options.body ?? {});
    init.headers = { ...sent.headers, cookie: accessCookie() };
    init.body = sent.body;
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

  test('an id written in another spelling the database reads as the same id gets the same 404', async () => {
    const digits = (id: string) => id.replace(/-/g, '');
    const spellings: [string, (id: string) => string][] = [
      ['without hyphens', digits],
      ['in upper case without hyphens', id => digits(id).toUpperCase()],
      ['with a hyphen after every four digits', id => digits(id).match(/.{4}/g)!.join('-')],
      ['in braces', id => `{${id}}`],
    ];
    const ids: [string, string][] = [
      ['project', hidden.targetId], ['environment', hidden.environmentId], ['managed resource', hidden.managedResourceId],
    ];
    const failures: string[] = [];
    const used = new Map<string, number>();
    let calls = 0;
    for (const route of await routes()) {
      if (!route.segments.includes('[id]')) continue;
      for (const method of METHODS) {
        if (!route.module[method]) continue;
        for (const [kind, id] of ids) {
          // One spelling per call, in turn: the check is the same for every route, and every spelling is used often.
          const [label, spell] = spellings[calls % spellings.length];
          used.set(label, (used.get(label) ?? 0) + 1);
          const origin = id === hidden.managedResourceId ? 'managed' : 'external';
          const response = await call(route, method, { id: spell(id), origin });
          calls++;
          const text = await response.text();
          if (response.status !== 404 || text !== JSON.stringify({ error: 'Not found.' })) {
            failures.push(`${method} ${route.name} with the hidden ${kind} ${label}: ${response.status} ${text.slice(0, 160)}`);
          }
        }
      }
    }
    expect(failures).toEqual([]);
    expect(calls).toBeGreaterThan(200);
    for (const [label] of spellings) expect(used.get(label), label).toBeGreaterThan(40);

    // In the path with every character percent-escaped, in the usual spelling and without hyphens.
    const { authorizeRequest } = await import('../apps/web/src/auth');
    const escaped = (value: string) => [...value].map(character => `%${character.charCodeAt(0).toString(16).padStart(2, '0')}`).join('');
    for (const spelled of [hidden.environmentId, digits(hidden.environmentId)]) {
      const request = new Request(`${BASE}/api/environments/${escaped(spelled)}/services`, { headers: { cookie: accessCookie() } });
      expect(new URL(request.url).pathname).not.toContain(spelled.slice(0, 8));
      await expect(authorizeRequest(request), spelled).rejects.toMatchObject({ name: 'NotVisibleToAccountError' });
    }
    // The reachable Environment in the same spellings passes.
    for (const spelled of [digits(visible.environmentId), escaped(visible.environmentId)]) {
      const request = new Request(`${BASE}/api/environments/${spelled}/services`, { headers: { cookie: accessCookie() } });
      await expect(authorizeRequest(request), spelled).resolves.toMatchObject({ actor: 'you@example.com' });
    }
  }, 240_000);

  test('the list of routes that take no project names only routes that exist', async () => {
    const all = await routes();
    const existing = new Set(all.flatMap(route => METHODS.filter(method => route.module[method]).map(method => `${method} ${route.name}`)));
    expect(Object.keys(TAKES_NO_PROJECT).filter(entry => !existing.has(entry))).toEqual([]);
    expect([...SKIPPED].filter(entry => !(entry in TAKES_NO_PROJECT))).toEqual([]);
    expect(Object.keys(NAMES_A_HIDDEN_PROJECT_ON_PURPOSE).filter(entry => !existing.has(entry))).toEqual([]);
    for (const reason of Object.values(TAKES_NO_PROJECT)) expect(reason.length).toBeGreaterThan(10);
  });

  test('no route shows anything of that project; naming it as an address or in a body of any kind is 404, and a filter set to it answers as for an id that names nothing', async () => {
    const { parameterDecision } = await import('../apps/web/src/project-scope');
    // What differs between two answers to the same question: the id asked about, the id of the request, the time.
    const stable = (text: string) => text
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
      .replace(/"requestId":"[^"]+"/g, '"requestId":"<request>"')
      .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)/g, '<time>');
    const failures: string[] = [];
    let filters = 0;
    const named = {
      cloudTargetId: hidden.targetId, environmentId: hidden.environmentId, applicationId: hidden.applicationId, projectId: HIDDEN_PROJECT,
    };
    const notFound = JSON.stringify({ error: 'Not found.' });
    const { addressRules } = await import('../apps/web/src/project-scope');
    const allow = new AllowList(FILTERED_READS_NOT_ANSWERED);
    let calls = 0;
    for (const route of await routes()) {
      // A change is sent with path parameters that name nothing (random ids): only the query or the
      // body names the hidden project, and the change is never made.
      const params = { id: randomUUID(), origin: 'managed' };
      // A read is opened at the address of something the account reaches, with the query that reaches
      // its main path: so a filter is compared on what the handler answers, not on an early refusal.
      const template = `/api/${route.name}`;
      const reachable = mainPathAddress(walkWorld(), mainPath, addressRules, template).params;
      const main = mainPathQuery(walkWorld(), mainPath)[template];
      const filtered = (key: string, value: string) => `?${[main, `${key}=${value}`].filter(Boolean).join('&')}`;
      for (const method of METHODS) {
        const entry = `${method} ${route.name}`;
        if (!route.module[method] || SKIPPED.has(entry)) continue;
        if (method === 'GET') {
          const plain = await call(route, 'GET', params);
          const text = await plain.text();
          calls++;
          if (leaks(text).length) failures.push(`GET ${route.name} shows ${leaks(text).join(', ')}`);
        }
        if (entry in TAKES_NO_PROJECT) continue;
        for (const [key, value] of Object.entries(named)) {
          const inQuery = await call(route, method, params, { query: `?${key}=${value}` });
          const queryText = await inQuery.text();
          calls++;
          if (key !== 'projectId' && parameterDecision('query', key, `/api/${route.name}`)?.kind === 'filter') {
            // The id only narrows what is listed (docs/adr/0006). The handler answers, with nothing of
            // the project, and with the answer an id that names nothing gets.
            const read = method === 'GET';
            const hiddenAnswer = read ? await call(route, method, reachable, { query: filtered(key, value) }) : inQuery;
            const hiddenText = read ? await hiddenAnswer.text() : queryText;
            const withNothing = await call(route, method, read ? reachable : params, { query: read ? filtered(key, randomUUID()) : `?${key}=${randomUUID()}` });
            const nothingText = await withNothing.text();
            calls += read ? 2 : 1;
            filters++;
            // The read answered from its main path: a success, or an answer listed with its reason.
            if (read && withNothing.status >= 300 && !allow.accepts(entry, withNothing.status)) {
              failures.push(`${entry}?${key}= an id of nothing, at the address of something the account reaches: ${withNothing.status} ${nothingText.slice(0, 160)}`);
            }
            if (leaks(hiddenText.replaceAll(value, '')).length) failures.push(`${entry}?${key}= the hidden one shows ${leaks(hiddenText.replaceAll(value, '')).join(', ')}`);
            if (hiddenAnswer.status !== withNothing.status || stable(hiddenText) !== stable(nothingText)) {
              failures.push(`${entry}?${key}= the hidden one: ${hiddenAnswer.status} ${hiddenText.slice(0, 160)}, an id of nothing: ${withNothing.status} ${nothingText.slice(0, 160)}`);
            }
          } else if (inQuery.status !== 404 || queryText !== notFound) {
            failures.push(`${entry}?${key}= the hidden one: ${inQuery.status} ${queryText.slice(0, 160)}`);
          }
          if (method === 'GET') continue;
          for (const bodyKind of BODY_KINDS) {
            const response = await call(route, method, params, { body: { [key]: value }, bodyKind });
            const body = await response.text();
            calls++;
            if (entry in NAMES_A_HIDDEN_PROJECT_ON_PURPOSE) {
              // The same answer as for something that does not exist, and nothing of the project in it.
              const nothing = key === 'projectId' ? 'example-nothing-0001' : randomUUID();
              const other = await call(route, method, params, { body: { [key]: nothing }, bodyKind });
              const otherBody = await other.text();
              calls++;
              if (leaks(body.replaceAll(value, '')).length) failures.push(`${entry} with ${key} of the hidden one shows ${leaks(body.replaceAll(value, '')).join(', ')}`);
              if (response.status !== other.status || stable(body.replaceAll(value, '<x>')) !== stable(otherBody.replaceAll(nothing, '<x>'))) {
                failures.push(`${entry} with ${key} in a ${bodyKind} body: the hidden one ${response.status} ${body.slice(0, 160)}, something that does not exist ${other.status} ${otherBody.slice(0, 160)}`);
              }
              continue;
            }
            if (response.status !== 404 || body !== notFound) {
              failures.push(`${entry} with ${key} of the hidden one in a ${bodyKind} body: ${response.status} ${body.slice(0, 160)}`);
            }
          }
        }
      }
    }
    expect(failures).toEqual([]);
    expect(allow.unused(), 'listed in FILTERED_READS_NOT_ANSWERED, but now answered').toEqual([]);
    expect(calls).toBeGreaterThan(1500);
    // Both rules were walked: a filter on many routes, and an address (a body field on every route, a project's name in any query).
    expect(filters).toBeGreaterThan(200);
  }, 600_000);

  test('a body the handler has already read is still looked at, inside the route wrapper', async () => {
    const { apiRoute } = await import('../apps/web/src/api-route');
    const { authorizeRequest } = await import('../apps/web/src/auth');
    // A handler that reads the body first, and only then asks who is asking.
    const route = apiRoute(async request => {
      await request.text();
      await authorizeRequest(request);
      return Response.json({ reached: true });
    });
    for (const bodyKind of BODY_KINDS) {
      const sent = bodyInit(bodyKind, { environmentId: hidden.environmentId });
      const response = await route(new Request(`${BASE}/api/anything`, {
        method: 'POST', headers: { ...sent.headers, cookie: accessCookie() }, body: sent.body,
      }));
      expect(response.status, bodyKind).toBe(404);
      expect(await response.json(), bodyKind).toEqual({ error: 'Not found.' });
    }
    const visibleOne = await route(new Request(`${BASE}/api/anything`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', cookie: accessCookie() },
      body: new URLSearchParams({ environmentId: visible.environmentId }).toString(),
    }));
    expect(visibleOne.status).toBe(200);
  });

  test('an id written in the escapes of its body type is found, as the handler would read it', async () => {
    const { authorizeRequest } = await import('../apps/web/src/auth');
    const id = hidden.environmentId;
    const hex = (character: string) => character.charCodeAt(0).toString(16).padStart(2, '0');
    const percentEncoded = (value: string) => [...value].map(character => `%${hex(character)}`).join('');
    const jsonEscaped = (value: string) => [...value].map(character => `${String.fromCharCode(92)}u00${hex(character)}`).join('');
    const bodies: [string, string, string][] = [
      // A form field with every character percent-encoded: `formData()` gives the handler the id.
      ['a percent-encoded form field', 'application/x-www-form-urlencoded', `environmentId=${percentEncoded(id)}`],
      // The same without a content type that says "form".
      ['a percent-encoded form field sent as text', 'text/plain', `environmentId=${percentEncoded(id)}`],
      // A JSON string with every character as a unicode escape: `json()` gives the handler the id.
      ['an escaped JSON string', 'text/plain', `{"environmentId":"${jsonEscaped(id)}"}`],
      // The id as an object key, escaped the same way.
      ['an escaped JSON object key', 'application/json', `{"${jsonEscaped(id)}":true}`],
      // Ten containers deep, escaped: the walk through the body stops at a depth, and what lies deeper is still read.
      ['an escaped JSON string ten containers deep', 'application/json', `${'{"a":['.repeat(5)}"${jsonEscaped(id)}"${']}'.repeat(5)}`],
      ['an escaped JSON object key ten containers deep', 'application/json', `${'{"a":['.repeat(5)}{"${jsonEscaped(id)}":1}${']}'.repeat(5)}`],
      // The hidden project's own id, as an escaped object key and escaped deep inside.
      ['the project id as an escaped JSON object key', 'application/json', `{"${jsonEscaped(HIDDEN_PROJECT)}":true}`],
      ['the project id escaped ten containers deep', 'application/json', `${'{"a":['.repeat(5)}"${jsonEscaped(HIDDEN_PROJECT)}"${']}'.repeat(5)}`],
      ['the project id as an escaped key ten containers deep', 'application/json', `${'{"a":['.repeat(5)}{"${jsonEscaped(HIDDEN_PROJECT)}":1}${']}'.repeat(5)}`],
    ];
    for (const [label, contentType, body] of bodies) {
      expect(body, label).not.toContain(id.slice(0, 8));
      expect(body, label).not.toContain(HIDDEN_PROJECT);
      const request = new Request(`${BASE}/api/anything`, { method: 'POST', headers: { 'Content-Type': contentType }, body });
      await expect(authorizeRequest(request), label).rejects.toMatchObject({ name: 'NotVisibleToAccountError' });
    }
    // A multipart field holding the id, and a multipart file holding it.
    for (const value of [id, new File([`environment ${id}`], 'notes.txt', { type: 'text/plain' })]) {
      const form = new FormData();
      form.set('target', value);
      const request = new Request(`${BASE}/api/anything`, { method: 'POST', body: form });
      await expect(authorizeRequest(request)).rejects.toMatchObject({ name: 'NotVisibleToAccountError' });
    }
    // The same shape naming the reachable environment passes.
    const visibleForm = new Request(`${BASE}/api/anything`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `environmentId=${percentEncoded(visible.environmentId)}`,
    });
    await expect(authorizeRequest(visibleForm)).resolves.toMatchObject({ actor: 'you@example.com' });
  });

  test('outside the route wrapper, a body over the largest limit is refused before it is parsed', async () => {
    const { authorizeRequest } = await import('../apps/web/src/auth');
    const { MAX_BODY_LIMIT_BYTES } = await import('../apps/web/src/json-body');
    const request = new Request(`${BASE}/api/anything`, { method: 'POST', body: 'x'.repeat(MAX_BODY_LIMIT_BYTES + 1) });
    await expect(authorizeRequest(request)).rejects.toMatchObject({ name: 'RequestBodyTooLarge', status: 413 });
  });

  test('outside the route wrapper, a body that was already read is refused, never skipped', async () => {
    const { authorizeRequest } = await import('../apps/web/src/auth');
    const request = new Request(`${BASE}/api/anything`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ environmentId: hidden.environmentId }),
    });
    await request.text();
    await expect(authorizeRequest(request)).rejects.toThrow('The request body was read before the account check');
  });

  test('the hidden project\'s own id is matched as a whole word, in any body', async () => {
    const { mentionsProjectId } = await import('../apps/web/src/project-scope');
    expect(mentionsProjectId('{"parent":"projects/prod/secrets/x"}', 'prod')).toBe(true);
    expect(mentionsProjectId('project=prod&x=1', 'prod')).toBe(true);
    expect(mentionsProjectId('PROD', 'prod')).toBe(true);
    for (const text of ['production', 'example-prod', 'prod-eu', 'prod_copy', 'reprod', '']) {
      expect(mentionsProjectId(text, 'prod'), text).toBe(false);
    }
    // In a request: a visible environment named after the hidden project's prefix is not refused.
    const { authorizeRequest } = await import('../apps/web/src/auth');
    const text = (body: string) => new Request(`${BASE}/api/anything`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body });
    await expect(authorizeRequest(text(`deploy to ${HIDDEN_PROJECT} now`))).rejects.toMatchObject({ name: 'NotVisibleToAccountError' });
    await expect(authorizeRequest(text(`deploy to ${HIDDEN_PROJECT}-copy now`))).resolves.toMatchObject({ actor: 'you@example.com' });
  });

  test('answering "is this install a copy?" names no environment of that project', async () => {
    // Both projects' environments came from another install's database: both are in conflict.
    const other = randomUUID();
    await pool.query('UPDATE environments SET install_id = $2 WHERE organization_id = $1 AND id = ANY($3::uuid[])',
      [organizationId, other, [hidden.environmentId, visible.environmentId]]);
    try {
      const all = await routes();
      const post = (name: string, body: Record<string, unknown>) => call(all.find(found => found.name === name)!, 'POST', {}, { body });
      const summary = await call(all.find(found => found.name === 'install')!, 'GET', {});
      expect(leaks(await summary.text())).toEqual([]);
      for (const answer of ['ask_again', 'copy', 'ask_again']) {
        const response = await post('install/copy-answer', { answer });
        const text = await response.text();
        expect(response.status, text).toBe(200);
        expect(leaks(text), `copy-answer ${answer}`).toEqual([]);
        expect(text).toContain('visible-env');
      }
      // The hidden project's environment came from a second install, which stays in conflict after
      // the first one is taken over: the answer to the take-over must not name it either.
      await pool.query('UPDATE environments SET install_id = $2 WHERE organization_id = $1 AND id = $3',
        [organizationId, randomUUID(), hidden.environmentId]);
      const before = await call(all.find(found => found.name === 'install')!, 'GET', {});
      expect(leaks(await before.text())).toEqual([]);
      const takeOver = await post('install/take-over', { previousInstallId: other });
      const text = await takeOver.text();
      expect(takeOver.status, text).toBe(200);
      expect(leaks(text)).toEqual([]);
      // The check above is not empty: asked without the account's limits, the same summary names the environment.
      const { installIdentitySummary } = await import('../packages/db/src/install-identity');
      expect(leaks(JSON.stringify(await installIdentitySummary(pool, organizationId)))).toContain('hidden-env');
    } finally {
      await pool.query('UPDATE environments SET install_id = (SELECT install_id FROM soldeck_install) WHERE organization_id = $1 AND id = ANY($2::uuid[])',
        [organizationId, [hidden.environmentId, visible.environmentId]]);
    }
  });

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
    const { FakeAccountAccessAdapter } = await import('../packages/core/src/fakes/gcp-permissions');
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
