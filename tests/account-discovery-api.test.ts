import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, test, vi } from 'vitest';
import type { ActorContext } from '../packages/core/src/actor';
import {
  ALL_CHECKED_PERMISSIONS, summarizeProjectAccess, type GcpAccountHierarchy, type GcpProjectAccess,
} from '../packages/core/src/gcp-permissions';
import { FakeAccountAccessAdapter } from '../packages/core/src/fakes/gcp-permissions';
import { createDatabase, DEFAULT_ORGANIZATION_ID, migrate } from '../packages/db/src/index';
import { listProjectAccess, upsertProjectAccess } from '../packages/db/src/account-access';
import { SignInRequiredError } from '../packages/gcp/src/gcp-user-credentials';
import {
  accountDiscoveryRoutes, DISCOVERY_CONCURRENCY, noteCreatedProject, HIERARCHY_TTL_MS, resetAccountDiscovery, waitForDiscoveryCheck,
  type AccountDiscovery, type AccountDiscoveryDependencies, type ManagedTarget,
} from '../apps/web/src/account-discovery-api';
import { createTestDatabase, type TestDatabase } from './test-database';

const ACCOUNT = 'you@example.com';

let database: TestDatabase;
let pool: ReturnType<typeof createDatabase>;

beforeAll(async () => {
  const created = await createTestDatabase({ template: inject('soldeckTemplateDatabase') });
  database = created;
  pool = createDatabase(database.url);
  pool.options.max = 3;
  if (!created.migrated) await migrate(pool);
});

afterAll(async () => {
  try {
    await pool?.end();
  } finally {
    await database?.drop();
  }
});

beforeEach(async () => {
  resetAccountDiscovery();
  await pool.query('DELETE FROM account_project_access');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function personalHierarchy(count: number): GcpAccountHierarchy {
  return {
    account: ACCOUNT, organizations: [], folders: [], notes: [],
    projects: Array.from({ length: count }, (_, index) => ({
      projectId: `personal-${index + 1}`, projectNumber: String(1000 + index), displayName: `Personal ${index + 1}`, parent: null,
    })),
  };
}

/** A fake account that records how many checks ran at once. */
class CountingAccounts extends FakeAccountAccessAdapter {
  inFlight = 0;
  maxInFlight = 0;
  lists = 0;
  failWith: Error | null = null;
  override async listHierarchy() {
    this.lists++;
    return super.listHierarchy();
  }
  override async checkProject(projectId: string): Promise<GcpProjectAccess> {
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      await new Promise(resolve => setTimeout(resolve, 5));
      if (this.failWith) throw this.failWith;
      return await super.checkProject(projectId);
    } finally {
      this.inFlight--;
    }
  }
}

function setup(options: {
  hierarchy?: GcpAccountHierarchy;
  targets?: (actor: ActorContext) => ManagedTarget[];
  now?: () => number;
} = {}) {
  const accounts = new CountingAccounts();
  accounts.hierarchy = options.hierarchy ?? personalHierarchy(3);
  const listTargets = vi.fn(async (actor: ActorContext) => options.targets?.(actor) ?? []);
  const deps: AccountDiscoveryDependencies = { pool, accounts, listTargets, now: options.now };
  const routes = accountDiscoveryRoutes(async () => deps);
  return { accounts, listTargets, routes };
}

const BASE = 'http://127.0.0.1:3000';
const get = (query = '') => new Request(`${BASE}/api/account/discovery${query}`);
const post = (query = '') => new Request(`${BASE}/api/account/discovery/check${query}`, { method: 'POST' });

async function body(response: Response): Promise<AccountDiscovery> {
  return response.json() as Promise<AccountDiscovery>;
}

describe('GET /api/account/discovery', () => {
  test('a personal account: no organisation, every project listed, nothing checked yet', async () => {
    const { routes, accounts } = setup();
    const response = await routes.GET(get());
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const discovery = await body(response);
    expect(discovery.account).toBe(ACCOUNT);
    expect(discovery.noOrganization).toBe(true);
    expect(discovery.projects.map(project => project.projectId)).toEqual(['personal-1', 'personal-2', 'personal-3']);
    expect(discovery.projects.every(project => project.access === null && project.managed === null)).toBe(true);
    expect(discovery.summary).toMatchObject({ full: 0, partial: 0, readOnly: 0, unchecked: 3 });
    expect(discovery.check.running).toBe(false);
    // Reading never checks access.
    expect(accounts.checks).toEqual([]);
  });

  test('lists organisations and folders, and marks the projects Soldeck already manages', async () => {
    const { routes } = setup({
      hierarchy: {
        account: ACCOUNT,
        organizations: [{ name: 'organizations/1', displayName: 'example.com' }],
        folders: [{ name: 'folders/2', displayName: 'Shop', parent: 'organizations/1' }],
        projects: [
          { projectId: 'shop-prod', projectNumber: '1', displayName: 'Shop prod', parent: 'folders/2' },
          { projectId: 'sandbox', projectNumber: '2', displayName: 'Sandbox', parent: null },
        ],
        notes: ['Some folders could not be listed.'],
      },
      targets: () => [
        { id: 'target-1', projectId: 'shop-prod', displayName: 'Shop', status: 'healthy' },
        { id: 'target-2', projectId: 'gone-project', displayName: 'Gone', status: 'failed' },
      ],
    });
    const discovery = await body(await routes.GET(get()));
    expect(discovery.noOrganization).toBe(false);
    expect(discovery.folders).toHaveLength(1);
    expect(discovery.notes).toEqual(['Some folders could not be listed.']);
    const byId = Object.fromEntries(discovery.projects.map(project => [project.projectId, project]));
    expect(byId['shop-prod']!.managed).toEqual({ cloudTargetId: 'target-1', name: 'Shop', status: 'healthy' });
    expect(byId.sandbox!.managed).toBeNull();
    // A managed project Google no longer lists for this account still shows, marked missing.
    expect(byId['gone-project']).toMatchObject({ missing: true, managed: { cloudTargetId: 'target-2' } });
  });

  test('reuses the project list for a few minutes; ?refresh=1 lists again', async () => {
    let now = Date.parse('2026-12-06T10:00:00Z');
    const { routes, accounts } = setup({ now: () => now });
    await routes.GET(get());
    await routes.GET(get());
    expect(accounts.lists).toBe(1);
    await routes.GET(get('?refresh=1'));
    expect(accounts.lists).toBe(2);
    now += HIERARCHY_TTL_MS + 1;
    await routes.GET(get());
    expect(accounts.lists).toBe(3);
  });

  test('says so when Google cannot be asked: 401 when the sign-in ended, 503 otherwise', async () => {
    const { routes, accounts } = setup();
    accounts.listHierarchy = async () => { throw new SignInRequiredError(); };
    const ended = await routes.GET(get());
    expect(ended.status).toBe(401);
    expect((await ended.json()).code).toBe('sign_in_required');

    resetAccountDiscovery();
    accounts.listHierarchy = async () => { throw new Error('ECONNRESET'); };
    const failed = await routes.GET(get());
    expect(failed.status).toBe(503);
    expect((await failed.json()).error).toBe('Soldeck could not list your Google Cloud projects. Try again in a minute.');
  });
  test('a project the worker created while no browser followed it is listed in its place, not as missing', async () => {
    const { accounts } = setup();
    const noteCreatedProjects = vi.fn(async (actor: ActorContext) => {
      noteCreatedProject(actor.googleEmail ?? actor.actor, { projectId: 'made-by-worker', projectNumber: null, displayName: 'Made', parent: null });
    });
    const withNotes = accountDiscoveryRoutes(async () => ({ pool, accounts, listTargets: async () => [{ id: 'made-by-worker', projectId: 'made-by-worker', displayName: 'Made', status: 'verified' }], noteCreatedProjects }));
    const discovery = await body(await withNotes.GET(get()));
    expect(noteCreatedProjects).toHaveBeenCalledTimes(1);
    const made = discovery.projects.find(project => project.projectId === 'made-by-worker');
    expect(made).toBeDefined();
    expect(made?.missing).toBeUndefined();
  });
});

describe('POST /api/account/discovery/check', () => {
  test('checks every project a few at a time, stores each answer, and reports progress', async () => {
    const { routes, accounts } = setup({ hierarchy: personalHierarchy(10) });
    accounts.grantedByProject.set('personal-2', ['run.services.list', 'run.services.update']);
    accounts.grantedByProject.set('personal-3', ['resourcemanager.projects.get']);

    const started = await routes.POST(post());
    expect(started.status).toBe(202);
    const first = await body(started);
    expect(first.check).toMatchObject({ running: true, total: 10 });

    await waitForDiscoveryCheck(ACCOUNT);
    expect(accounts.checks.sort()).toEqual(Array.from({ length: 10 }, (_, index) => `personal-${index + 1}`).sort());
    expect(accounts.maxInFlight).toBeLessThanOrEqual(DISCOVERY_CONCURRENCY);
    expect(accounts.maxInFlight).toBeGreaterThan(1);

    const done = await body(await routes.GET(get()));
    expect(done.check).toMatchObject({ running: false, checked: 10, total: 10, error: null });
    expect(done.summary).toMatchObject({ full: 8, partial: 1, readOnly: 1, unchecked: 0 });
    expect(done.projects.find(project => project.projectId === 'personal-2')!.access!.level).toBe('partial');
    expect(await listProjectAccess(pool, ACCOUNT)).toHaveLength(10);
  });

  test('runs one pass at a time', async () => {
    const { routes, accounts } = setup({ hierarchy: personalHierarchy(6) });
    await Promise.all([routes.POST(post()), routes.POST(post()), routes.POST(post('?refresh=1'))]);
    await waitForDiscoveryCheck(ACCOUNT);
    expect(accounts.checks).toHaveLength(6);
  });

  test('skips fresh answers; ?refresh=1 checks everything again', async () => {
    const { routes, accounts } = setup({ hierarchy: personalHierarchy(3) });
    await upsertProjectAccess(pool, summarizeProjectAccess('personal-1', ALL_CHECKED_PERMISSIONS, ACCOUNT));
    await upsertProjectAccess(pool, summarizeProjectAccess('personal-2', ALL_CHECKED_PERMISSIONS, ACCOUNT, '2020-01-01T00:00:00.000Z'));

    await routes.POST(post());
    await waitForDiscoveryCheck(ACCOUNT);
    // personal-1 is fresh; personal-2 is older than 15 minutes; personal-3 was never checked.
    expect(accounts.checks.sort()).toEqual(['personal-2', 'personal-3']);

    accounts.checks.length = 0;
    await routes.POST(post());
    await waitForDiscoveryCheck(ACCOUNT);
    expect(accounts.checks).toEqual([]);

    await routes.POST(post('?refresh=1'));
    await waitForDiscoveryCheck(ACCOUNT);
    expect(accounts.checks.sort()).toEqual(['personal-1', 'personal-2', 'personal-3']);
  });

  test('a pass that loses the sign-in stops with a plain sentence', async () => {
    const { routes, accounts } = setup({ hierarchy: personalHierarchy(2) });
    accounts.failWith = new SignInRequiredError();
    await routes.POST(post());
    await waitForDiscoveryCheck(ACCOUNT);
    const discovery = await body(await routes.GET(get()));
    expect(discovery.check).toMatchObject({ running: false, error: 'Your Google sign-in changed while Soldeck was checking. Sign in again.' });
  });

  test('changes nothing in Google Cloud: only listing and permission checks are used', async () => {
    const { accounts } = setup({ hierarchy: personalHierarchy(2) });
    const used = new Set<string>();
    const port = new Proxy(accounts, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (typeof value === 'function') used.add(String(property));
        return value;
      },
    });
    const watched = accountDiscoveryRoutes(async () => ({ pool, accounts: port, listTargets: async () => [] }));
    await watched.POST(post('?refresh=1'));
    await waitForDiscoveryCheck(ACCOUNT);
    expect([...used].sort()).toEqual(['checkProject', 'listHierarchy']);
  });
});

describe('which projects are listed', () => {
  const shared: GcpAccountHierarchy = {
    account: ACCOUNT, organizations: [], folders: [], notes: [],
    projects: [
      { projectId: 'org-a-secret-proj', projectNumber: '1', displayName: 'Org A Confidential', parent: null },
      { projectId: 'org-b-only-proj', projectNumber: '2', displayName: 'Org B Workspace', parent: null },
      { projectId: 'unrelated-shared-proj', projectNumber: '3', displayName: 'Unrelated Shared', parent: null },
    ],
  };
  test('every project the Google account can see, whether Soldeck manages it or not', async () => {
    // The removed project allowlist setting changes nothing, whatever it holds.
    vi.stubEnv('SOLDECK_ORG_ALLOWED_PROJECTS', JSON.stringify({ [DEFAULT_ORGANIZATION_ID]: ['org-a-secret-proj'] }));
    const targets = (): ManagedTarget[] => [{ id: 'target-a', projectId: 'org-a-secret-proj', displayName: 'Org A Project', status: 'healthy' }];
    const { routes, accounts } = setup({ hierarchy: shared, targets });
    const discovery = await body(await routes.GET(get()));
    expect(discovery.projects.map(project => project.projectId)).toEqual(['org-a-secret-proj', 'org-b-only-proj', 'unrelated-shared-proj']);
    expect(discovery.projects.map(project => project.managed?.cloudTargetId ?? null)).toEqual(['target-a', null, null]);

    vi.stubEnv('SOLDECK_ORG_ALLOWED_PROJECTS', '{"not-a-uuid":["bad"]}');
    expect((await routes.POST(post())).status).toBe(202);
    await waitForDiscoveryCheck(ACCOUNT);
    expect([...accounts.checks].sort()).toEqual(['org-a-secret-proj', 'org-b-only-proj', 'unrelated-shared-proj']);
  });
});
