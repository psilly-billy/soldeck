import { randomUUID } from 'node:crypto';
import { describe, expect, it, test } from 'vitest';
import {
  InvalidManagedResource, parseServiceSpec, withKeptDomains, type OpenTofuEnvironment, type PlannedResource,
} from '../packages/core/src/managed-resources';
import {
  CDN_AND_FIREWALL, CDN_CLEAR_NOT_CACHED, CDN_CLEAR_PERMISSION, CDN_CLEAR_RATE_LIMITED, CDN_DEFAULT_LIFETIME, CDN_KEEPS_DOMAIN,
  CDN_KEEPS_PUBLIC, CDN_NEEDS_DOMAIN, CDN_NEEDS_PUBLIC, CDN_PLAN_LABEL, CDN_WITH_FIREWALL, FIREWALL_WITH_CDN, cdnVariable,
  cdnWordsFromBackend, parseServiceCdn, withKeptCdn, type ServiceCdn,
} from '../packages/core/src/service-cdn';
import { withKeptFirewall, type ServiceFirewall } from '../packages/core/src/service-firewall';
import { LoadBalancerError } from '../packages/core/src/load-balancer-domains';
import { ALL_CHECKED_PERMISSIONS } from '../packages/core/src/gcp-permissions';
import { environmentRecordsFieldPaths } from '../packages/core/src/project-records';
import { CDN_BY_USE, describePlanCosts, estimateResourceCost, isUnpriced } from '../packages/core/src/cost-estimate';
import { GLOBAL_PRICES } from '../packages/core/src/gcp-prices';
import { SETTING_WORDS } from '../packages/core/src/setting-change-words';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { fakeSettingLines } from '../packages/core/src/fakes/plan-setting-lines';
import { buildOpenTofuVariables } from '../apps/worker/src/opentofu-variables';
import { describePlannedSettings, plannedSettingsByAddress, type PlanResourceChange } from '../apps/worker/src/plan-setting-changes';
import { describeOutsideChanges, withoutOwnFirewallDrift } from '../apps/worker/src/outside-changes';
import { planNameMap } from '../apps/worker/src/plan-names';
import { moduleFiles } from '../packages/gcp/src/structural-plan-bundle';
import { GcpLoadBalancerAdapter, loadBalancerUrlMapName } from '../packages/gcp/src/gcp-load-balancer';
import { FakeLoadBalancerAdapter } from '../packages/gcp/src/fakes/gcp-load-balancer';
import { applications, DEFAULT_ORGANIZATION_ID, managedResources, runStructuralWorker } from '../packages/db/src';
import { clearServiceCache } from '../packages/db/src/service-cache-clear';
import { createCacheClearHandlers } from '../apps/web/src/load-balancer-api';
import { checkProposal } from '../apps/web/src/agent/proposal-settings';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

// Caching on a service's domains: Cloud CDN on its backend of the environment's load balancer
// (infra/opentofu/serverless-core/cdn.tf), and clearing what Google cached.

const site = {
  name: 'shop-web', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, ingress: 'public',
  allowUnauthenticated: true, computeDriver: 'cloud_run', domains: ['www.example.com'],
} as const;
const files: ServiceCdn = { cache: 'static' };
const blockRange: ServiceFirewall = { rules: [{ action: 'block', match: 'ip', ranges: ['198.51.100.0/24'] }], otherwise: 'allow' };

const environment: OpenTofuEnvironment = {
  organizationId: 'org-1', environmentId: 'env-1', projectId: 'example-project', region: 'us-central1',
  changeId: 'change-1', resourceId: 'web',
};
const web = (cdn?: unknown, extra: object = {}): PlannedResource => ({
  id: 'web', resourceType: 'service', spec: parseServiceSpec({ ...site, ...extra, ...(cdn === undefined ? {} : { cdn }) }),
});

describe('parsing caching', () => {
  it('stores what to cache, and a lifetime only when it is not the default', () => {
    expect(parseServiceSpec({ ...site, cdn: { cache: 'static' } }).cdn).toEqual({ cache: 'static' });
    expect(parseServiceSpec({ ...site, cdn: { cache: 'static', lifetime: CDN_DEFAULT_LIFETIME } }).cdn).toEqual({ cache: 'static' });
    expect(parseServiceSpec({ ...site, cdn: { cache: 'static', lifetime: 600 } }).cdn).toEqual({ cache: 'static', lifetime: 600 });
    expect(parseServiceSpec({ ...site, cdn: { cache: 'marked' } }).cdn).toEqual({ cache: 'marked' });
    expect(parseServiceSpec({ ...site, cdn: null })).not.toHaveProperty('cdn');
    expect(parseServiceSpec(site)).not.toHaveProperty('cdn');
  });

  it('refuses a lifetime out of range, one for the marked mode, an unknown mode and unknown fields', () => {
    for (const lifetime of [59, 86_401, 90.5, '600']) {
      expect(() => parseServiceSpec({ ...site, cdn: { cache: 'static', lifetime } }), String(lifetime)).toThrow(/from 60 \(1 minute\) to 86,400 \(1 day\)/);
    }
    expect(() => parseServiceSpec({ ...site, cdn: { cache: 'marked', lifetime: 600 } })).toThrow(/only when files are cached/);
    expect(() => parseServiceSpec({ ...site, cdn: { cache: 'everything' } })).toThrow(/Choose what to cache/);
    expect(() => parseServiceSpec({ ...site, cdn: { cache: 'static', key: 'x' } })).toThrow(/unknown field/);
    expect(() => parseServiceSpec({ ...site, cdn: 'static' })).toThrow(InvalidManagedResource);
  });

  it('refuses caching without a domain, on a service that needs sign-in, and next to firewall rules', () => {
    expect(() => parseServiceSpec({ ...site, domains: [], cdn: files })).toThrow(CDN_NEEDS_DOMAIN);
    expect(() => parseServiceSpec({ ...site, allowUnauthenticated: false, cdn: files })).toThrow(CDN_NEEDS_PUBLIC);
    expect(() => parseServiceSpec({ ...site, allowUnauthenticated: undefined, cdn: files })).toThrow(CDN_NEEDS_PUBLIC);
    expect(() => parseServiceSpec({ ...site, cdn: files, firewall: blockRange })).toThrow(CDN_AND_FIREWALL);
    // Firewall rules that change nothing are none, so caching stays allowed.
    expect(parseServiceSpec({ ...site, cdn: files, firewall: { rules: [], otherwise: 'allow' } }).cdn).toEqual(files);
    expect(parseServiceCdn(files, ['a.example.com'], { isPublic: true, hasFirewall: false })).toEqual(files);
  });

  it('words every refusal in plain sentences without engine terms or long dashes', () => {
    for (const message of [CDN_NEEDS_DOMAIN, CDN_KEEPS_DOMAIN, CDN_NEEDS_PUBLIC, CDN_KEEPS_PUBLIC, CDN_WITH_FIREWALL, FIREWALL_WITH_CDN,
      CDN_AND_FIREWALL, CDN_CLEAR_NOT_CACHED, CDN_CLEAR_RATE_LIMITED, CDN_BY_USE]) {
      expect(message).not.toMatch(/OpenTofu|\bplan\b|\bstate\b|drift|\block\b|reconcile|backfill|\u2014|CDN/);
      expect(message.endsWith('.')).toBe(true);
    }
  });
});

describe('saving a service with caching', () => {
  const stored = parseServiceSpec({ ...site, cdn: { cache: 'static', lifetime: 600 } });
  const save = (input: Record<string, unknown>, from: unknown = stored) =>
    withKeptCdn(withKeptFirewall(withKeptDomains(parseServiceSpec(input), input, from), input, from), input, from);

  it('keeps the stored caching when a save leaves it out, and replaces or removes it when it is sent', () => {
    expect(save({ ...site, maxInstances: 5 })).toMatchObject({ maxInstances: 5, cdn: { cache: 'static', lifetime: 600 } });
    expect(save({ ...site, cdn: null })).not.toHaveProperty('cdn');
    expect(save({ ...site, cdn: { cache: 'marked' } }).cdn).toEqual({ cache: 'marked' });
    expect(save({ ...site, maxInstances: 5 }, null)).not.toHaveProperty('cdn');
    // A save that leaves the domains out too keeps both.
    expect(save({ ...site, domains: undefined })).toMatchObject({ domains: ['www.example.com'], cdn: { cache: 'static', lifetime: 600 } });
  });

  it('refuses taking the last domain off while caching is kept, and allows it with caching turned off in the same save', () => {
    expect(() => save({ ...site, domains: [] })).toThrow(CDN_KEEPS_DOMAIN);
    expect(save({ ...site, domains: [], cdn: null })).not.toHaveProperty('cdn');
    expect(() => save({ ...site, domains: [], cdn: files })).toThrow(CDN_NEEDS_DOMAIN);
  });

  it('refuses making a service with caching need sign-in unless caching goes in the same save', () => {
    expect(() => save({ ...site, allowUnauthenticated: false })).toThrow(CDN_KEEPS_PUBLIC);
    expect(save({ ...site, allowUnauthenticated: false, cdn: null })).not.toHaveProperty('cdn');
    expect(() => save({ ...site, allowUnauthenticated: false, cdn: files })).toThrow(CDN_NEEDS_PUBLIC);
  });

  it('refuses caching and firewall rules together, from either side', () => {
    // Firewall rules added to a service that caches.
    expect(() => save({ ...site, firewall: blockRange })).toThrow(FIREWALL_WITH_CDN);
    // Caching turned on for a service whose firewall rules the save keeps.
    const guarded = parseServiceSpec({ ...site, firewall: blockRange });
    expect(() => save({ ...site, cdn: files }, guarded)).toThrow(CDN_WITH_FIREWALL);
    // One replaces the other in one save.
    expect(save({ ...site, cdn: files, firewall: null }, guarded)).toMatchObject({ cdn: files });
    expect(save({ ...site, cdn: null, firewall: blockRange })).toMatchObject({ firewall: blockRange });
  });

  it('is kept in the records copy', () => {
    expect(environmentRecordsFieldPaths().filter(path => path.startsWith('service.spec.cdn'))).toEqual([
      'service.spec.cdn', 'service.spec.cdn.cache', 'service.spec.cdn.lifetime',
    ]);
  });

  it('cannot be proposed by an AI agent, and a proposal keeps what is stored', () => {
    const current = parseServiceSpec({ ...site, cdn: files }) as unknown as Record<string, unknown>;
    expect(checkProposal({ serviceName: 'shop-web', cdn: files }, current, 'example-project'))
      .toEqual({ refusal: expect.stringContaining('cannot hold cdn') });
    const resized = checkProposal({ serviceName: 'shop-web', maxInstances: 5 }, current, 'example-project');
    expect('ok' in resized && resized.ok.spec.cdn).toEqual(files);
  });
});

describe('the module variables', () => {
  it('passes caching of a service with domains in the module\'s terms, and nothing for one without', () => {
    expect(cdnVariable(files)).toEqual({ cache_mode: 'CACHE_ALL_STATIC', default_ttl: 3600 });
    expect(cdnVariable({ cache: 'static', lifetime: 600 })).toEqual({ cache_mode: 'CACHE_ALL_STATIC', default_ttl: 600 });
    expect(cdnVariable({ cache: 'marked' })).toEqual({ cache_mode: 'USE_ORIGIN_HEADERS' });
    expect(buildOpenTofuVariables(environment, [web({ cache: 'marked' })]).services.web).toMatchObject({ cdn: { cache_mode: 'USE_ORIGIN_HEADERS' } });
    expect(buildOpenTofuVariables(environment, [web()]).services.web).not.toHaveProperty('cdn');
  });

  it('ships cdn.tf with every plan', () => {
    expect(moduleFiles).toContain('cdn.tf');
  });
});

describe('the change preview', () => {
  const backend = (actions: string[], before: object | null, after: object | null, afterUnknown: object = {}): PlanResourceChange => ({
    address: 'google_compute_backend_service.lb["web"]', mode: 'managed', type: 'google_compute_backend_service', name: 'lb', index: 'web',
    change: {
      actions,
      before: before && { name: 'sdl-abc', description: 'managed-by=soldeck', ...before },
      after: after && { name: 'sdl-abc', description: 'managed-by=soldeck', ...after },
      after_unknown: afterUnknown,
    },
  } as unknown as PlanResourceChange);
  /** As Google has a backend that never cached: CDN off, its default policy. */
  const off = { enable_cdn: false, cdn_policy: [{ cache_mode: 'CACHE_ALL_STATIC', default_ttl: 3600, client_ttl: 3600, max_ttl: 86400, negative_caching: false }] };
  const staticFiles = (ttl: number) => ({ enable_cdn: true, cdn_policy: [{ cache_mode: 'CACHE_ALL_STATIC', default_ttl: ttl, client_ttl: ttl, max_ttl: 86400 }] });
  const marked = { enable_cdn: true, cdn_policy: [{ cache_mode: 'USE_ORIGIN_HEADERS', default_ttl: 0, client_ttl: 0, max_ttl: 0 }] };

  it('says caching on the backend in the words of the form, and never "known after the change" for a first-time enable', () => {
    expect(SETTING_WORDS.cdn.label).toBe(CDN_PLAN_LABEL);
    // Google fills in the rest of the policy during the apply.
    const unknown = { cdn_policy: [{ negative_caching: true, serve_while_stale: true, request_coalescing: true, signed_url_cache_max_age_sec: true }] };
    expect(describePlannedSettings(backend(['update'], off, staticFiles(3600), unknown)))
      .toEqual(['  Caching on its domains: off → files and what the service marks, kept 1 hour']);
    expect(describePlannedSettings(backend(['update'], staticFiles(3600), marked)))
      .toEqual(['  Caching on its domains: files and what the service marks, kept 1 hour → only what the service marks']);
    expect(describePlannedSettings(backend(['update'], staticFiles(3600), staticFiles(600))))
      .toEqual(['  Caching on its domains: files and what the service marks, kept 1 hour → files and what the service marks, kept 10 minutes']);
    // Turned off: the policy stays as Google has it, unused.
    expect(describePlannedSettings(backend(['update'], marked, { ...marked, enable_cdn: false })))
      .toEqual(['  Caching on its domains: only what the service marks → off']);
    // A backend made with caching on says so; one without says nothing about it.
    expect(describePlannedSettings(backend(['create'], null, staticFiles(3600), unknown)))
      .toEqual(['  Caching on its domains: files and what the service marks, kept 1 hour']);
    expect(describePlannedSettings(backend(['create'], null, { enable_cdn: false }))).toEqual([]);
    expect(cdnWordsFromBackend({ enable_cdn: true, cdn_policy: [{ cache_mode: 'FORCE_CACHE_ALL' }] })).toBe('set outside Soldeck');
  });

  it('names caching turned on outside Soldeck as an outside change, and never caching a failed change of Soldeck left behind', () => {
    const turnedOn = { resource_changes: [backend(['update'], staticFiles(3600), off)], resource_drift: [backend(['update'], off, staticFiles(3600))] };
    const names = planNameMap([web()], turnedOn as never);
    expect(describeOutsideChanges(turnedOn as never, names)).toEqual([expect.stringContaining('caching on its domains')]);
    // The records hold caching a failed change tried, Google still has the caching of the last applied spec.
    const failed = { resource_changes: [backend(['update'], off, staticFiles(3600))], resource_drift: [backend(['update'], staticFiles(3600), off)] };
    const own = withoutOwnFirewallDrift(failed as never, [web(), web(files)]);
    expect(describeOutsideChanges(own as never, names)).toEqual([]);
    expect(plannedSettingsByAddress(own as never).get('google_compute_backend_service.lb["web"]'))
      .toEqual(['  Caching on its domains: off → files and what the service marks, kept 1 hour']);
  });

  it('fake cloud: names caching on the backend, never as a setting of the Service', async () => {
    expect(fakeSettingLines('service', { ...site }, { ...site, cdn: files })).toEqual([]);
    const tofu = new FakeOpenTofuExecutionAdapter();
    const first = await tofu.planEnvironment(environment, [web()]);
    await tofu.applyEnvironment(environment, first.planRef);
    const on = await tofu.planEnvironment({ ...environment, changeId: 'change-2' }, [web(files)]);
    expect(on.planOutput).toContain('~ Update Load balancer backend for Service shop-web\n'
      + '  Caching on its domains: off → files and what the service marks, kept 1 hour');
    expect(on.planOutput).not.toContain('Update Service shop-web');
    expect(on.diffSummary).toEqual({ toAdd: 0, toChange: 1, toDestroy: 0 });
    await tofu.applyEnvironment({ ...environment, changeId: 'change-2' }, on.planRef);
    const switched = await tofu.planEnvironment({ ...environment, changeId: 'change-3' }, [web({ cache: 'marked' })]);
    expect(switched.planOutput).toContain('  Caching on its domains: files and what the service marks, kept 1 hour → only what the service marks');
  });
});

describe('the cost', () => {
  const cost = (cdn?: ServiceCdn) => {
    const estimate = estimateResourceCost({ resourceType: 'service', spec: web(cdn).spec as never }, 'us-central1');
    if (isUnpriced(estimate)) throw new Error('unpriced');
    return estimate;
  };

  it('adds no fixed charge, and names what caching charges by use', () => {
    expect(cost(files).monthlyUsd).toBe(cost().monthlyUsd);
    expect(cost().byUse).not.toContain(CDN_BY_USE);
    expect(cost(files).byUse).toContain('Caching on its domains has no fixed charge; it is charged by use: about $0.08 per GB served from the cache, '
      + '$0.01 per GB copied into it, and $0.0075 per 10,000 requests it looks up.');
    expect(GLOBAL_PRICES).toMatchObject({ cdnCacheEgressGib: 0.08, cdnCacheFillGib: 0.01, cdnTenThousandLookups: 0.0075 });
  });

  it('says in a change preview what turning caching on adds', () => {
    const lines = describePlanCosts([web()], [web(files)], 'us-central1');
    expect(lines.find(line => line.includes('Service shop-web'))).toContain(`as before. ${CDN_BY_USE}`);
    expect(describePlanCosts([web(files)], [web(files)], 'us-central1').some(line => line.includes(CDN_BY_USE))).toBe(false);
  });
});

describe('clearing the cache in Google Cloud', () => {
  const target = { organizationId: 'org-1', environmentId: 'env-1', projectId: 'example-project' };

  it('asks Google to drop every path of each domain on the environment\'s URL map, one request per domain', async () => {
    const asked: { url: string; method?: string; body: unknown }[] = [];
    const port = new GcpLoadBalancerAdapter({
      getAccessToken: async () => 'token-1', readRetry: { delaysMs: [] } as never,
      fetchImpl: (async (url: string, init: RequestInit) => {
        asked.push({ url, method: init.method, body: JSON.parse(String(init.body)) });
        return Response.json({ kind: 'compute#operation', status: 'DONE' });
      }) as typeof fetch,
    });
    await port.clearCache(target, ['example.com', 'www.example.com']);
    const urlMap = loadBalancerUrlMapName(target);
    expect(urlMap).toMatch(/^soldeck-[0-9a-f]{20}-lb$/);
    expect(asked).toEqual([
      { url: `https://compute.googleapis.com/compute/v1/projects/example-project/global/urlMaps/${urlMap}/invalidateCache`, method: 'POST', body: { host: 'example.com', path: '/*' } },
      { url: `https://compute.googleapis.com/compute/v1/projects/example-project/global/urlMaps/${urlMap}/invalidateCache`, method: 'POST', body: { host: 'www.example.com', path: '/*' } },
    ]);
  });

  it('says in plain words when Google refuses, limits the rate, or has no load balancer', async () => {
    const answering = (status: number, body: unknown) => new GcpLoadBalancerAdapter({
      getAccessToken: async () => 'token-1', fetchImpl: (async () => Response.json(body, { status })) as unknown as typeof fetch,
    });
    const denied = { error: { code: 403, status: 'PERMISSION_DENIED', message: "Required 'compute.urlMaps.invalidateCache' permission", errors: [{ reason: 'forbidden' }] } };
    await expect(answering(403, denied).clearCache(target, ['example.com'])).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    await expect(answering(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }).clearCache(target, ['example.com']))
      .rejects.toMatchObject({ code: 'rate_limited', status: 429, message: CDN_CLEAR_RATE_LIMITED });
    await expect(answering(404, { error: { code: 404, status: 'NOT_FOUND' } }).clearCache(target, ['example.com']))
      .rejects.toMatchObject({ code: 'conflict', status: 409 });
  });

  it('answers each domain on its own: a refusal for one never hides that the others were cleared', async () => {
    const port = new GcpLoadBalancerAdapter({
      getAccessToken: async () => 'token-1',
      fetchImpl: (async (_url: string, init: RequestInit) => JSON.parse(String(init.body)).host === 'www.example.com'
        ? Response.json({ error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }, { status: 429 })
        : Response.json({ kind: 'compute#operation', status: 'DONE' })) as unknown as typeof fetch,
    });
    expect(await port.clearCache(target, ['example.com', 'www.example.com']))
      .toEqual({ notCleared: [{ host: 'www.example.com', code: 'rate_limited', message: CDN_CLEAR_RATE_LIMITED }] });
    expect(await port.clearCache(target, ['example.com'])).toEqual({ notCleared: [] });
    await expect(port.clearCache(target, ['www.example.com'])).rejects.toMatchObject({ code: 'rate_limited', status: 429 });
  });

  it('asks Google once whether the account may clear the cache', () => {
    expect(CDN_CLEAR_PERMISSION).toBe('compute.urlMaps.invalidateCache');
    expect(ALL_CHECKED_PERMISSIONS.filter(permission => permission === CDN_CLEAR_PERMISSION)).toHaveLength(1);
  });
});

test('the route answers only for a service Soldeck created, and passes a permission refusal on as gcp_permission_denied', async () => {
  const known = randomUUID();
  const denied = randomUUID();
  const handlers = createCacheClearHandlers(async (actor, id) => {
    expect(actor).toMatchObject({ organizationId: DEFAULT_ORGANIZATION_ID });
    if (id === denied) throw new LoadBalancerError('forbidden', "Your Google account doesn't have compute.urlMaps.invalidateCache in example-project.");
    if (id !== known) throw new LoadBalancerError('conflict', CDN_CLEAR_NOT_CACHED);
    return { hosts: ['www.example.com'], requestedAt: new Date(0).toISOString() };
  });
  const call = (origin: string, id: string) => handlers.POST(
    new Request(`http://localhost/api/services/${origin}/${id}/cache-clear`, { method: 'POST' }), { params: Promise.resolve({ origin, id }) });
  const external = await call('external', known);
  expect(external.status).toBe(404);
  expect(await external.json()).toEqual({ error: 'Service not found.', code: 'not_found' });
  const uncached = await call('managed', randomUUID());
  expect(uncached.status).toBe(409);
  expect(await uncached.json()).toEqual({ error: CDN_CLEAR_NOT_CACHED, code: 'conflict' });
  const refused = await call('managed', denied);
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ code: 'gcp_permission_denied' });
  const cleared = await call('managed', known);
  expect(cleared.status).toBe(200);
  expect(cleared.headers.get('cache-control')).toBe('no-store');
  expect(await cleared.json()).toEqual({ hosts: ['www.example.com'], requestedAt: new Date(0).toISOString() });
});

test('the store clears only a service whose finished change turned caching on, and writes it to the Activity log', async () => {
  const { pool, boss, targets, close } = await createHarness();
  try {
    const projectId = 'service-cdn-test';
    const target = await targets.register({ projectId, displayName: 'Test', defaultRegion: 'us-central1' });
    const organizationId = DEFAULT_ORGANIZATION_ID;
    const apps = applications(pool, organizationId);
    const app = await apps.createApplication({ name: 'Caching app' });
    const env = await apps.createEnvironment(app.id, { reviewChanges: false, name: 'Live', cloudTargetId: target.id, protectionTier: 'standard' }, new Set(['review_changes_off']));
    const service = managedResources(pool, boss, { actor: 'Admin', organizationId });
    await runStructuralWorker(pool, boss, new FakeOpenTofuExecutionAdapter());
    const settled = async (changeId: string) => {
      await expect.poll(async () => (await service.getChange(changeId)).status, { timeout: WAIT_TIME_MS, interval: 100 }).toBe('succeeded');
    };
    const actor = { organizationId, actor: 'Admin' };
    const fake = new FakeLoadBalancerAdapter(() => 0);
    const input = { ...site, name: 'site', domains: ['example.com', 'www.example.com'], confirmPublicAccess: true };

    const plain = await service.upsertService(env.id, input);
    await settled(plain.change.id);
    const siteId = (await service.listForEnvironment(env.id)).find(resource => resource.name === 'site')!.id;
    await expect(clearServiceCache(pool, actor, fake, siteId)).rejects.toMatchObject({ code: 'conflict', message: CDN_CLEAR_NOT_CACHED });

    // Saved, and a deploy-like save keeps it.
    const cached = await service.upsertService(env.id, { ...input, cdn: files });
    await settled(cached.change.id);
    const kept = await service.upsertService(env.id, { ...input, cdn: undefined, maxInstances: 4 });
    await settled(kept.change.id);
    expect((await service.listForEnvironment(env.id)).find(resource => resource.id === siteId)!.spec).toMatchObject({ maxInstances: 4, cdn: files });
    await expect(service.upsertService(env.id, { ...input, firewall: blockRange })).rejects.toThrow(FIREWALL_WITH_CDN);

    expect(await clearServiceCache(pool, actor, fake, siteId, () => 0))
      .toEqual({ hosts: ['example.com', 'www.example.com'], requestedAt: new Date(0).toISOString() });
    expect(fake.cacheClears).toEqual([{ projectId, environmentId: env.id, hosts: ['example.com', 'www.example.com'] }]);
    const { rows } = await pool.query(`SELECT outcome, details, environment_id AS "environmentId" FROM audit_log WHERE action = 'service_cache_clear' ORDER BY id`);
    expect(rows).toEqual([
      { outcome: 'requested', environmentId: env.id, details: expect.objectContaining({ resourceId: siteId, name: 'site', hosts: ['example.com', 'www.example.com'] }) },
      { outcome: 'succeeded', environmentId: env.id, details: expect.objectContaining({ resourceId: siteId }) },
    ]);

    // Google's refusal is written as failed and passed on.
    const refusing = { clearCache: async () => { throw new LoadBalancerError('forbidden', 'Refused.'); } };
    await expect(clearServiceCache(pool, actor, refusing, siteId)).rejects.toMatchObject({ code: 'forbidden' });
    expect((await pool.query(`SELECT outcome, details->>'code' AS code FROM audit_log WHERE action = 'service_cache_clear' ORDER BY id DESC LIMIT 1`)).rows)
      .toEqual([{ outcome: 'failed', code: 'forbidden' }]);

    // Some domains cleared and some not: the answer and the Activity entry name both.
    const partly = { clearCache: async () => ({ notCleared: [{ host: 'www.example.com', code: 'rate_limited' as const, message: CDN_CLEAR_RATE_LIMITED }] }) };
    expect(await clearServiceCache(pool, actor, partly, siteId, () => 0)).toEqual({
      hosts: ['example.com'], requestedAt: new Date(0).toISOString(),
      notCleared: [{ host: 'www.example.com', code: 'rate_limited', message: CDN_CLEAR_RATE_LIMITED }],
      message: `Google is dropping the cached copies of example.com, but not of www.example.com. ${CDN_CLEAR_RATE_LIMITED}`,
    });
    expect((await pool.query(`SELECT outcome, details->'cleared' AS cleared FROM audit_log WHERE action = 'service_cache_clear' ORDER BY id DESC LIMIT 1`)).rows)
      .toEqual([{ outcome: 'partial', cleared: ['example.com'] }]);

    // An id that names nothing, one that is no id, and another organization's service all end alike, without asking Google.
    const silent = { clearCache: async () => { throw new Error('Google must not be asked'); } };
    const missing = { code: 'not_found', status: 404, message: 'Service not found.' };
    await expect(clearServiceCache(pool, actor, silent, randomUUID())).rejects.toMatchObject(missing);
    await expect(clearServiceCache(pool, actor, silent, 'not-an-id')).rejects.toMatchObject(missing);
    await expect(clearServiceCache(pool, { organizationId: randomUUID(), actor: 'other' }, silent, siteId)).rejects.toMatchObject(missing);
  } finally {
    await close();
  }
});
