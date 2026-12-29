import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it, test } from 'vitest';
import {
  DOMAINS_ONLY_WITH_INVOKERS, DOMAINS_ONLY_WITH_OWN_ADDRESS, withKeptOwnUrlEnv, InvalidManagedResource, MAX_ENVIRONMENT_DOMAINS, parseServiceSpec, withKeptDomains,
  type OpenTofuEnvironment, type PlannedResource,
} from '../packages/core/src/managed-resources';
import { certificateState, LoadBalancerError } from '../packages/core/src/load-balancer-domains';
import { environmentRecordsFieldPaths } from '../packages/core/src/project-records';
import { describePlanCosts, estimateCosts, estimateResourceCost, isUnpriced } from '../packages/core/src/cost-estimate';
import { projectApiLocks, type ProjectApiUsage } from '../packages/core/src/apis';
import { ALL_CHECKED_PERMISSIONS, LOAD_BALANCER_PERMISSION } from '../packages/core/src/gcp-permissions';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { buildOpenTofuVariables } from '../apps/worker/src/opentofu-variables';
import { requiredApisForResources } from '../apps/worker/src/opentofu-google-apis';
import { parseOpenTofuPlan } from '../apps/worker/src/opentofu-plan-checks';
import { planResourceLabel } from '../apps/worker/src/plan-names';
import { domainCertificateName, GcpLoadBalancerAdapter, loadBalancerAddressName } from '../packages/gcp/src/gcp-load-balancer';
import { FAKE_CERTIFICATE_ACTIVE_MS, FakeLoadBalancerAdapter } from '../packages/gcp/src/fakes/gcp-load-balancer';
import { applications, DEFAULT_ORGANIZATION_ID, managedResources, projectApiUsage, runStructuralWorker } from '../packages/db/src';
import { serviceLoadBalancer } from '../packages/db/src/load-balancer-domains';
import { createLoadBalancerHandlers } from '../apps/web/src/load-balancer-api';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

// Domains on a load balancer: a service's own domains, served over HTTPS by one global external
// Application Load Balancer per environment (infra/opentofu/serverless-core/main.tf).

const base = {
  port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, computeDriver: 'cloud_run',
} as const;
const reachable = { ...base, ingress: 'public' } as const;

const environment: OpenTofuEnvironment = {
  organizationId: 'org-1', environmentId: 'env-1', projectId: 'example-project', region: 'us-central1',
  changeId: 'change-1', resourceId: 'web',
};
const web = (domains?: string[], dnsZone?: string): PlannedResource => ({
  id: 'web', resourceType: 'service',
  spec: parseServiceSpec({ ...reachable, name: 'shop-web', ...(domains ? { domains } : {}), ...(dnsZone ? { dnsZone } : {}) }),
});

describe('the Service spec', () => {
  it('keeps the domains lowercase, each once and sorted, and nothing when there are none', () => {
    expect(parseServiceSpec({ ...reachable, name: 'w', domains: ['www.Example.com', 'example.com', ' www.example.com '] }).domains)
      .toEqual(['example.com', 'www.example.com']);
    expect(parseServiceSpec({ ...reachable, name: 'w', domains: [] })).not.toHaveProperty('domains');
    expect(parseServiceSpec({ ...reachable, name: 'w' })).not.toHaveProperty('domains');
    expect(parseServiceSpec({ ...reachable, name: 'w', domains: ['example.com'], dnsZone: 'example-zone' }))
      .toMatchObject({ domains: ['example.com'], dnsZone: 'example-zone' });
  });

  it('refuses a domain for an Internal service, more than five, and anything that is not a host name', () => {
    expect(() => parseServiceSpec({ ...base, ingress: 'private', name: 'w', domains: ['example.com'] })).toThrow(/Authenticated or Public/);
    for (const domains of ['example.com', [1], ['https://example.com'], ['example.com/x'], ['*.example.com'], ['localhost'], ['10.0.0.1'],
      ['example.123'], [`${'a'.repeat(63)}.com`], ['a.com', 'b.com', 'c.com', 'd.com', 'e.com', 'f.com']]) {
      expect(() => parseServiceSpec({ ...reachable, name: 'w', domains }), JSON.stringify(domains)).toThrow(InvalidManagedResource);
    }
    // Internal without a domain stays valid, and clearing them is how a service with a domain becomes Internal.
    expect(parseServiceSpec({ ...base, ingress: 'private', name: 'w', domains: [] })).not.toHaveProperty('domains');
  });

  it('takes a Cloud DNS zone only by its name and only with a domain', () => {
    expect(() => parseServiceSpec({ ...reachable, name: 'w', dnsZone: 'example-zone' })).toThrow(/only used with a domain/);
    for (const dnsZone of ['example.com', 'Zone', '-zone', 7]) {
      expect(() => parseServiceSpec({ ...reachable, name: 'w', domains: ['example.com'], dnsZone }), String(dnsZone)).toThrow(/Cloud DNS zone/);
    }
    expect(parseServiceSpec({ ...reachable, name: 'w', domains: ['example.com'], dnsZone: '' })).not.toHaveProperty('dnsZone');
  });

  it('keeps the stored domains when a save leaves them out, and replaces them when it sends a list', () => {
    const stored = parseServiceSpec({ ...reachable, name: 'w', domains: ['example.com'], dnsZone: 'example-zone' });
    const deploy = { ...reachable, name: 'w', maxInstances: 5 };
    expect(withKeptDomains(parseServiceSpec(deploy), deploy, stored)).toMatchObject({ maxInstances: 5, domains: ['example.com'], dnsZone: 'example-zone' });
    const cleared = { ...deploy, domains: [] };
    expect(withKeptDomains(parseServiceSpec(cleared), cleared, stored)).not.toHaveProperty('domains');
    const replaced = { ...deploy, domains: ['other.example.com'] };
    expect(withKeptDomains(parseServiceSpec(replaced), replaced, stored)).toMatchObject({ domains: ['other.example.com'] });
    expect(withKeptDomains(parseServiceSpec(replaced), replaced, stored)).not.toHaveProperty('dnsZone');
    // A save that would make the service Internal while it has a domain is refused, not silently kept.
    const internal = { ...base, ingress: 'private', name: 'w' };
    expect(() => withKeptDomains(parseServiceSpec(internal), internal, stored)).toThrow(/Authenticated or Public/);
    expect(withKeptDomains(parseServiceSpec(deploy), deploy, undefined)).not.toHaveProperty('domains');
  });

  it('answers only on its domains when asked, with at least one domain and no services that may call it', () => {
    const site = { ...reachable, name: 'w', domains: ['example.com'] };
    expect(parseServiceSpec({ ...site, domainsOnly: true })).toMatchObject({ domainsOnly: true, ingress: 'public' });
    // Stored only when true, so specs from before compare equal.
    expect(parseServiceSpec({ ...site, domainsOnly: false })).not.toHaveProperty('domainsOnly');
    expect(parseServiceSpec(site)).not.toHaveProperty('domainsOnly');
    expect(() => parseServiceSpec({ ...site, domainsOnly: 'yes' })).toThrow('Set domainsOnly to true or false.');
    expect(() => parseServiceSpec({ ...reachable, name: 'w', domainsOnly: true }))
      .toThrow('A service that only answers on its domains needs at least one domain.');
    expect(() => parseServiceSpec({ ...reachable, name: 'w', domains: [], domainsOnly: true })).toThrow(/needs at least one domain/);
    expect(() => parseServiceSpec({ ...site, domainsOnly: true, invokers: ['worker'] })).toThrow(DOMAINS_ONLY_WITH_INVOKERS);
    // A service told its own run.app address gives that address out, so it may not close it.
    expect(() => parseServiceSpec({ ...site, domainsOnly: true, ownUrlEnv: ['WEBHOOK_URL'] })).toThrow(DOMAINS_ONLY_WITH_OWN_ADDRESS);
    expect(() => withKeptOwnUrlEnv(parseServiceSpec({ ...site, domainsOnly: true }), {}, { ownUrlEnv: ['WEBHOOK_URL'] })).toThrow(DOMAINS_ONLY_WITH_OWN_ADDRESS);
    expect(DOMAINS_ONLY_WITH_INVOKERS).toBe('A service that only answers on its domains cannot have services that may call it: '
      + 'they call its run.app address, which would stop answering them. Remove the services that may call it, '
      + 'or turn off answering only on its domains.');
  });

  it('keeps answering only on its domains with the kept domains, and takes it from a save that sends the domains', () => {
    const stored = parseServiceSpec({ ...reachable, name: 'w', domains: ['example.com'], dnsZone: 'example-zone', domainsOnly: true });
    const deploy = { ...reachable, name: 'w', maxInstances: 5 };
    expect(withKeptDomains(parseServiceSpec(deploy), deploy, stored))
      .toMatchObject({ maxInstances: 5, domains: ['example.com'], dnsZone: 'example-zone', domainsOnly: true });
    // The service form sends the domains and the setting together: left out there means off.
    const form = { ...deploy, domains: ['example.com'] };
    expect(withKeptDomains(parseServiceSpec(form), form, stored)).not.toHaveProperty('domainsOnly');
    const cleared = { ...deploy, domains: [] };
    expect(withKeptDomains(parseServiceSpec(cleared), cleared, stored)).not.toHaveProperty('domainsOnly');
    // A save that adds callers without sending the domains is refused, not silently accepted.
    const callers = { ...deploy, invokers: ['worker'] };
    expect(() => withKeptDomains(parseServiceSpec(callers), callers, stored)).toThrow(DOMAINS_ONLY_WITH_INVOKERS);
    // Without stored domains there is nothing to keep it with.
    expect(withKeptDomains(parseServiceSpec(deploy), deploy, { ...stored, domains: [] })).not.toHaveProperty('domainsOnly');
  });

  it('is copied into Soldeck\'s records with the other settings of a service', () => {
    expect(environmentRecordsFieldPaths()).toContain('service.spec.domainsOnly');
  });
});

describe('the cost estimate', () => {
  const service = (name: string, domains?: string[]) => ({ id: name, resourceType: 'service' as const, spec: { ...reachable, name, ...(domains ? { domains } : {}) } });

  it('adds the load balancer to a service with a domain, and nothing to one without', () => {
    const plain = estimateResourceCost(service('plain'), 'us-central1');
    const withDomain = estimateResourceCost(service('site', ['example.com', 'www.example.com']), 'us-central1');
    if (isUnpriced(plain) || isUnpriced(withDomain)) throw new Error('us-central1 is priced');
    expect(plain.monthlyUsd).toBe(0);
    expect(plain.byUse).not.toContain('load balancer');
    // $0.025 an hour for a project's first 5 forwarding rules, over 730 hours.
    expect(withDomain.monthlyUsd).toBe(18.25);
    expect(withDomain.lines).toEqual([{
      label: 'HTTPS load balancer for domains (one charge for the project, shared by all its domains)', monthlyUsd: 18.25, shared: 'load_balancer',
    }]);
    expect(withDomain.byUse).toContain('Data through the load balancer is charged by use (about $0.008 per GB).');
  });

  it('counts the load balancer once however many services have a domain', () => {
    const estimate = estimateCosts([service('a', ['a.example.com']), service('b', ['b.example.com']), service('c')], 'us-central1');
    expect(estimate.totalMonthlyUsd).toBe(18.25);
    expect(estimate.resources.map(cost => isUnpriced(cost) ? null : cost.monthlyUsd)).toEqual([18.25, 0, 0]);
  });

  it('says in a change preview what the first domain adds, and that a second one adds nothing', () => {
    const first = describePlanCosts([service('a')], [service('a', ['a.example.com'])], 'us-central1');
    expect(first.join('\n')).toContain('Service a: about $18 a month, up from no fixed charge.');
    expect(first.join('\n')).toContain('Fixed charges of all resources in this environment: about $18 a month, was none.');
    const second = describePlanCosts([service('a', ['a.example.com']), service('b')], [service('a', ['a.example.com']), service('b', ['b.example.com'])], 'us-central1');
    expect(second).toEqual([]);
    const removed = describePlanCosts([service('a', ['a.example.com'])], [service('a')], 'us-central1');
    expect(removed.join('\n')).toContain('Fixed charges of all resources in this environment: none, was about $18 a month.');
  });
});

describe('the runner', () => {
  it('passes the domains and their zone to OpenTofu, and nothing for a service without a domain', () => {
    const variables = buildOpenTofuVariables(environment, [web(['example.com'], 'example-zone'), { ...web(), id: 'api' }]);
    expect(variables.services.web).toMatchObject({ domains: ['example.com'], dns_zone: 'example-zone', ingress: 'public' });
    expect(variables.services.api).not.toHaveProperty('domains');
    expect(variables.services.api).not.toHaveProperty('dns_zone');
    expect(buildOpenTofuVariables(environment, [web(['example.com'])]).services.web).not.toHaveProperty('dns_zone');
  });

  it('asks OpenTofu for a service that answers only on its domains, and leaves the setting out otherwise', () => {
    const only: PlannedResource = { id: 'web', resourceType: 'service',
      spec: parseServiceSpec({ ...reachable, name: 'shop-web', domains: ['example.com'], domainsOnly: true }) };
    expect(buildOpenTofuVariables(environment, [only]).services.web).toMatchObject({ domains: ['example.com'], domains_only: true, ingress: 'public' });
    expect(buildOpenTofuVariables(environment, [web(['example.com'])]).services.web).not.toHaveProperty('domains_only');
  });

  it('needs the Compute Engine API for a domain and the Cloud DNS API only for a zone', () => {
    expect(requiredApisForResources([web()])).toEqual(['iam.googleapis.com', 'run.googleapis.com']);
    expect(requiredApisForResources([web(['example.com'])])).toEqual(['compute.googleapis.com', 'iam.googleapis.com', 'run.googleapis.com']);
    expect(requiredApisForResources([web(['example.com'], 'example-zone')]))
      .toEqual(['compute.googleapis.com', 'dns.googleapis.com', 'iam.googleapis.com', 'run.googleapis.com']);
  });

  it('names every piece of the load balancer in the preview in plain words', () => {
    const planned = (type: string, name: string, key: string | number) => JSON.stringify({ type: 'planned_change', change: { action: 'create', resource: {
      addr: `${type}.${name}[${JSON.stringify(key)}]`, resource_type: type, resource_key: key, resource_name: name } } });
    const output = parseOpenTofuPlan([
      planned('google_compute_global_address', 'lb', 0),
      planned('google_compute_region_network_endpoint_group', 'lb', 'web'),
      planned('google_compute_backend_service', 'lb', 'web'),
      planned('google_compute_managed_ssl_certificate', 'lb', 'example.com'),
      planned('google_compute_url_map', 'lb', 0),
      planned('google_compute_target_https_proxy', 'lb', 0),
      planned('google_compute_global_forwarding_rule', 'lb_https', 0),
      planned('google_compute_url_map', 'lb_redirect', 0),
      planned('google_compute_target_http_proxy', 'lb_redirect', 0),
      planned('google_compute_global_forwarding_rule', 'lb_http', 0),
      planned('google_dns_record_set', 'lb', 'example.com'),
      JSON.stringify({ type: 'change_summary', changes: { add: 11, change: 0, remove: 0 } }),
    ].join('\n'), [web(['example.com'], 'example-zone')]).planOutput;
    expect(output.split('\n')).toEqual([
      '+ Create Load balancer address (public)',
      '+ Create Load balancer endpoint for Service shop-web',
      '+ Create Load balancer backend for Service shop-web',
      '+ Create HTTPS certificate for domain example.com',
      '+ Create Load balancer routing',
      '+ Create Load balancer HTTPS proxy',
      '+ Create Load balancer port 443 (HTTPS)',
      '+ Create Load balancer redirect from HTTP to HTTPS',
      '+ Create Load balancer HTTP proxy (redirects to HTTPS)',
      '+ Create Load balancer port 80 (redirects to HTTPS)',
      '+ Create DNS record for domain example.com',
      'Plan: 11 to add, 0 to change, 0 to destroy.',
    ]);
    // The environment's private range keeps its own name.
    expect(planResourceLabel('google_compute_global_address', 'private_services')).toBe('Private service range');
  });
});

test('fake cloud: the preview names the domains a change gives a service and takes away', async () => {
  const tofu = new FakeOpenTofuExecutionAdapter();
  const created = await tofu.planEnvironment(environment, [web()]);
  await tofu.applyEnvironment(environment, created.planRef);
  const added = await tofu.planEnvironment({ ...environment, changeId: 'change-2' }, [web(['example.com'], 'example-zone')]);
  expect(added.planOutput).toContain('~ Update Service shop-web');
  expect(added.planOutput).toContain('Domains on the load balancer: not set → example.com');
  expect(added.planOutput).toContain('Cloud DNS zone for the domains: not set → example-zone');
  await tofu.applyEnvironment({ ...environment, changeId: 'change-2' }, added.planRef);
  const removed = await tofu.planEnvironment({ ...environment, changeId: 'change-3' }, [web()]);
  expect(removed.planOutput).toContain('Domains on the load balancer: example.com → not set');
});

test('fake cloud: the preview names answering only on its domains as the ingress it is, never as internal', async () => {
  const tofu = new FakeOpenTofuExecutionAdapter();
  const site = (domainsOnly: boolean): PlannedResource => ({ id: 'web', resourceType: 'service',
    spec: parseServiceSpec({ ...reachable, name: 'shop-web', domains: ['example.com'], ...(domainsOnly ? { domainsOnly } : {}) }) });
  const created = await tofu.planEnvironment(environment, [site(false)]);
  await tofu.applyEnvironment(environment, created.planRef);
  const on = await tofu.planEnvironment({ ...environment, changeId: 'change-2' }, [site(true)]);
  expect(on.planOutput).toContain('  Ingress: all traffic (reachable from the internet) → only through its domains (the load balancer)');
  expect(on.planOutput).not.toMatch(/internal only|other setting/);
  await tofu.applyEnvironment({ ...environment, changeId: 'change-2' }, on.planRef);
  const off = await tofu.planEnvironment({ ...environment, changeId: 'change-3' }, [site(false)]);
  expect(off.planOutput).toContain('  Ingress: only through its domains (the load balancer) → all traffic (reachable from the internet)');
  const fresh = await new FakeOpenTofuExecutionAdapter().planEnvironment(environment, [site(true)]);
  expect(fresh.planOutput).toContain('Ingress: only through its domains (the load balancer)');
});

describe('permissions and APIs', () => {
  const none = { services: 0, jobs: 0 };
  const idle: ProjectApiUsage = {
    workloads: none, scheduledJobs: 0, builtFromSource: none, registryImages: none, databases: 0, privateNetworkDatabases: 0,
    vpcEgress: none, vpcConnector: none, secrets: 0, buckets: 0, stateBucketInProject: false, hostsGithubWebhookReceiver: false,
  };

  it('asks Google once whether the account may create a load balancer', () => {
    expect(LOAD_BALANCER_PERMISSION).toBe('compute.globalForwardingRules.create');
    expect(ALL_CHECKED_PERMISSIONS.filter(permission => permission === LOAD_BALANCER_PERMISSION)).toHaveLength(1);
  });

  it('asks before the APIs a domain depends on are turned off', () => {
    expect(projectApiLocks(idle)).not.toHaveProperty(['dns.googleapis.com']);
    const locks = projectApiLocks({ ...idle, domainServices: 2, dnsZoneServices: 1 });
    expect(locks['compute.googleapis.com']).toBe('Runs the load balancer that serves the domains of 2 services in this project.');
    expect(locks['dns.googleapis.com']).toBe('Holds the DNS records of the domains of 1 service in this project.');
  });
});

describe('reading the load balancer from Google Cloud', () => {
  const target = { organizationId: 'org-1', environmentId: 'env-1', projectId: 'example-project' };
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');

  it('names the address and each certificate as the OpenTofu module does', () => {
    expect(loadBalancerAddressName(target)).toBe(`soldeck-${sha('org-1/env-1').slice(0, 20)}-lb`);
    expect(domainCertificateName(target, 'example.com')).toBe(`sdc-${sha('org-1/env-1/domain/example.com').slice(0, 26)}`);
    expect(domainCertificateName(target, 'example.com')).not.toBe(domainCertificateName(target, 'www.example.com'));
  });

  it('reads each certificate status in plain words', () => {
    expect(certificateState('ACTIVE', 'ACTIVE')).toEqual({ certificate: 'active', detail: null });
    expect(certificateState('PROVISIONING', 'PROVISIONING').certificate).toBe('provisioning');
    expect(certificateState('PROVISIONING', 'FAILED_NOT_VISIBLE').certificate).toBe('waiting_for_dns');
    expect(certificateState('PROVISIONING_FAILED', undefined).certificate).toBe('waiting_for_dns');
    expect(certificateState('PROVISIONING', 'FAILED_CAA_FORBIDDEN')).toMatchObject({ certificate: 'failed', detail: expect.stringContaining('CAA') });
    expect(certificateState('PROVISIONING', 'FAILED_RATE_LIMITED').certificate).toBe('failed');
    expect(certificateState('RENEWAL_FAILED', undefined).certificate).toBe('failed');
    expect(certificateState('PROVISIONING_FAILED_PERMANENTLY', undefined).certificate).toBe('failed');
    expect(certificateState('SOMETHING_NEW', undefined).certificate).toBe('unknown');
    expect(certificateState(undefined, undefined).certificate).toBe('unknown');
  });

  function adapter(answers: Record<string, { status: number; body?: unknown }>) {
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      urls.push(url);
      expect(init?.method ?? 'GET').toBe('GET');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer token-1');
      const name = decodeURIComponent(url.split('?')[0].split('/').at(-1)!);
      const answer = answers[name] ?? { status: 404, body: { error: { code: 404, message: 'not found' } } };
      return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    return { urls, port: new GcpLoadBalancerAdapter({ fetchImpl, getAccessToken: async () => 'token-1', now: () => 0, readRetry: { delaysMs: [] } as never }) };
  }

  it('gives the address and the state of each domain, and "missing" for a certificate Google does not have', async () => {
    const { port, urls } = adapter({
      [loadBalancerAddressName(target)]: { status: 200, body: { address: '203.0.113.7' } },
      [domainCertificateName(target, 'example.com')]: { status: 200, body: { managed: { status: 'ACTIVE', domainStatus: { 'example.com': 'ACTIVE' } } } },
      [domainCertificateName(target, 'www.example.com')]: { status: 200, body: { managed: { status: 'PROVISIONING', domainStatus: { 'www.example.com': 'FAILED_NOT_VISIBLE' } } } },
    });
    const observed = await port.read(target, ['example.com', 'www.example.com', 'gone.example.com']);
    expect(observed.address).toBe('203.0.113.7');
    expect(observed.domains.map(item => [item.domain, item.certificate])).toEqual([
      ['example.com', 'active'], ['www.example.com', 'waiting_for_dns'], ['gone.example.com', 'missing'],
    ]);
    expect(observed.observedAt).toBe(new Date(0).toISOString());
    expect(urls).toHaveLength(4);
    expect(urls.every(url => url.startsWith('https://compute.googleapis.com/compute/v1/projects/example-project/global/'))).toBe(true);
  });

  it('gives no address when Google has none, and never one that is not an address', async () => {
    expect((await adapter({}).port.read(target, [])).address).toBeNull();
    const odd = adapter({ [loadBalancerAddressName(target)]: { status: 200, body: { address: 'see https://example.com' } } });
    expect((await odd.port.read(target, [])).address).toBeNull();
  });

  it('says in plain words when Google refuses the read', async () => {
    const refused = adapter({ [loadBalancerAddressName(target)]: { status: 403, body: { error: { code: 403, status: 'PERMISSION_DENIED', message: 'Required \'compute.globalAddresses.get\' permission' } } } });
    await expect(refused.port.read(target, [])).rejects.toMatchObject({ name: 'LoadBalancerError' });
    const broken = adapter({ [loadBalancerAddressName(target)]: { status: 400, body: { error: { code: 400, message: 'bad' } } } });
    await expect(broken.port.read(target, [])).rejects.toMatchObject({ code: 'provider_failure', status: 502 });
  });

  it('fake cloud: a domain waits for its DNS, then its certificate becomes active', async () => {
    let now = 0;
    const fake = new FakeLoadBalancerAdapter(() => now);
    const first = await fake.read(target, ['example.com']);
    expect(first.address).toMatch(/^192\.0\.2\.\d+$/);
    expect(first.domains).toEqual([expect.objectContaining({ domain: 'example.com', certificate: 'waiting_for_dns' })]);
    now = FAKE_CERTIFICATE_ACTIVE_MS;
    expect((await fake.read(target, ['example.com'])).domains[0]).toEqual({ domain: 'example.com', certificate: 'active', detail: null });
  });
});

test('a domain belongs to one service of a project, an environment serves at most 15, and the service page reads what was applied', async () => {
  const { pool, boss, targets, close } = await createHarness();
  try {
    const projectId = 'load-balancer-domains-test';
    const target = await targets.register({ projectId, displayName: 'Test', defaultRegion: 'us-central1' });
    const organizationId = DEFAULT_ORGANIZATION_ID;
    const apps = applications(pool, organizationId);
    const app = await apps.createApplication({ name: 'Domains app' });
    const env = await apps.createEnvironment(app.id, { reviewChanges: false, name: 'Live', cloudTargetId: target.id, protectionTier: 'standard' }, new Set(['review_changes_off']));
    const other = await apps.createEnvironment(app.id, { reviewChanges: false, name: 'Other', cloudTargetId: target.id, protectionTier: 'standard' }, new Set(['review_changes_off']));
    const service = managedResources(pool, boss, { actor: 'Admin', organizationId });
    await runStructuralWorker(pool, boss, new FakeOpenTofuExecutionAdapter());
    const settled = async (changeId: string) => {
      await expect.poll(async () => (await service.getChange(changeId)).status, { timeout: WAIT_TIME_MS, interval: 100 }).toBe('succeeded');
      return service.getChange(changeId);
    };
    const named = async (environmentId: string, name: string) => (await service.listForEnvironment(environmentId)).find(resource => resource.name === name)!;
    const actor = { organizationId, actor: 'Admin' };
    const fake = new FakeLoadBalancerAdapter(() => 0);

    // Refused while the request is read, before anything is stored.
    await expect(service.upsertService(env.id, { ...base, ingress: 'private', name: 'site', domains: ['example.com'] })).rejects.toThrow(/Authenticated or Public/);
    expect(await service.listForEnvironment(env.id)).toEqual([]);

    const site = await service.upsertService(env.id, { ...reachable, name: 'site', domains: ['Example.com', 'www.example.com'], dnsZone: 'example-zone' });
    const applied = await settled(site.change.id);
    expect(applied.planOutput).toContain('+ Create Service site');
    expect((await named(env.id, 'site')).spec).toMatchObject({ domains: ['example.com', 'www.example.com'], dnsZone: 'example-zone' });

    // The same domain on another service of the project, here or in another environment, is refused.
    await expect(service.upsertService(env.id, { ...reachable, name: 'api', domains: ['example.com'] }))
      .rejects.toThrow('example.com is already a domain of service site in this project. A domain can belong to one service. Remove it there first.');
    await expect(service.upsertService(other.id, { ...reachable, name: 'elsewhere', domains: ['www.example.com'] }))
      .rejects.toThrow(/www\.example\.com is already a domain of service site in this project/);
    expect(await service.listForEnvironment(other.id)).toEqual([]);

    // A save that does not send the domains (a deploy, an older client) keeps them.
    const resized = await service.upsertService(env.id, { ...reachable, name: 'site', maxInstances: 5 });
    await settled(resized.change.id);
    expect((await named(env.id, 'site')).spec).toMatchObject({ maxInstances: 5, domains: ['example.com', 'www.example.com'], dnsZone: 'example-zone' });
    expect((await named(env.id, 'site')).spec).not.toHaveProperty('domainsOnly');

    // The environment's load balancer serves at most 15 domains.
    const many = (prefix: string) => Array.from({ length: 5 }, (_, index) => `${prefix}${index}.example.org`);
    for (const name of ['b', 'c']) {
      const change = await service.upsertService(env.id, { ...reachable, name, domains: many(name) });
      await settled(change.change.id);
    }
    await expect(service.upsertService(env.id, { ...reachable, name: 'd', domains: many('d').slice(0, 4) }))
      .rejects.toThrow(`An environment's load balancer serves at most ${MAX_ENVIRONMENT_DOMAINS} domains, and this would make 16. Remove a domain first, or use another environment.`);
    const plain = await service.upsertService(env.id, { ...reachable, name: 'plain' });
    await settled(plain.change.id);

    // What the project depends on: the Compute Engine API for three services, Cloud DNS for one.
    expect(await projectApiUsage(pool, projectId)).toMatchObject({ domainServices: 3, dnsZoneServices: 1 });

    // The service page: the address and each applied domain's certificate.
    const siteId = (await named(env.id, 'site')).id;
    const shown = await serviceLoadBalancer(pool, actor, fake, siteId, () => 0);
    expect(shown).toMatchObject({
      address: expect.stringMatching(/^192\.0\.2\.\d+$/), dnsZone: 'example-zone', waitingForChange: [],
      consoleUrl: `https://console.cloud.google.com/net-services/loadbalancing/list/loadBalancers?project=${projectId}`,
    });
    expect(shown.domains.map(item => item.domain)).toEqual(['example.com', 'www.example.com']);
    expect(shown.domainsOnly).toBe(false);

    // Answering only on its domains: the form sends it with the domains, a deploy keeps it, and
    // callers cannot be added past it.
    const domains = ['example.com', 'www.example.com'];
    const only = await service.upsertService(env.id, { ...reachable, name: 'site', maxInstances: 5, domains, dnsZone: 'example-zone', domainsOnly: true });
    await settled(only.change.id);
    expect((await named(env.id, 'site')).spec).toMatchObject({ domains, domainsOnly: true });
    expect(await serviceLoadBalancer(pool, actor, fake, siteId, () => 0)).toMatchObject({ domainsOnly: true });
    const kept = await service.upsertService(env.id, { ...reachable, name: 'site', maxInstances: 4 });
    await settled(kept.change.id);
    expect((await named(env.id, 'site')).spec).toMatchObject({ maxInstances: 4, domains, domainsOnly: true });
    await expect(service.upsertService(env.id, { ...reachable, name: 'site', maxInstances: 4, invokers: ['plain'] }))
      .rejects.toThrow(DOMAINS_ONLY_WITH_INVOKERS);
    const off = await service.upsertService(env.id, { ...reachable, name: 'site', maxInstances: 4, domains, dnsZone: 'example-zone' });
    await settled(off.change.id);
    expect((await named(env.id, 'site')).spec).not.toHaveProperty('domainsOnly');
    expect(await serviceLoadBalancer(pool, actor, fake, siteId, () => 0)).toMatchObject({ domainsOnly: false });

    // A domain saved and not applied yet is named as waiting, and Google is not asked about it.
    await pool.query(`UPDATE managed_resources SET spec = jsonb_set(spec, '{domains}', '["example.com","new.example.com","www.example.com"]') WHERE id = $1`, [siteId]);
    const waiting = await serviceLoadBalancer(pool, actor, fake, siteId, () => 0);
    expect(waiting.waitingForChange).toEqual(['new.example.com']);
    expect(waiting.domains.map(item => item.domain)).toEqual(['example.com', 'www.example.com']);

    // A service without a domain reads nothing from Google.
    const silent = { read: async () => { throw new Error('Google must not be asked'); } };
    expect(await serviceLoadBalancer(pool, actor, silent, (await named(env.id, 'plain')).id, () => 0))
      .toMatchObject({ address: null, domains: [], waitingForChange: [], dnsZone: null, domainsOnly: false });

    // An id that names nothing, one that is no id, another organization's service and an adopted one all end alike.
    const missing = { code: 'not_found', status: 404, message: 'Service not found.' };
    await expect(serviceLoadBalancer(pool, actor, fake, randomUUID())).rejects.toMatchObject(missing);
    await expect(serviceLoadBalancer(pool, actor, fake, 'not-an-id')).rejects.toMatchObject(missing);
    await expect(serviceLoadBalancer(pool, { organizationId: randomUUID(), actor: 'other' }, fake, siteId)).rejects.toMatchObject(missing);
    await pool.query(`UPDATE managed_resources SET adoption = $2 WHERE id = $1`,
      [siteId, { identity: { projectId, region: 'us-central1', nativeName: 'site' } }]);
    await expect(serviceLoadBalancer(pool, actor, fake, siteId)).rejects.toMatchObject(missing);
  } finally {
    await close();
  }
});

test('the route answers only for a service Soldeck created, with no-store answers', async () => {
  const known = randomUUID();
  const answer = { address: '192.0.2.1', domains: [], waitingForChange: [], dnsZone: null, domainsOnly: false, consoleUrl: 'https://console.cloud.google.com/', observedAt: new Date(0).toISOString() };
  const handlers = createLoadBalancerHandlers(async (actor, id) => {
    expect(actor).toMatchObject({ organizationId: DEFAULT_ORGANIZATION_ID });
    if (id !== known) throw new LoadBalancerError('not_found', 'Service not found.');
    return answer;
  });
  const call = (origin: string, id: string) => handlers.GET(
    new Request(`http://localhost/api/services/${origin}/${id}/load-balancer`), { params: Promise.resolve({ origin, id }) });
  const external = await call('external', randomUUID());
  expect(external.status).toBe(404);
  expect(external.headers.get('cache-control')).toBe('no-store');
  expect(await external.json()).toEqual({ error: 'Service not found.', code: 'not_found' });
  const missing = await call('managed', randomUUID());
  expect(missing.status).toBe(404);
  expect(await missing.json()).toEqual({ error: 'Service not found.', code: 'not_found' });
  const found = await call('managed', known);
  expect(found.status).toBe(200);
  expect(found.headers.get('cache-control')).toBe('no-store');
  expect(await found.json()).toEqual(answer);
});
