import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { FakeAccountAccessAdapter, type GcpAccountHierarchy } from '../packages/core/src/gcp-permissions';
import { PROJECT_ID_OWNED_MESSAGE, PROJECT_ID_TAKEN_MESSAGE } from '../packages/core/src/project-creation';
import { startedByLabel } from '../packages/core/src/started-by';
import { readCachedProjectAccess } from '../packages/db/src/account-access';
import { auditLogExplorer } from '../packages/db/src/audit-log';
import { GcpApiError } from '../apps/worker/src/gcp-ops-adapter';
import { GcpProjectCreationAdapter } from '../apps/worker/src/gcp-project-creation';
import { SignInRequiredError } from '../apps/worker/src/gcp-user-credentials';
import { accountDiscoveryRoutes, resetAccountDiscovery, type AccountDiscovery } from '../apps/web/src/account-discovery-api';
import { activityEventFromEntries } from '../apps/web/src/lib/activity';
import {
  NEW_PROJECT_ACCESS_PENDING, projectCreationRoutes, resetProjectCreations, waitForProjectCreation,
  type ProjectCreationDependencies, type ProjectCreationOptions, type ProjectCreationRun,
} from '../apps/web/src/project-creation-api';
import { createHarness } from './harness';

const ACCOUNT = 'you@example.com';
// Requests are built and handed to the route functions directly: no server is involved, on any port.
const BASE = 'http://127.0.0.1:3999';
const BILLING = 'billingAccounts/012345-6789AB-CDEF01';
const ORGANIZATION = 'organizations/123456789012';

let harness: Awaited<ReturnType<typeof createHarness>>;
beforeAll(async () => { harness = await createHarness(); }, 30_000);
afterAll(async () => { await harness?.close(); }, 30_000);

beforeEach(() => {
  resetProjectCreations();
  resetAccountDiscovery();
});

interface Call { url: URL; method: string; body?: Record<string, unknown>; quotaProject: string | null }

interface GoogleScript {
  /** Thrown by `POST v3/projects`. */
  createError?: Error;
  /** `error` of the finished operation. */
  operationError?: { code: number; message: string; details?: unknown[] };
  /** Thrown by `PUT billingInfo`. */
  billingError?: Error;
  /** Looks at the operation before it is done (default 1). */
  looksUntilDone?: number;
  /** Per parent: the granted permissions, or an error to throw. */
  parents?: Record<string, string[] | Error>;
  billingAccounts?: Array<{ name: string; displayName: string; open: boolean }>;
  billingPermissions?: Record<string, string[] | Error>;
  billingListError?: Error;
  /** Project IDs the account can already see. */
  ownProjects?: string[];
  /** Held until released: lets a test look at a creation while it runs. */
  gate?: Promise<void>;
}

/** Simulated Google: every request the adapter sends is answered here and recorded. Nothing leaves the process. */
function simulatedGoogle(script: GoogleScript = {}) {
  const calls: Call[] = [];
  let looks = 0;
  const creator = new GcpProjectCreationAdapter({
    pollIntervalMs: 1,
    rateLimitDelayMs: 1,
    sleep: async () => {},
    tokens: {
      async requestJson<T>(quotaProject: string | null, rawUrl: string, init: RequestInit = {}): Promise<T> {
        const url = new URL(rawUrl);
        const method = init.method ?? 'GET';
        calls.push({ url, method, quotaProject, ...(init.body ? { body: JSON.parse(String(init.body)) as Record<string, unknown> } : {}) });
        const path = `${url.hostname}${url.pathname}`;
        const answer = (value: unknown) => {
          if (value instanceof Error) throw value;
          return value as T;
        };
        if (method === 'POST' && path === 'cloudresourcemanager.googleapis.com/v3/projects') {
          if (script.createError) throw script.createError;
          return answer({ name: 'operations/cp.1234567890', done: false });
        }
        if (method === 'GET' && path === 'cloudresourcemanager.googleapis.com/v3/operations/cp.1234567890') {
          await script.gate;
          if (++looks < (script.looksUntilDone ?? 1)) return answer({ name: 'operations/cp.1234567890' });
          return answer(script.operationError
            ? { name: 'operations/cp.1234567890', done: true, error: script.operationError }
            : { name: 'operations/cp.1234567890', done: true, response: { name: 'projects/100000000001' } });
        }
        if (method === 'PUT' && /^cloudbilling\.googleapis\.com\/v1\/projects\/[a-z0-9-]+\/billingInfo$/.test(path)) {
          if (script.billingError) throw script.billingError;
          return answer({ billingEnabled: true });
        }
        const parent = /^cloudresourcemanager\.googleapis\.com\/v3\/((?:organizations|folders)\/\d+):testIamPermissions$/.exec(path)?.[1];
        if (method === 'POST' && parent) {
          const granted = script.parents?.[parent] ?? ['resourcemanager.projects.create'];
          return answer(granted instanceof Error ? granted : { permissions: granted });
        }
        if (method === 'GET' && path === 'cloudbilling.googleapis.com/v1/billingAccounts') {
          if (script.billingListError) throw script.billingListError;
          return answer({ billingAccounts: script.billingAccounts ?? [] });
        }
        const billingAccount = /^cloudbilling\.googleapis\.com\/v1\/(billingAccounts\/[0-9A-F-]+):testIamPermissions$/.exec(path)?.[1];
        if (method === 'POST' && billingAccount) {
          const granted = script.billingPermissions?.[billingAccount] ?? ['billing.resourceAssociate'];
          return answer(granted instanceof Error ? granted : { permissions: granted });
        }
        const project = /^cloudresourcemanager\.googleapis\.com\/v3\/projects\/([a-z0-9-]+)$/.exec(path)?.[1];
        if (method === 'GET' && project) {
          if (script.ownProjects?.includes(project)) return answer({ projectId: project, state: 'ACTIVE' });
          throw new GcpApiError('Google Cloud refused this for your Google account.', 403, 'x');
        }
        throw new Error(`Simulated Google has no answer for ${method} ${rawUrl}`);
      },
    },
  });
  return { creator, calls };
}

function setup(script: GoogleScript = {}, options: { hierarchy?: Partial<GcpAccountHierarchy>; accessAttempts?: number } = {}) {
  const google = simulatedGoogle(script);
  const accounts = new FakeAccountAccessAdapter();
  accounts.hierarchy = { account: ACCOUNT, organizations: [], folders: [], projects: [], notes: [], ...options.hierarchy };
  const deps: ProjectCreationDependencies = {
    pool: harness.pool, accounts, creator: google.creator,
    targets: async actor => {
      expect(actor.organizationId).toBe(DEFAULT_ORGANIZATION_ID);
      return harness.targets;
    },
    accessAttempts: options.accessAttempts ?? 3,
    accessRetryDelayMs: 1,
    sleep: async () => {},
  };
  const routes = projectCreationRoutes(async () => deps);
  return { ...google, accounts, deps, routes };
}

let serial = 0;
/** A project ID no other test in this file uses (the throwaway database is shared by the file). */
const freshId = (prefix = 'example') => `${prefix}-${String(++serial).padStart(6, '0')}`;

function post(body: unknown, headers: Record<string, string> = { 'Content-Type': 'application/json' }) {
  return new Request(`${BASE}/api/account/project-creation`, {
    method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}
const get = (query = '') => new Request(`${BASE}/api/account/project-creation${query}`);
const options = () => new Request(`${BASE}/api/account/project-creation/options`);

function request(projectId: string, overrides: Record<string, unknown> = {}) {
  return { displayName: 'Example project', projectId, parent: null, billingAccount: null, defaultRegion: 'europe-west1', ...overrides };
}

async function entriesFor(projectId: string) {
  const page = await auditLogExplorer(harness.pool, DEFAULT_ORGANIZATION_ID).query({ limit: 100 });
  return page.entries.filter(entry => entry.details.projectId === projectId);
}

async function targetFor(projectId: string) {
  return (await harness.targets.list({ readOnly: true })).find(target => target.projectId === projectId) ?? null;
}

/** Hosts and paths that would create a bucket or turn an API on. */
function forbiddenCalls(calls: Call[]) {
  return calls.filter(call => /storage\.googleapis\.com|serviceusage\.googleapis\.com/.test(call.url.hostname)
    || /\/b(\/|$)|services(:|\/)|:enable|:batchEnable/.test(call.url.pathname));
}

describe('GET /api/account/project-creation/options', () => {
  test('with no organisation the only place is "No organisation": nothing is checked in advance', async () => {
    const { routes, calls } = setup({ billingAccounts: [] });
    const response = await routes.OPTIONS_GET(options());
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const body = await response.json() as ProjectCreationOptions;
    expect(body).toEqual({ account: ACCOUNT, parents: [], noOrganization: true, billingAccounts: [], notes: [] });
    expect(calls.map(call => `${call.method} ${call.url.pathname}`)).toEqual(['GET /v1/billingAccounts']);
  });

  test('organisations and folders as a tree, each selectable unless the account lacks resourcemanager.projects.create there', async () => {
    const { routes, calls } = setup({
      parents: {
        'folders/20': [],
        'folders/30': new GcpApiError('backend error', 503, 'x'),
      },
    }, {
      hierarchy: {
        organizations: [{ name: ORGANIZATION, displayName: 'example.com' }],
        folders: [
          { name: 'folders/10', displayName: 'Shop', parent: ORGANIZATION },
          { name: 'folders/20', displayName: 'Prod', parent: 'folders/10' },
          { name: 'folders/30', displayName: 'Apps', parent: ORGANIZATION },
          { name: 'folders/40', displayName: 'Shared with you', parent: 'organizations/999' },
        ],
        notes: ['Some folders could not be listed.'],
      },
    });
    const body = await (await routes.OPTIONS_GET(options())).json() as ProjectCreationOptions;
    expect(body.noOrganization).toBe(false);
    expect(body.notes).toEqual(['Some folders could not be listed.']);
    expect(body.parents).toEqual([
      { name: ORGANIZATION, displayName: 'example.com', kind: 'organization', depth: 0, selectable: true, reason: null },
      // The check itself failed: the option stays selectable and Google decides.
      { name: 'folders/30', displayName: 'Apps', kind: 'folder', depth: 1, selectable: true, reason: null },
      { name: 'folders/10', displayName: 'Shop', kind: 'folder', depth: 1, selectable: true, reason: null },
      {
        name: 'folders/20', displayName: 'Prod', kind: 'folder', depth: 2, selectable: false,
        reason: "Your Google account doesn't have resourcemanager.projects.create in Prod.",
      },
      { name: 'folders/40', displayName: 'Shared with you', kind: 'folder', depth: 0, selectable: true, reason: null },
    ]);
    // Read-only: listing and permission checks, nothing else.
    expect(calls.every(call => call.url.pathname.endsWith(':testIamPermissions') || call.url.pathname === '/v1/billingAccounts')).toBe(true);
    expect(calls.every(call => call.quotaProject === null)).toBe(true);
  });

  test('billing accounts: open ones the account can link, one it cannot, a failed check, and a closed one', async () => {
    const { routes } = setup({
      billingAccounts: [
        { name: BILLING, displayName: 'My billing account', open: true },
        { name: 'billingAccounts/111111-222222-333333', displayName: 'Company billing', open: true },
        { name: 'billingAccounts/444444-555555-666666', displayName: 'Unknown', open: true },
        { name: 'billingAccounts/0000AA-0000AA-0000AA', displayName: 'Old account', open: false },
      ],
      billingPermissions: {
        'billingAccounts/111111-222222-333333': [],
        'billingAccounts/444444-555555-666666': new GcpApiError('backend error', 500, 'x'),
      },
    });
    const body = await (await routes.OPTIONS_GET(options())).json() as ProjectCreationOptions;
    expect(body.billingAccounts).toEqual([
      {
        name: 'billingAccounts/111111-222222-333333', displayName: 'Company billing', open: true, selectable: false,
        reason: "Your Google account doesn't have billing.resourceAssociate in Company billing.",
      },
      { name: BILLING, displayName: 'My billing account', open: true, selectable: true, reason: null },
      { name: 'billingAccounts/444444-555555-666666', displayName: 'Unknown', open: true, selectable: true, reason: null },
      {
        name: 'billingAccounts/0000AA-0000AA-0000AA', displayName: 'Old account', open: false, selectable: false,
        reason: 'This billing account is closed, so it cannot be used.',
      },
    ]);
  });

  test('when the billing accounts cannot be listed it says so and still answers; a lost sign-in is 401', async () => {
    const denied = setup({ billingListError: new GcpApiError("Your Google account doesn't have billing.accounts.list.", 403, 'x') });
    const body = await (await denied.routes.OPTIONS_GET(options())).json() as ProjectCreationOptions;
    expect(body.billingAccounts).toEqual([]);
    expect(body.notes).toEqual(["Soldeck could not list your billing accounts: Your Google account doesn't have billing.accounts.list."]);

    const signedOut = setup({ billingListError: new SignInRequiredError() });
    const response = await signedOut.routes.OPTIONS_GET(options());
    expect(response.status).toBe(401);
    expect((await response.json()).code).toBe('sign_in_required');
  });
});

describe('POST /api/account/project-creation: what the server accepts', () => {
  test('JSON only, strictly validated, and nothing is sent to Google for a request it refuses', async () => {
    const { routes, calls } = setup();
    const form = new FormData();
    form.set('projectId', 'example-project');
    expect((await routes.POST(new Request(`${BASE}/api/account/project-creation`, { method: 'POST', body: form }))).status).toBe(415);
    expect((await routes.POST(post(JSON.stringify(request('example-project')), { 'Content-Type': 'text/plain' }))).status).toBe(415);
    expect((await routes.POST(post('{not json'))).status).toBe(400);

    const invalid: Array<[Record<string, unknown>, string]> = [
      [request('Example'), 'projectId'],
      [request('abc'), 'projectId'],
      [request('example-project-'), 'projectId'],
      [request('example-project', { displayName: 'abc' }), 'displayName'],
      [request('example-project', { displayName: 'Shop_prod' }), 'displayName'],
      [request('example-project', { parent: 'projects/1' }), 'parent'],
      [request('example-project', { billingAccount: 'my-billing' }), 'billingAccount'],
      [request('example-project', { defaultRegion: 'nowhere' }), 'defaultRegion'],
    ];
    for (const [body, field] of invalid) {
      const response = await routes.POST(post(body));
      expect(response.status).toBe(400);
      expect(response.headers.get('cache-control')).toContain('no-store');
      expect((await response.json()).field).toBe(field);
    }
    expect((await routes.POST(post({ ...request('example-project'), labels: { team: 'shop' } }))).status).toBe(400);
    expect(calls).toEqual([]);
    expect(await entriesFor('example-project')).toEqual([]);
  });

  test("a request from another site's page is refused before anything else", async () => {
    const { routes, calls } = setup();
    const response = await routes.POST(post(request('example-project'), { 'Content-Type': 'application/json', Origin: 'https://evil.example' }));
    expect(response.status).toBe(403);
    expect(calls).toEqual([]);
  });
});

describe('creating a project', () => {
  test('without billing: creates the project, adds it to Soldeck, checks access, and records it with the actor', async () => {
    const projectId = freshId();
    const { routes, calls, accounts } = setup({ looksUntilDone: 2 });
    const response = await routes.POST(post(request(projectId, { displayName: "Bob's shop!" })));
    expect(response.status).toBe(202);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const started = (await response.json() as { creation: ProjectCreationRun }).creation;
    expect(started).toMatchObject({
      projectId, displayName: "Bob's shop!", parent: null, parentName: 'No organisation', billing: 'none', status: 'running', step: 'creating',
    });

    await waitForProjectCreation(ACCOUNT, projectId);
    const done = (await (await routes.GET(get(`?id=${started.id}`))).json() as { creation: ProjectCreationRun }).creation;
    expect(done).toMatchObject({ status: 'succeeded', billing: 'none', error: null, note: null });

    // Google was asked to create the project once, with no parent, and then only for the operation.
    expect(calls.map(call => `${call.method} ${call.url.hostname}${call.url.pathname}`)).toEqual([
      'POST cloudresourcemanager.googleapis.com/v3/projects',
      'GET cloudresourcemanager.googleapis.com/v3/operations/cp.1234567890',
      'GET cloudresourcemanager.googleapis.com/v3/operations/cp.1234567890',
    ]);
    expect(calls[0]!.body).toEqual({ projectId, displayName: "Bob's shop!" });
    expect(calls.every(call => call.quotaProject === null)).toBe(true);

    // The Cloud Target exists, with a name Soldeck accepts and the chosen region, and its check is queued.
    const target = await targetFor(projectId);
    expect(target).toMatchObject({ projectId, displayName: 'Bob s shop', defaultRegion: 'europe-west1', status: 'verifying' });
    expect(done.cloudTargetId).toBe(target!.id);
    // Access for the new project was asked for and stored.
    expect(accounts.checks).toEqual([projectId]);
    expect((await readCachedProjectAccess(harness.pool, ACCOUNT, projectId))?.level).toBe('full');

    // Activity: "Create project", the project's name, succeeded, started by the signed-in account.
    const entries = await entriesFor(projectId);
    const created = entries.filter(entry => entry.action === 'project_created');
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ actor: ACCOUNT, outcome: 'succeeded', cloudTargetId: target!.id });
    expect(created[0]!.details).toEqual({
      projectId, name: "Bob's shop!", parent: null, billingAccount: null, billingLinked: false,
      startedBy: { kind: 'operator', name: ACCOUNT },
    });
    const event = activityEventFromEntries(created);
    expect(event).toMatchObject({ title: 'Create project', subject: "Bob's shop!", statusLabel: 'Succeeded', category: 'infrastructure' });
    expect(startedByLabel(event.startedBy, ACCOUNT)).toBe('Started by you');
    // Besides that entry: the same two entries as choosing an existing project (add it, queue its read-only check).
    const all = await auditLogExplorer(harness.pool, DEFAULT_ORGANIZATION_ID).query({ cloudTargetId: target!.id, limit: 100 });
    expect(all.entries.map(entry => entry.action).sort()).toEqual(['project_created', 'registered', 'verification_requested']);
  });

  test('with a parent and a billing account: sends the parent, links billing after the project exists', async () => {
    const projectId = freshId();
    const { routes, calls } = setup({ billingAccounts: [{ name: BILLING, displayName: 'My billing account', open: true }] }, {
      hierarchy: { organizations: [{ name: ORGANIZATION, displayName: 'example.com' }] },
    });
    await routes.OPTIONS_GET(options());
    calls.length = 0;
    const response = await routes.POST(post(request(projectId, { parent: ORGANIZATION, billingAccount: BILLING, defaultRegion: 'us-central1' })));
    expect(response.status).toBe(202);
    expect((await response.json()).creation).toMatchObject({
      parentName: 'example.com', billingAccountName: 'My billing account', billing: 'pending',
    });
    await waitForProjectCreation(ACCOUNT, projectId);

    expect(calls.map(call => `${call.method} ${call.url.hostname}${call.url.pathname}`)).toEqual([
      'POST cloudresourcemanager.googleapis.com/v3/projects',
      'GET cloudresourcemanager.googleapis.com/v3/operations/cp.1234567890',
      `PUT cloudbilling.googleapis.com/v1/projects/${projectId}/billingInfo`,
    ]);
    expect(calls[0]!.body).toEqual({ projectId, displayName: 'Example project', parent: ORGANIZATION });
    expect(calls[2]!.body).toEqual({ billingAccountName: BILLING });

    const creation = (await (await routes.GET(get())).json() as { creation: ProjectCreationRun }).creation;
    expect(creation).toMatchObject({ projectId, status: 'succeeded', billing: 'linked', billingReason: null });
    expect(await targetFor(projectId)).toMatchObject({ defaultRegion: 'us-central1' });
    const [entry] = (await entriesFor(projectId)).filter(item => item.action === 'project_created');
    expect(entry).toMatchObject({ actor: ACCOUNT, outcome: 'succeeded' });
    expect(entry!.details).toMatchObject({ parent: ORGANIZATION, billingAccount: BILLING, billingLinked: true });
    expect(entry!.details).not.toHaveProperty('reason');
  });

  test('creates no bucket and turns no API on', async () => {
    const projectId = freshId();
    const { routes, calls } = setup({ billingAccounts: [{ name: BILLING, displayName: 'My billing account', open: true }] }, {
      hierarchy: { organizations: [{ name: ORGANIZATION, displayName: 'example.com' }] },
    });
    await routes.OPTIONS_GET(options());
    await routes.POST(post(request(projectId, { parent: ORGANIZATION, billingAccount: BILLING })));
    await waitForProjectCreation(ACCOUNT, projectId);

    expect(forbiddenCalls(calls)).toEqual([]);
    // Every request, by host and kind: Resource Manager and Cloud Billing only.
    const hosts = new Set(calls.map(call => call.url.hostname));
    expect([...hosts].sort()).toEqual(['cloudbilling.googleapis.com', 'cloudresourcemanager.googleapis.com']);
    const changes = calls.filter(call => call.method !== 'GET' && !call.url.pathname.endsWith(':testIamPermissions'));
    expect(changes.map(call => `${call.method} ${call.url.pathname}`)).toEqual([
      'POST /v3/projects', `PUT /v1/projects/${projectId}/billingInfo`,
    ]);
    // Soldeck records no records bucket for the new project and starts no change in it.
    const target = await targetFor(projectId);
    const operations = await harness.pool.query('SELECT 1 FROM operations WHERE cloud_target_id = $1', [target!.id]);
    expect(operations.rowCount).toBe(0);
    const all = await auditLogExplorer(harness.pool, DEFAULT_ORGANIZATION_ID).query({ cloudTargetId: target!.id, limit: 100 });
    expect(all.entries.map(entry => entry.action).sort()).toEqual(['project_created', 'registered', 'verification_requested']);
  });

  test('billing link refused after creation: the project stays, is added to Soldeck, and Activity says why', async () => {
    const projectId = freshId();
    const { routes } = setup({
      billingError: new GcpApiError("Your Google account doesn't have billing.resourceAssociate on billingAccounts/012345-6789AB-CDEF01.", 403, 'x'),
    });
    expect((await routes.POST(post(request(projectId, { billingAccount: BILLING })))).status).toBe(202);
    await waitForProjectCreation(ACCOUNT, projectId);
    const creation = (await (await routes.GET(get())).json() as { creation: ProjectCreationRun }).creation;
    expect(creation).toMatchObject({
      status: 'succeeded', billing: 'not_linked', error: null,
      billingReason: "Your Google account doesn't have billing.resourceAssociate on billingAccounts/012345-6789AB-CDEF01.",
    });
    const target = await targetFor(projectId);
    expect(creation.cloudTargetId).toBe(target!.id);
    const [entry] = (await entriesFor(projectId)).filter(item => item.action === 'project_created');
    expect(entry).toMatchObject({ actor: ACCOUNT, outcome: 'partial', cloudTargetId: target!.id });
    expect(entry!.details).toMatchObject({
      billingAccount: BILLING, billingLinked: false,
      reason: "Your Google account doesn't have billing.resourceAssociate on billingAccounts/012345-6789AB-CDEF01.",
    });
    expect(activityEventFromEntries([entry!])).toMatchObject({ title: 'Create project', statusLabel: 'Partial' });
  });

  test('a new project that does not answer the access check yet is not reported as "no access"', async () => {
    const projectId = freshId();
    const { routes, accounts } = setup({}, { accessAttempts: 3 });
    // Google has not finished setting the project up: the permission check answers nothing.
    accounts.grantedByProject.set(projectId, []);
    await routes.POST(post(request(projectId)));
    await waitForProjectCreation(ACCOUNT, projectId);
    expect(accounts.checks).toEqual([projectId, projectId, projectId]);
    const access = await readCachedProjectAccess(harness.pool, ACCOUNT, projectId);
    // Stored as "not known yet": nothing is disabled, and it is asked again in a minute.
    expect(access?.error).toBe(NEW_PROJECT_ACCESS_PENDING);
    const creation = (await (await routes.GET(get())).json() as { creation: ProjectCreationRun }).creation;
    expect(creation).toMatchObject({ status: 'succeeded', error: null, note: null });
  });

  test('the discovery list shows the new project at once, even before Google lists it', async () => {
    const projectId = freshId();
    const { routes, accounts, deps } = setup({}, { hierarchy: { organizations: [{ name: ORGANIZATION, displayName: 'example.com' }] } });
    const discovery = accountDiscoveryRoutes(async () => ({
      pool: harness.pool, accounts,
      listTargets: async () => (await harness.targets.list({ readOnly: true }))
        .map(target => ({ id: target.id, projectId: target.projectId, displayName: target.displayName, status: target.status })),
    }));
    // The list is cached before the project exists.
    const before = await (await discovery.GET(new Request(`${BASE}/api/account/discovery`))).json() as AccountDiscovery;
    expect(before.projects.some(project => project.projectId === projectId)).toBe(false);

    await routes.POST(post(request(projectId, { parent: ORGANIZATION })));
    await waitForProjectCreation(ACCOUNT, projectId);
    const after = await (await discovery.GET(new Request(`${BASE}/api/account/discovery`))).json() as AccountDiscovery;
    const listed = after.projects.find(project => project.projectId === projectId);
    // Google's search (the fake hierarchy) still does not list it: it is shown anyway, in its place, not as missing.
    expect(listed).toMatchObject({ displayName: 'Example project', parent: ORGANIZATION, managed: { cloudTargetId: (await targetFor(projectId))!.id } });
    expect(listed?.missing).toBeUndefined();
    expect(listed?.access?.level).toBe('full');
    void deps;
  });
});

describe('one creation per project ID', () => {
  test('a double click (two POSTs at once) and a repeated POST create the project once', async () => {
    const projectId = freshId();
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    const { routes, calls } = setup({ gate });
    const [first, second] = await Promise.all([routes.POST(post(request(projectId))), routes.POST(post(request(projectId)))]);
    expect([first.status, second.status].sort()).toEqual([200, 202]);
    const runs = await Promise.all([first.json(), second.json()]) as Array<{ creation: ProjectCreationRun }>;
    expect(runs[0]!.creation.id).toBe(runs[1]!.creation.id);

    // A reload or a second tab sees the running creation.
    const current = (await (await routes.GET(get())).json() as { creation: ProjectCreationRun }).creation;
    expect(current).toMatchObject({ id: runs[0]!.creation.id, status: 'running', step: 'creating' });
    const third = await routes.POST(post(request(projectId)));
    expect(third.status).toBe(200);

    open();
    await waitForProjectCreation(ACCOUNT, projectId);
    // Once it is done, the same request still answers the finished creation and asks Google nothing.
    const fourth = await routes.POST(post(request(projectId, { displayName: 'Another name' })));
    expect(fourth.status).toBe(200);
    expect((await fourth.json()).creation).toMatchObject({ id: runs[0]!.creation.id, status: 'succeeded', displayName: 'Example project' });

    expect(calls.filter(call => call.method === 'POST' && call.url.pathname === '/v3/projects')).toHaveLength(1);
    expect((await entriesFor(projectId)).filter(entry => entry.action === 'project_created')).toHaveLength(1);
    expect((await harness.targets.list({ readOnly: true })).filter(target => target.projectId === projectId)).toHaveLength(1);
  });

  test('GET ?id= answers 404 for an unknown or malformed id', async () => {
    const { routes } = setup();
    expect((await routes.GET(get('?id=00000000-0000-4000-8000-000000000000'))).status).toBe(404);
    expect((await routes.GET(get('?id=nope'))).status).toBe(404);
    expect(await (await routes.GET(get())).json()).toEqual({ creation: null });
  });
});

describe('when Google refuses', () => {
  async function refusedAtOnce(script: GoogleScript, overrides: Record<string, unknown> = {}) {
    const projectId = freshId('refused');
    const context = setup(script);
    const response = await context.routes.POST(post(request(projectId, overrides)));
    const body = await response.json() as { error: string; code: string; kind?: string; field?: string; creation?: ProjectCreationRun };
    const entries = (await entriesFor(projectId)).filter(entry => entry.action === 'project_created');
    return { ...context, projectId, response, body, entries };
  }

  test('ID taken (409, and the 400 "already in use" variant): a clear message on the ID field, nothing added', async () => {
    for (const createError of [
      new GcpApiError('Requested entity already exists', 409, 'x'),
      new GcpApiError('Project ID is already in use by another project.', 400, 'x'),
    ]) {
      const { response, body, entries, projectId, calls } = await refusedAtOnce({ createError });
      expect(response.status).toBe(409);
      expect(body).toMatchObject({ error: PROJECT_ID_TAKEN_MESSAGE, code: 'project_id_taken', field: 'projectId' });
      expect(await targetFor(projectId)).toBeNull();
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ actor: ACCOUNT, outcome: 'refused', cloudTargetId: null });
      expect(entries[0]!.details).toMatchObject({ projectId, name: 'Example project', reason: PROJECT_ID_TAKEN_MESSAGE });
      expect(activityEventFromEntries(entries)).toMatchObject({ title: 'Create project', subject: 'Example project', statusLabel: 'Refused' });
      // Nothing after the refusal except a read to see whether the ID is the account's own project.
      expect(calls.map(call => call.method)).toEqual(['POST', 'GET']);
    }
  });

  test('ID taken by a project of the same account says so', async () => {
    const projectId = freshId('owned');
    const { routes } = setup({ createError: new GcpApiError('Requested entity already exists', 409, 'x'), ownProjects: [projectId] });
    const response = await routes.POST(post(request(projectId)));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: PROJECT_ID_OWNED_MESSAGE, code: 'project_id_taken', field: 'projectId' });
  });

  test("permission denied on the parent on the first call: 403 gcp_permission_denied with Google's reason", async () => {
    const reason = "Your Google account doesn't have resourcemanager.projects.create on organizations/123456789012.";
    const { response, body, entries, projectId } = await refusedAtOnce({ createError: new GcpApiError(reason, 403, 'x') }, { parent: ORGANIZATION });
    expect(response.status).toBe(403);
    expect(body).toMatchObject({ error: reason, code: 'gcp_permission_denied', kind: 'permission', field: 'parent' });
    expect(await targetFor(projectId)).toBeNull();
    expect(entries.map(entry => [entry.actor, entry.outcome, entry.details.reason])).toEqual([[ACCOUNT, 'refused', reason]]);
  });

  test('an invalid ID or name that only Google knows about, and an organisation policy', async () => {
    const invalid = await refusedAtOnce({ createError: new GcpApiError('project_id is reserved', 400, 'x') });
    expect(invalid.response.status).toBe(400);
    expect(invalid.body).toMatchObject({
      error: 'Google did not accept this project. Google said: project_id is reserved.', code: 'project_creation_refused', field: 'projectId',
    });
    const policy = await refusedAtOnce({
      createError: new GcpApiError('An organization policy (constraints/resourcemanager.allowedProjectParents) does not allow this.', 400, 'x'),
    });
    expect(policy.response.status).toBe(403);
    expect(policy.body).toMatchObject({
      error: 'An organization policy (constraints/resourcemanager.allowedProjectParents) does not allow this.', kind: 'org_policy',
    });
  });

  test('sign-in expired: 401 sign_in_required, nothing recorded, and the same ID can be tried again', async () => {
    const { response, body, entries, projectId, routes } = await refusedAtOnce({ createError: new SignInRequiredError() });
    expect(response.status).toBe(401);
    expect(body.code).toBe('sign_in_required');
    expect(entries).toEqual([]);
    expect(await targetFor(projectId)).toBeNull();
    // The refusal was this request's answer: it is not offered to a reload as "the latest creation".
    expect(await (await routes.GET(get())).json()).toEqual({ creation: null });
  });

  test("quota refusal arriving in the operation's error: the run fails with Google's reason and nothing is added", async () => {
    const projectId = freshId('quota');
    const { routes, calls } = setup({
      operationError: { code: 8, message: 'The project cannot be created because you have exceeded your allotted project quota.' },
    });
    const response = await routes.POST(post(request(projectId, { billingAccount: BILLING })));
    // Google accepted the request; the refusal comes later.
    expect(response.status).toBe(202);
    await waitForProjectCreation(ACCOUNT, projectId);
    const creation = (await (await routes.GET(get())).json() as { creation: ProjectCreationRun }).creation;
    const reason = 'Google will not create another project for now: a project limit is reached. Google said: The project cannot be created because you have exceeded your allotted project quota.';
    expect(creation).toMatchObject({ status: 'failed', cloudTargetId: null, error: { kind: 'quota', message: reason, field: null } });
    // Billing is never linked for a project that was not created.
    expect(calls.some(call => call.method === 'PUT')).toBe(false);
    expect(await targetFor(projectId)).toBeNull();
    const entries = (await entriesFor(projectId)).filter(entry => entry.action === 'project_created');
    expect(entries.map(entry => [entry.actor, entry.outcome, entry.details.reason])).toEqual([[ACCOUNT, 'refused', reason]]);

    // A failed creation can be tried again with the same ID.
    const again = await routes.POST(post(request(projectId)));
    expect(again.status).toBe(202);
    await waitForProjectCreation(ACCOUNT, projectId);
  });

  test("ID taken arriving in the operation's error is reported on the ID field", async () => {
    const projectId = freshId('late');
    const { routes } = setup({ operationError: { code: 6, message: 'Requested entity already exists' } });
    expect((await routes.POST(post(request(projectId)))).status).toBe(202);
    await waitForProjectCreation(ACCOUNT, projectId);
    const creation = (await (await routes.GET(get())).json() as { creation: ProjectCreationRun }).creation;
    expect(creation).toMatchObject({ status: 'failed', error: { kind: 'id_taken', field: 'projectId', message: PROJECT_ID_TAKEN_MESSAGE } });
  });
});

/**
 * Round 21: the paths round 20 could not try against real Google Cloud (the live test created one
 * project with no organisation and no billing account). Same simulated Google as above.
 */
describe('with billing, under a folder, and refusals for quota and organisation policy', () => {
  const FOLDER = 'folders/234567890123';
  const hierarchy = {
    organizations: [{ name: ORGANIZATION, displayName: 'example.com' }],
    folders: [{ name: FOLDER, displayName: 'Team projects', parent: ORGANIZATION }],
  };
  const billingAccounts = [{ name: BILLING, displayName: 'My billing account', open: true }];
  const latest = async (routes: ReturnType<typeof setup>['routes']) =>
    (await (await routes.GET(get())).json() as { creation: ProjectCreationRun }).creation;
  const created = async (projectId: string) => (await entriesFor(projectId)).filter(entry => entry.action === 'project_created');

  test('in a folder with a billing account: the folder is the parent, billing is linked, and Activity records both', async () => {
    const projectId = freshId('folder');
    const { routes, calls } = setup({ billingAccounts }, { hierarchy });
    await routes.OPTIONS_GET(options());
    calls.length = 0;
    const response = await routes.POST(post(request(projectId, { parent: FOLDER, billingAccount: BILLING })));
    expect(response.status).toBe(202);
    expect((await response.json()).creation).toMatchObject({ parentName: 'Team projects', billingAccountName: 'My billing account' });
    await waitForProjectCreation(ACCOUNT, projectId);

    expect(calls[0]!.body).toEqual({ projectId, displayName: 'Example project', parent: FOLDER });
    expect(calls.at(-1)!.body).toEqual({ billingAccountName: BILLING });
    expect(calls.every(call => call.quotaProject === null)).toBe(true);
    expect(forbiddenCalls(calls)).toEqual([]);
    expect(await latest(routes)).toMatchObject({ projectId, status: 'succeeded', billing: 'linked', billingReason: null });
    const [entry] = await created(projectId);
    expect(entry).toMatchObject({ actor: ACCOUNT, outcome: 'succeeded' });
    expect(entry!.details).toMatchObject({ parent: FOLDER, billingAccount: BILLING, billingLinked: true });
  });

  test('the options offer the folder under its organisation, and refuse neither when the account may create there', async () => {
    const { routes } = setup({ billingAccounts, parents: { [FOLDER]: [] } }, { hierarchy });
    const body = await (await routes.OPTIONS_GET(options())).json() as ProjectCreationOptions;
    const text = JSON.stringify(body);
    expect(text).toContain(FOLDER);
    expect(text).toContain('Team projects');
    // The folder the account may not create in carries the reason; the organisation does not.
    expect(text).toContain(`Your Google account doesn't have resourcemanager.projects.create`);
  });

  test('project quota refused on the call itself: 429, nothing added, recorded as refused, and the same ID can be tried again', async () => {
    const projectId = freshId('quota-now');
    const message = 'Quota exceeded for quota metric \'Project creation requests\' and limit \'Project creation requests per day\'.';
    const { routes, calls } = setup({ createError: new GcpApiError(message, 429, 'x') });
    const response = await routes.POST(post(request(projectId, { billingAccount: BILLING })));
    const body = await response.json() as { error: string; code: string; kind?: string };
    expect(response.status).toBe(429);
    expect(body.kind).toBe('quota');
    expect(body.error).toContain('a project limit is reached');
    expect(body.error).toContain(message);
    expect(calls.some(call => call.method === 'PUT')).toBe(false);
    expect(await targetFor(projectId)).toBeNull();
    expect((await created(projectId)).map(entry => [entry.actor, entry.outcome])).toEqual([[ACCOUNT, 'refused']]);
    const again = setup();
    expect((await again.routes.POST(post(request(projectId)))).status).toBe(202);
    await waitForProjectCreation(ACCOUNT, projectId);
    expect(await targetFor(projectId)).not.toBeNull();
  });

  test("an organisation policy refusal arriving in the operation's error: nothing added, billing never linked", async () => {
    const projectId = freshId('policy-late');
    const message = 'Constraint constraints/resourcemanager.allowedProjectParents violated for folders/234567890123.';
    const { routes, calls } = setup({ billingAccounts, operationError: { code: 9, message } }, { hierarchy });
    expect((await routes.POST(post(request(projectId, { parent: FOLDER, billingAccount: BILLING })))).status).toBe(202);
    await waitForProjectCreation(ACCOUNT, projectId);
    const creation = await latest(routes);
    expect(creation).toMatchObject({ status: 'failed', cloudTargetId: null, error: { kind: 'org_policy' } });
    expect(creation.error!.message).toContain('constraints/resourcemanager.allowedProjectParents');
    expect(calls.some(call => call.method === 'PUT')).toBe(false);
    expect(await targetFor(projectId)).toBeNull();
    expect((await created(projectId)).map(entry => entry.outcome)).toEqual(['refused']);
  });

  test('billing refused after the project exists (a policy, a limit on the billing account, a closed account, no answer): the project stays without billing', async () => {
    const refusals: Array<[string, Error]> = [
      ['policy', new GcpApiError('Constraint constraints/billing.restrictAccountUsage violated: this billing account cannot be used here.', 400, 'x')],
      ['limit', new GcpApiError('Cloud billing quota exceeded: this billing account cannot be linked to more projects.', 400, 'x')],
      ['closed', new GcpApiError('The billing account is closed.', 400, 'x')],
      ['silent', new GcpApiError('backend error', 503, 'x')],
    ];
    for (const [name, billingError] of refusals) {
      const projectId = freshId(`billing-${name}`);
      const { routes } = setup({ billingAccounts, billingError }, { hierarchy });
      expect((await routes.POST(post(request(projectId, { parent: ORGANIZATION, billingAccount: BILLING })))).status).toBe(202);
      await waitForProjectCreation(ACCOUNT, projectId);
      const creation = await latest(routes);
      expect(creation, name).toMatchObject({ status: 'succeeded', billing: 'not_linked', error: null });
      expect(creation.billingReason, name).toBeTruthy();
      expect(creation.billingReason, name).not.toMatch(/backend error/);
      const target = await targetFor(projectId);
      expect(creation.cloudTargetId).toBe(target!.id);
      const [entry] = await created(projectId);
      expect(entry, name).toMatchObject({ actor: ACCOUNT, outcome: 'partial' });
      expect(entry!.details).toMatchObject({ parent: ORGANIZATION, billingAccount: BILLING, billingLinked: false });
    }
  });

  test('the sign-in is lost after the project exists: the project is added, billing is reported as not linked', async () => {
    const projectId = freshId('billing-signin');
    const { routes } = setup({ billingAccounts, billingError: new SignInRequiredError() });
    expect((await routes.POST(post(request(projectId, { billingAccount: BILLING })))).status).toBe(202);
    await waitForProjectCreation(ACCOUNT, projectId);
    const creation = await latest(routes);
    expect(creation).toMatchObject({ status: 'succeeded', billing: 'not_linked' });
    expect(creation.billingReason).toBeTruthy();
    expect(await targetFor(projectId)).not.toBeNull();
  });

  test('a place or a billing account that is not one is refused before anything is sent', async () => {
    for (const overrides of [
      { parent: 'projects/123' }, { parent: 'folders/abc' }, { parent: 'organizations/' },
      { billingAccount: 'billingAccounts/not-an-id' }, { billingAccount: '012345-6789AB-CDEF01' },
    ]) {
      const projectId = freshId('bad-place');
      const { routes, calls } = setup({ billingAccounts }, { hierarchy });
      const response = await routes.POST(post(request(projectId, overrides)));
      expect(response.status, JSON.stringify(overrides)).toBe(400);
      expect(calls.filter(call => call.method !== 'GET' && !call.url.pathname.endsWith(':testIamPermissions'))).toEqual([]);
      expect(await targetFor(projectId)).toBeNull();
    }
  });
});
