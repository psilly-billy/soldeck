import { describe, expect, it } from 'vitest';
import {
  ALL_CHECKED_PERMISSIONS, GCP_CAPABILITIES, summarizeProjectAccess, TEST_IAM_PERMISSIONS_BATCH, TERMS_NOT_ACCEPTED_MESSAGE,
  type GcpProjectAccess,
} from '../packages/core/src/index';
import { checkProjects, GcpAccountAccessAdapter } from '../packages/gcp/src/gcp-account-access';
import { GcpApiError } from '../packages/gcp/src/gcp-api-error';
import { SignInRequiredError } from '../packages/gcp/src/gcp-user-credentials';

interface Call { projectId: string | null; url: URL; method: string; body?: { permissions: string[] } }

/** A fake of the token provider's two methods. `answer` returns the JSON for a call or throws. */
function fakeTokens(answer: (call: Call) => unknown, account: string | null = 'you@example.com') {
  const calls: Call[] = [];
  return {
    calls,
    tokens: {
      async signedInAccount() { return account; },
      async requestJson<T>(projectId: string | null, url: string, init: RequestInit = {}): Promise<T> {
        const call: Call = { projectId, url: new URL(url), method: init.method ?? 'GET', ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) };
        calls.push(call);
        return answer(call) as T;
      },
    },
  };
}

const forbidden = (message: string) => new GcpApiError(message, 403, 'x');

describe('listHierarchy', () => {
  it('with an organisation: organisations, folders and every active project, all pages, sorted', async () => {
    const { tokens, calls } = fakeTokens(({ url }) => {
      if (url.pathname === '/v3/organizations:search') return { organizations: [{ name: 'organizations/1', displayName: 'example.com', state: 'ACTIVE' }] };
      if (url.pathname === '/v3/folders:search') return { folders: [{ name: 'folders/2', displayName: 'Team', parent: 'organizations/1' }] };
      if (url.pathname === '/v3/projects:search') {
        return url.searchParams.get('pageToken') === 'p2'
          ? { projects: [{ name: 'projects/3', projectId: 'alpha-1', displayName: 'Alpha', parent: 'folders/2', state: 'ACTIVE' }] }
          : { projects: [
            { name: 'projects/4', projectId: 'zulu-1', displayName: 'Zulu', parent: 'organizations/1' },
            { name: 'projects/5', projectId: 'gone-1', displayName: 'Gone', state: 'DELETE_REQUESTED' },
          ], nextPageToken: 'p2' };
      }
      throw new Error(`unexpected ${url}`);
    });
    const result = await new GcpAccountAccessAdapter({ tokens }).listHierarchy();
    expect(result).toEqual({
      account: 'you@example.com',
      organizations: [{ name: 'organizations/1', displayName: 'example.com' }],
      folders: [{ name: 'folders/2', displayName: 'Team', parent: 'organizations/1' }],
      projects: [
        { projectId: 'alpha-1', projectNumber: '3', displayName: 'Alpha', parent: 'folders/2' },
        { projectId: 'zulu-1', projectNumber: '4', displayName: 'Zulu', parent: 'organizations/1' },
      ],
      notes: [],
    });
    // Read-only, no quota project, the documented page size and the active filter.
    expect(calls.every(call => call.method === 'GET' && call.projectId === null)).toBe(true);
    expect(calls.every(call => call.url.searchParams.get('pageSize') === '500')).toBe(true);
    expect(calls.find(call => call.url.pathname === '/v3/projects:search')!.url.searchParams.get('query')).toBe('state:ACTIVE');
  });

  it('without an organisation (a personal account): projects with no parent, and no note', async () => {
    const { tokens } = fakeTokens(({ url }) => {
      if (url.pathname === '/v3/projects:search') return { projects: [{ name: 'projects/9', projectId: 'mine-1', displayName: 'Mine' }] };
      return {};
    });
    const result = await new GcpAccountAccessAdapter({ tokens }).listHierarchy();
    expect(result).toMatchObject({ organizations: [], folders: [], notes: [],
      projects: [{ projectId: 'mine-1', projectNumber: '9', displayName: 'Mine', parent: null }] });
  });

  it('a part Google refuses becomes a plain note; the rest still loads', async () => {
    const { tokens } = fakeTokens(({ url }) => {
      if (url.pathname === '/v3/folders:search') throw forbidden("Your Google account doesn't have resourcemanager.folders.list.");
      if (url.pathname === '/v3/projects:search') return { projects: [{ name: 'projects/9', projectId: 'mine-1' }] };
      return {};
    });
    const result = await new GcpAccountAccessAdapter({ tokens }).listHierarchy();
    expect(result.projects).toHaveLength(1);
    expect(result.notes).toEqual(["Soldeck could not list your folders: Your Google account doesn't have resourcemanager.folders.list."]);
  });

  it('a brand-new Google Cloud user (terms not accepted): no projects, and a plain note instead of an error', async () => {
    const { tokens } = fakeTokens(({ url }) => {
      if (url.pathname === '/v3/projects:search') throw new GcpApiError('Callers must accept Terms of Service', 400, 'x');
      return {};
    });
    const result = await new GcpAccountAccessAdapter({ tokens }).listHierarchy();
    expect(result).toMatchObject({ organizations: [], folders: [], projects: [] });
    expect(result.notes).toEqual([`Soldeck could not list your projects: ${TERMS_NOT_ACCEPTED_MESSAGE}`]);
  });

  it('a sign-in problem is not hidden in a note', async () => {
    const { tokens } = fakeTokens(() => { throw new SignInRequiredError(); }, null);
    await expect(new GcpAccountAccessAdapter({ tokens }).listHierarchy()).rejects.toBeInstanceOf(SignInRequiredError);
  });

  it('a read Google answers "slow down" is tried again by the token provider, not here', async () => {
    let attempts = 0;
    const fetchImpl = async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname !== '/v3/projects:search') return Response.json({});
      attempts += 1;
      // Google's answer to a used-up per-minute read quota.
      if (attempts < 3) return Response.json({ error: { code: 429, message: 'Quota exceeded for quota metric', status: 'RESOURCE_EXHAUSTED' } }, { status: 429 });
      return Response.json({ projects: [{ name: 'projects/1', projectId: 'p-1' }] });
    };
    const waits: number[] = [];
    const adapter = new GcpAccountAccessAdapter({ fetchImpl, accessToken: 'token', account: 'you@example.com',
      readRetry: { sleep: async (ms: number) => { waits.push(ms); } } });
    expect((await adapter.listHierarchy()).projects).toHaveLength(1);
    expect(waits).toEqual([2_000, 5_000]);
  });
});

describe('checkProject', () => {
  it('asks testIamPermissions for the whole catalog in batches of at most 100', async () => {
    const granted = new Set(['resourcemanager.projects.get', 'run.services.list', 'run.services.create']);
    const { tokens, calls } = fakeTokens(({ body }) => ({ permissions: body!.permissions.filter(p => granted.has(p)) }));
    const adapter = new GcpAccountAccessAdapter({ tokens, permissionBatchSize: 10 });
    const access = await adapter.checkProject('my-proj');
    expect(calls).toHaveLength(Math.ceil(ALL_CHECKED_PERMISSIONS.length / 10));
    expect(calls.flatMap(call => call.body!.permissions)).toEqual([...ALL_CHECKED_PERMISSIONS]);
    expect(calls.every(call => call.method === 'POST' && call.url.pathname === '/v1/projects/my-proj:testIamPermissions')).toBe(true);
    expect(access).toMatchObject({ projectId: 'my-proj', account: 'you@example.com', granted: ALL_CHECKED_PERMISSIONS.filter(p => granted.has(p)) });
    expect(access.level).toBe('partial');

    const { tokens: one, calls: oneCall } = fakeTokens(() => ({ permissions: [] }));
    await new GcpAccountAccessAdapter({ tokens: one, permissionBatchSize: 1000 }).checkProject('my-proj');
    expect(oneCall).toHaveLength(Math.ceil(ALL_CHECKED_PERMISSIONS.length / TEST_IAM_PERMISSIONS_BATCH));
  });

  it('reads Billing from the cost permission, not from merely seeing the project', async () => {
    const billing = (granted: string[]) => summarizeProjectAccess('p', granted, 'you@example.com').capabilities.find(entry => entry.id === 'billing')!.level;
    expect(GCP_CAPABILITIES.billing.view).toEqual(['billing.resourceCosts.get']);
    expect(billing(['resourcemanager.projects.get'])).toBe('none');
    expect(billing(['resourcemanager.projects.get', 'billing.resourceCosts.get'])).toBe('full');
    // The project itself is still asked about, and seeing it alone is "read only", not "nothing".
    expect(ALL_CHECKED_PERMISSIONS).toContain('resourcemanager.projects.get');
    expect(summarizeProjectAccess('p', ['resourcemanager.projects.get'], 'you@example.com').level).toBe('read_only');
    expect(summarizeProjectAccess('p', [], 'you@example.com').level).toBe('none');
  });

  it('never throws: an unreadable project carries a plain error', async () => {
    const { tokens } = fakeTokens(() => { throw new GcpApiError('upstream', 503, 'x'); });
    const access = await new GcpAccountAccessAdapter({ tokens }).checkProject('my-proj');
    expect(access).toMatchObject({ projectId: 'my-proj', granted: [], level: 'none', error: 'Google Cloud did not answer. Try again in a minute.' });
  });
});

describe('checkProjects', () => {
  it('checks a few at a time, keeps input order and reports each answer as it arrives', async () => {
    let inFlight = 0;
    let peak = 0;
    const seen: string[] = [];
    const port = {
      async checkProject(projectId: string): Promise<GcpProjectAccess> {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise(resolve => setTimeout(resolve, projectId === 'p0' ? 20 : 2));
        inFlight -= 1;
        return { projectId, account: null, checkedAt: '', granted: [], capabilities: [], level: 'none' };
      },
    };
    const ids = Array.from({ length: 9 }, (_, index) => `p${index}`);
    const results = await checkProjects(port, ids, { concurrency: 3, onResult: access => seen.push(access.projectId) });
    expect(results.map(result => result.projectId)).toEqual(ids);
    expect(peak).toBe(3);
    expect(seen).toHaveLength(9);
    expect(seen[0]).not.toBe('p0');
  });

  it('stops when cancelled', async () => {
    const controller = new AbortController();
    let checked = 0;
    const port = { async checkProject(): Promise<GcpProjectAccess> {
      checked += 1;
      controller.abort(new Error('closed'));
      return { projectId: 'x', account: null, checkedAt: '', granted: [], capabilities: [], level: 'none' };
    } };
    await expect(checkProjects(port, ['a', 'b', 'c', 'd'], { concurrency: 1, signal: controller.signal })).rejects.toThrow('closed');
    expect(checked).toBe(1);
  });
});
