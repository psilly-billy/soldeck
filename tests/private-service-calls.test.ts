import { describe, expect, it } from 'vitest';
import {
  DOMAINS_ONLY_WITH_INVOKERS, InvalidManagedResource, MAX_SERVICE_INVOKERS, parseServiceSpec,
  type OpenTofuEnvironment, type PlannedResource,
} from '../packages/core/src/managed-resources';
import {
  environmentHasPrivateServiceCalls, PRIVATE_CALLS_DNS_API, PRIVATE_CALLS_NOTE, PRIVATE_CALLS_PLAN_LABELS, PRIVATE_DNS_ZONE_MONTHLY_USD,
  privateCallerNames, serviceCallsArePrivate,
} from '../packages/core/src/private-service-calls';
import * as core from '../packages/core/src';
import { describePlanCosts, estimateCosts, isUnpriced } from '../packages/core/src/cost-estimate';
import { GLOBAL_PRICES } from '../packages/core/src/gcp-prices';
import { ALL_CHECKED_PERMISSIONS, PRIVATE_DNS_ZONE_PERMISSION } from '../packages/core/src/gcp-permissions';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { buildOpenTofuVariables, PRIVATE_NETWORK_ADDRESS, privateNetworkInState, variablesWithState } from '../apps/worker/src/opentofu-variables';
import { describeRemainingParts, describeResourceChange, type PlannedChange } from '../apps/worker/src/opentofu-change-descriptions';
import { recoverySummary } from '../apps/web/src/components/workspace/recovery-summary';
import { requiredApisForResources } from '../apps/worker/src/opentofu-google-apis';
import { planResourceLabel } from '../apps/worker/src/plan-names';
import { describePlannedSettings, type PlanResourceChange } from '../apps/worker/src/plan-setting-changes';
import { describeTeardown } from '../apps/worker/src/teardown-preview';

// An Internal service may have callers: each caller is attached to the environment's private network
// and reaches the Internal service's run.app address through Private Google Access and a private
// Cloud DNS zone for run.app (infra/opentofu/serverless-core/main.tf, "Calls to Internal services").

const base = { port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, computeDriver: 'cloud_run' } as const;
const internal = { ...base, ingress: 'private' } as const;
const authenticated = { ...base, ingress: 'public' } as const;

const environment: OpenTofuEnvironment = {
  organizationId: 'org-1', environmentId: 'env-1', projectId: 'example-project', region: 'us-central1',
  changeId: 'change-1', resourceId: 'api',
};

const service = (id: string, spec: Record<string, unknown>): PlannedResource =>
  ({ id, resourceType: 'service', spec: parseServiceSpec(spec) }) as PlannedResource;
const web = service('web', { ...authenticated, name: 'shop-web' });
const api = (invokers?: string[], ingress: 'private' | 'public' = 'private') =>
  service('api', { ...base, ingress, name: 'shop-api', ...(invokers ? { invokers } : {}) });

describe('the Service spec', () => {
  it('accepts callers for an Internal service, sorted and each once', () => {
    expect(parseServiceSpec({ ...internal, name: 'api', invokers: ['web', 'jobs', 'web'] }).invokers).toEqual(['jobs', 'web']);
    expect(parseServiceSpec({ ...internal, name: 'api', invokers: [] })).not.toHaveProperty('invokers');
  });

  it('keeps every other rule about callers', () => {
    expect(() => parseServiceSpec({ ...internal, name: 'api', invokers: ['api'] })).toThrow('A service does not need permission to call itself.');
    const many = Array.from({ length: MAX_SERVICE_INVOKERS + 1 }, (_, index) => `s${index}`);
    expect(() => parseServiceSpec({ ...internal, name: 'api', invokers: many })).toThrow(InvalidManagedResource);
    expect(parseServiceSpec({ ...internal, name: 'api', invokers: many.slice(0, MAX_SERVICE_INVOKERS) }).invokers).toHaveLength(MAX_SERVICE_INVOKERS);
    for (const invokers of ['web', ['Web'], ['a b'], [7]]) {
      expect(() => parseServiceSpec({ ...internal, name: 'api', invokers })).toThrow(InvalidManagedResource);
    }
    // An Internal service still cannot have domains, so it cannot answer only on them either.
    expect(() => parseServiceSpec({ ...internal, name: 'api', invokers: ['web'], domains: ['example.com'] })).toThrow(/Authenticated or Public/);
    expect(() => parseServiceSpec({ ...authenticated, name: 'api', invokers: ['web'], domains: ['example.com'], domainsOnly: true }))
      .toThrow(DOMAINS_ONLY_WITH_INVOKERS);
    // Internal never lets anyone call it without signing in.
    expect(() => parseServiceSpec({ ...internal, name: 'api', invokers: ['web'], allowUnauthenticated: true })).toThrow(InvalidManagedResource);
  });

  it('reads specs stored before as it did', () => {
    const stored = [
      { ...authenticated, name: 'api', invokers: ['web'] },
      { ...authenticated, name: 'api', invokers: ['web'], allowUnauthenticated: true },
      { ...internal, name: 'api' },
      { ...authenticated, name: 'api' },
    ];
    for (const spec of stored) expect(parseServiceSpec(spec)).toEqual(parseServiceSpec(parseServiceSpec(spec)));
    expect(parseServiceSpec({ ...internal, name: 'api' })).toEqual({ ...internal, name: 'api' });
    expect(parseServiceSpec({ ...authenticated, name: 'api', invokers: ['web'] })).toEqual({ ...authenticated, name: 'api', invokers: ['web'] });
  });
});

describe('serviceCallsArePrivate and the form note', () => {
  it('is true only for an Internal service with a caller', () => {
    expect(serviceCallsArePrivate({ ingress: 'private', invokers: ['web'] })).toBe(true);
    expect(serviceCallsArePrivate({ ingress: 'private', invokers: [] })).toBe(false);
    expect(serviceCallsArePrivate({ ingress: 'private' })).toBe(false);
    expect(serviceCallsArePrivate({ ingress: 'public', invokers: ['web'] })).toBe(false);
    for (const value of [null, undefined, 'private', 7, [], { ingress: 'private', invokers: 'web' }]) expect(serviceCallsArePrivate(value)).toBe(false);
  });

  it('is exported from @soldeck/core with the note, which names the network, the zone, its price and the API', () => {
    expect(core.serviceCallsArePrivate).toBe(serviceCallsArePrivate);
    expect(core.PRIVATE_CALLS_NOTE).toBe(PRIVATE_CALLS_NOTE);
    expect(PRIVATE_CALLS_NOTE).toMatch(/private network/);
    expect(PRIVATE_CALLS_NOTE).toMatch(/private DNS zone for run\.app/);
    expect(PRIVATE_CALLS_NOTE).toContain('$0.20 a month');
    expect(PRIVATE_CALLS_NOTE).toContain('Cloud DNS API (dns.googleapis.com)');
    expect(PRIVATE_CALLS_NOTE).not.toMatch(/\u2014|OpenTofu|\bplan\b|\bstate\b/);
  });

  it('names as callers only services of the environment', () => {
    const resources = [web, api(['shop-web', 'deleted-service'])];
    expect(privateCallerNames(resources)).toEqual(['shop-web']);
    expect(environmentHasPrivateServiceCalls(resources)).toBe(true);
    expect(environmentHasPrivateServiceCalls([web, api(['deleted-service'])])).toBe(false);
    expect(environmentHasPrivateServiceCalls([web, api(['shop-web'], 'public')])).toBe(false);
    expect(environmentHasPrivateServiceCalls([web, api()])).toBe(false);
  });
});

describe('what OpenTofu gets', () => {
  it('the ingress and the callers, as for any other service, and nothing new', () => {
    const variables = buildOpenTofuVariables(environment, [web, api(['shop-web'])]);
    expect(variables.services.api).toMatchObject({ ingress: 'private', invokers: ['shop-web'], allow_unauthenticated: false });
    expect(Object.keys(variables).sort()).toEqual(['buckets', 'databases', 'environment_id', 'jobs', 'organization_id', 'project_id',
      'region', 'secrets', 'services']);
  });

  it('an environment without callers of an Internal service sends exactly what it sent before', () => {
    const variables = buildOpenTofuVariables(environment, [web, api()]);
    expect(variables.services.api).toEqual({
      name: 'shop-api', port: 8080, cpu: '1', memory: '512Mi', min_instances: 0, max_instances: 3, ingress: 'private', allow_unauthenticated: false,
    });
  });
});

describe('a private network the environment already has', () => {
  it('is kept only when the stored state has it', () => {
    expect(PRIVATE_NETWORK_ADDRESS).toBe('google_compute_network.private[0]');
    expect(privateNetworkInState(new Map([['google_compute_network.private[0]', {}]]))).toBe(true);
    expect(privateNetworkInState(new Map([['google_cloud_run_v2_service.services["api"]', {}]]))).toBe(false);
    expect(privateNetworkInState(new Map())).toBe(false);
  });

  it('is passed to OpenTofu as keep_private_network only when kept, so other environments send what they sent before', () => {
    expect(buildOpenTofuVariables(environment, [web, api()], { keepPrivateNetwork: true })).toMatchObject({ keep_private_network: true });
    expect(buildOpenTofuVariables(environment, [web, api()], { keepPrivateNetwork: false })).not.toHaveProperty('keep_private_network');
    expect(buildOpenTofuVariables(environment, [web, api()])).not.toHaveProperty('keep_private_network');
  });

  it('every plan of a change gets it from the stored state read before them', () => {
    const kept = variablesWithState(environment, new Map([[PRIVATE_NETWORK_ADDRESS, {}]]));
    expect(kept.keepsNetwork).toBe(true);
    expect(kept([web, api()])).toEqual({ ...buildOpenTofuVariables(environment, [web, api()]), keep_private_network: true });
    const none = variablesWithState(environment, new Map());
    expect(none.keepsNetwork).toBe(false);
    expect(none([web, api()])).toEqual(buildOpenTofuVariables(environment, [web, api()]));
  });
});

describe('what an unfinished change says is done and not done', () => {
  const change = (type: string, name: string, index: unknown, values: Record<string, unknown>, action: 'create' | 'delete' = 'delete'): PlannedChange => ({
    address: `${type}.${name}[${JSON.stringify(index)}]`, mode: 'managed', type, name, index,
    change: action === 'delete' ? { actions: ['delete'], before: values, after: null } : { actions: ['create'], before: null, after: values },
  }) as unknown as PlannedChange;
  const names = new Map([['api', 'shop-api'], ['web', 'shop-web']]);

  it('names a grant to call one service as that, with both services, not as public access', () => {
    expect(describeResourceChange(change('google_cloud_run_v2_service_iam_member', 'service_invoker', 'api/service/web',
      { name: 'shop-api', role: 'roles/run.invoker' }), names))
      .toBe('delete Permission to call (Cloud Run invoker) Service shop-api for Service shop-web');
    expect(describeResourceChange(change('google_cloud_run_v2_service_iam_member', 'public_invoker', 'api',
      { name: 'shop-api', member: 'allUsers' }), names))
      .toBe('delete Public access (anyone on the internet, allUsers) for Service shop-api');
  });

  it('names the private run.app zone and records by their own labels', () => {
    expect(describeResourceChange(change('google_dns_record_set', 'run_app', 0, { name: 'run.app.' }), names))
      .toBe(`delete ${PRIVATE_CALLS_PLAN_LABELS.apexRecord}`);
    expect(describeResourceChange(change('google_dns_record_set', 'run_app_wildcard', 0, { name: '*.run.app.' }), names))
      .toBe(`delete ${PRIVATE_CALLS_PLAN_LABELS.wildcardRecord}`);
    expect(describeResourceChange(change('google_dns_managed_zone', 'run_app', 0, { name: 'soldeck-x-run-app' }), names))
      .toBe(`delete ${PRIVATE_CALLS_PLAN_LABELS.zone}`);
    // A domain's record is still named by its domain.
    expect(describeResourceChange(change('google_dns_record_set', 'lb', 'example.com', { name: 'example.com.' }, 'create'), names))
      .toBe('create DNS record for domain example.com.');
  });

  it('the whole list, as the live failure had it', () => {
    const approved = { resource_changes: [
      change('google_cloud_run_v2_service_iam_member', 'service_invoker', 'api/service/web', { name: 'shop-api' }),
      change('google_dns_record_set', 'run_app', 0, { name: 'run.app.' }),
      change('google_dns_record_set', 'run_app_wildcard', 0, { name: '*.run.app.' }),
    ] } as never;
    const text = describeRemainingParts(approved, [], names, []);
    expect(text).toContain('Permission to call (Cloud Run invoker) Service shop-api for Service shop-web');
    expect(text).toContain(PRIVATE_CALLS_PLAN_LABELS.apexRecord);
    expect(text).toContain(PRIVATE_CALLS_PLAN_LABELS.wildcardRecord);
    expect(text).not.toMatch(/allUsers|DNS record for domain/);
  });

  it('the recovery panel names a refused grant or record by its block', () => {
    const lookup = (id: string) => (id === 'api' ? { name: 'shop-api', kindLabel: 'Service' } : undefined);
    expect(recoverySummary({
      errorMessage: 'googleapi: Error 403: denied with google_cloud_run_v2_service_iam_member.service_invoker["api/service/web"]',
      subject: 'the Service shop-api', verbing: 'updating', lookup,
    }).headline).toContain('the permission to call on the Service shop-api');
    expect(recoverySummary({
      errorMessage: 'googleapi: Error 403: denied with google_dns_record_set.run_app_wildcard[0]',
      subject: 'the Service shop-api', verbing: 'updating', lookup,
    }).headline).toContain('the private DNS record for every run.app address');
  });
});

describe('the APIs a change turns on', () => {
  it('Compute Engine and Cloud DNS while an Internal service has a caller', () => {
    expect(requiredApisForResources([web, api(['shop-web'])]))
      .toEqual(['compute.googleapis.com', PRIVATE_CALLS_DNS_API, 'iam.googleapis.com', 'run.googleapis.com']);
    expect(requiredApisForResources([web, api(['shop-web'], 'public')])).toEqual(['iam.googleapis.com', 'run.googleapis.com']);
    expect(requiredApisForResources([web, api()])).toEqual(['iam.googleapis.com', 'run.googleapis.com']);
  });

  it('asks Google whether the account may create the zone', () => {
    expect(PRIVATE_DNS_ZONE_PERMISSION).toBe('dns.managedZones.create');
    expect(ALL_CHECKED_PERMISSIONS.filter(permission => permission === PRIVATE_DNS_ZONE_PERMISSION)).toHaveLength(1);
  });
});

describe('the cost estimate', () => {
  it('lists the zone once for the environment, at Google\'s price for a managed zone', () => {
    expect(GLOBAL_PRICES.dnsManagedZone).toBe(0.2);
    expect(PRIVATE_DNS_ZONE_MONTHLY_USD).toBe(0.2);
    const second = service('admin', { ...internal, name: 'shop-admin', invokers: ['shop-web'] });
    const estimate = estimateCosts([web, api(['shop-web']), second], 'us-central1');
    const lines = estimate.resources.flatMap(cost => isUnpriced(cost) ? [] : cost.lines);
    expect(lines.filter(line => line.shared === 'private_dns_zone')).toEqual([{
      label: 'Private DNS zone for calls to Internal services (one for the environment)', monthlyUsd: 0.2, shared: 'private_dns_zone',
    }]);
    expect(estimate.totalMonthlyUsd).toBe(0.2);
  });

  it('adds no line for a public service with callers, or an Internal one without', () => {
    expect(estimateCosts([web, api(['shop-web'], 'public'), api()], 'us-central1').totalMonthlyUsd).toBe(0);
  });

  it('names the zone on its own line in the change preview, and its end, never as the Internal service\'s cost', () => {
    const before = [web, api()];
    const after = [web, api(['shop-web'])];
    const added = describePlanCosts(before, after, 'us-central1').join('\n');
    expect(added).toContain('Private DNS zone for calls to Internal services (new): less than $1 a month.');
    expect(added).not.toContain('Service shop-api');
    expect(added).toContain('Fixed charges of all resources in this environment: less than $1 a month.');
    const removed = describePlanCosts(after, before, 'us-central1').join('\n');
    expect(removed).toContain('Private DNS zone for calls to Internal services (removed): its fixed charge of less than $1 a month ends.');
    expect(removed).not.toContain('Service shop-api');
  });

  it('a new Internal service with a caller: the service has no fixed charge, the zone is new', () => {
    const text = describePlanCosts([web], [web, api(['shop-web'])], 'us-central1').join('\n');
    expect(text).toContain('Service shop-api (new): no fixed charge.');
    expect(text).toContain('Private DNS zone for calls to Internal services (new): less than $1 a month.');
  });

  it('the zone does not move when a second Internal service gets callers', () => {
    const admin = (invokers?: string[]) => service('admin', { ...internal, name: 'shop-admin', ...invokers ? { invokers } : {} });
    expect(describePlanCosts([web, api(['shop-web']), admin()], [web, api(), admin(['shop-web'])], 'us-central1')).toEqual([]);
  });
});

describe('the change preview', () => {
  it('in the fake cloud: the zone and its records come with the first caller of an Internal service and go with the last', async () => {
    const adapter = new FakeOpenTofuExecutionAdapter();
    const applied = async (changeId: string, resources: PlannedResource[]) => {
      const plan = await adapter.planEnvironment({ ...environment, changeId }, resources);
      await adapter.applyEnvironment({ ...environment, changeId }, plan.planRef);
      return plan.planOutput;
    };
    expect(await applied('c1', [web, api()])).not.toContain('DNS');
    const added = await applied('c2', [web, api(['shop-web'])]);
    for (const label of Object.values(PRIVATE_CALLS_PLAN_LABELS)) expect(added).toContain(`+ Create ${label}`);
    expect(added).toContain('+ Create Permission to call (Cloud Run invoker) Service shop-api for Service shop-web');
    expect(added).toContain('Plan: 4 to add, 1 to change, 0 to destroy.');
    // A second Internal service with the same caller needs no second zone.
    const admin = service('admin', { ...internal, name: 'shop-admin', invokers: ['shop-web'] });
    expect(await applied('c3', [web, api(['shop-web']), admin])).not.toContain('DNS');
    const removed = await applied('c4', [web, api(), service('admin', { ...internal, name: 'shop-admin' })]);
    for (const label of Object.values(PRIVATE_CALLS_PLAN_LABELS)) expect(removed).toContain(`- Delete ${label}`);
  });

  it('names the zone and its records', () => {
    expect(planResourceLabel('google_dns_managed_zone', 'run_app')).toBe(PRIVATE_CALLS_PLAN_LABELS.zone);
    expect(planResourceLabel('google_dns_record_set', 'run_app')).toBe(PRIVATE_CALLS_PLAN_LABELS.apexRecord);
    expect(planResourceLabel('google_dns_record_set', 'run_app_wildcard')).toBe(PRIVATE_CALLS_PLAN_LABELS.wildcardRecord);
    // A domain's record keeps its own label.
    expect(planResourceLabel('google_dns_record_set', 'lb')).toBe('DNS record for domain');
  });

  it('says what a new zone is, and never names Soldeck\'s zone as the domains\' zone', () => {
    const create = (type: string, name: string, after: Record<string, unknown>): PlanResourceChange => ({
      address: `${type}.${name}[0]`, mode: 'managed', type, name, index: 0,
      change: { actions: ['create'], before: null, after, after_unknown: {} },
    }) as unknown as PlanResourceChange;
    expect(describePlannedSettings(create('google_dns_managed_zone', 'run_app', { name: 'soldeck-x-run-app', dns_name: 'run.app.', visibility: 'private' })))
      .toEqual([expect.stringContaining('Zone visibility: private')]);
    expect(describePlannedSettings(create('google_dns_record_set', 'run_app', { name: 'run.app.', managed_zone: 'soldeck-x-run-app', type: 'A' })))
      .toEqual([]);
    expect(describePlannedSettings(create('google_dns_record_set', 'lb', { name: 'example.com.', managed_zone: 'example-zone', type: 'A' })).join(''))
      .toContain('example-zone');
  });

  it('counts the zone and its records among the pieces a teardown removes', () => {
    const deletion = (type: string, name: string) => ({
      address: `${type}.${name}[0]`, mode: 'managed', type, name, index: 0, change: { actions: ['delete'], before: { name: 'x' }, after: null },
    });
    const deletions = [deletion('google_dns_managed_zone', 'run_app'), deletion('google_dns_record_set', 'run_app'),
      deletion('google_dns_record_set', 'run_app_wildcard')];
    const text = describeTeardown({
      environmentName: 'Staging', deletions: deletions as never, view: { resource_changes: deletions } as never, managedResources: [],
      runtimeBindingCount: 0, removesSqlSignIn: false,
    });
    expect(text).toMatch(/private DNS zone/);
    expect(text).toMatch(/2 private DNS records/);
    expect(text).not.toMatch(/other piece/);
  });
});
