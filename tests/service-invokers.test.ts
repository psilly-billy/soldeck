import { describe, expect, it, test } from 'vitest';
import {
  InvalidManagedResource, parseServiceSpec, serviceUrlEnvVarName, withKeptOwnUrlEnv,
  type OpenTofuEnvironment, type PlannedResource, type ServiceSpec,
} from '../packages/core/src/managed-resources';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { buildOpenTofuVariables } from '../apps/worker/src/opentofu-variables';
import { parseOpenTofuPlan } from '../apps/worker/src/opentofu-plan-checks';
import { describeServiceChanges, keepOutsideServiceEnv } from '../apps/worker/src/service-env';
import type { TofuPlanView } from '../packages/gcp/src/structural-apply-recovery';
import { applications, DEFAULT_ORGANIZATION_ID, managedResources, runStructuralWorker } from '../packages/db/src';
import { createHarness } from './harness';
import { approvalOf } from './change-approval';
import { WAIT_TIME_MS } from './wait-time';

// Services that may call a service: the caller's own service account gets the Cloud Run invoker role
// on that one service, and the caller gets the service's address in SOLDECK_SERVICE_URL_<NAME>.

const base = {
  port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, computeDriver: 'cloud_run',
} as const;
const authenticated = { ...base, ingress: 'public' } as const;

const environment: OpenTofuEnvironment = {
  organizationId: 'org-1', environmentId: 'env-1', projectId: 'example-project', region: 'us-central1',
  changeId: 'change-1', resourceId: 'worker',
};

const api: PlannedResource = { id: 'api', resourceType: 'service', spec: parseServiceSpec({ ...authenticated, name: 'shop-api' }) };
const worker = (invokers?: string[]): PlannedResource => ({
  id: 'worker', resourceType: 'service', spec: parseServiceSpec({ ...authenticated, name: 'shop-worker', ...(invokers ? { invokers } : {}) }),
});

describe('the Service spec', () => {
  it('keeps the services that may call it, each once and sorted, and nothing when there are none', () => {
    expect(parseServiceSpec({ ...authenticated, name: 'w', invokers: ['b', 'a', 'b'] }).invokers).toEqual(['a', 'b']);
    expect(parseServiceSpec({ ...authenticated, name: 'w', invokers: [] })).not.toHaveProperty('invokers');
    expect(parseServiceSpec({ ...authenticated, name: 'w' })).not.toHaveProperty('invokers');
    // Public may name callers too (they need no grant now, but keep it if the service becomes Authenticated).
    expect(parseServiceSpec({ ...authenticated, name: 'w', allowUnauthenticated: true, invokers: ['a'] }).invokers).toEqual(['a']);
  });

  it('keeps callers for an Internal service, and refuses itself and anything that is not a service name', () => {
    // Its callers reach it through the environment's private network (tests/private-service-calls.test.ts).
    expect(parseServiceSpec({ ...base, ingress: 'private', name: 'w', invokers: ['a'] }).invokers).toEqual(['a']);
    expect(() => parseServiceSpec({ ...authenticated, name: 'w', invokers: ['w'] })).toThrow(InvalidManagedResource);
    expect(() => parseServiceSpec({ ...base, ingress: 'private', name: 'w', invokers: ['w'] })).toThrow(InvalidManagedResource);
    for (const invokers of ['a', ['A'], ['a b'], [1], Array.from({ length: 21 }, (_, index) => `s${index}`)]) {
      expect(() => parseServiceSpec({ ...authenticated, name: 'w', invokers })).toThrow(InvalidManagedResource);
    }
    // Internal without callers stays valid, and clearing them is how a service becomes Internal.
    expect(parseServiceSpec({ ...base, ingress: 'private', name: 'w', invokers: [] })).not.toHaveProperty('invokers');
  });

  it('names the address variable after the called service', () => {
    expect(serviceUrlEnvVarName('shop-worker')).toBe('SOLDECK_SERVICE_URL_SHOP_WORKER');
  });
});

describe('the runner', () => {
  it('passes the callers to OpenTofu, and nothing for a service without any', () => {
    const variables = buildOpenTofuVariables(environment, [api, worker(['shop-api'])]);
    expect(variables.services.worker).toMatchObject({ invokers: ['shop-api'], ingress: 'public', allow_unauthenticated: false });
    expect(variables.services.api).not.toHaveProperty('invokers');
  });

  it('names each permission to call a service in the preview, by the two services', () => {
    const output = parseOpenTofuPlan([
      JSON.stringify({ type: 'planned_change', change: { action: 'create', resource: {
        addr: 'google_cloud_run_v2_service_iam_member.service_invoker["worker/service/api"]',
        resource_type: 'google_cloud_run_v2_service_iam_member', resource_key: 'worker/service/api', resource_name: 'service_invoker' } } }),
      JSON.stringify({ type: 'change_summary', changes: { add: 1, change: 0, remove: 0 } }),
    ].join('\n'), [api, worker(['shop-api'])]).planOutput;
    expect(output).toBe('+ Create Permission to call (Cloud Run invoker) Service shop-worker for Service shop-api\n'
      + 'Plan: 1 to add, 0 to change, 0 to destroy.');
  });

  it('treats the address of a called service as its own variable: never kept as set outside Soldeck', () => {
    const live = new Map([['api', [
      { name: 'SOLDECK_SERVICE_URL_SHOP_WORKER', value: 'https://shop-worker-1.us-central1.run.app' }, { name: 'MINE', value: 'x' },
    ]]]);
    const [planned] = keepOutsideServiceEnv([api, worker(['shop-api'])], [], live);
    expect((planned.spec as ServiceSpec & { keptEnv?: { name: string }[] }).keptEnv?.map(item => item.name)).toEqual(['MINE']);
    // Also while the permission is being removed: it was Soldeck's at the last apply.
    const [removing] = keepOutsideServiceEnv([api, worker()], [api, worker(['shop-api'])], live);
    expect((removing.spec as ServiceSpec & { keptEnv?: { name: string }[] }).keptEnv?.map(item => item.name)).toEqual(['MINE']);
  });

  it('says in the preview which address a service gets or loses, not that it was set outside Soldeck', () => {
    const container = (env: unknown[]) => ({
      template: [{ labels: {}, scaling: [{ min_instance_count: 0, max_instance_count: 3 }], containers: [{ env }], volumes: [] }],
    });
    const view = (before: unknown[], after: unknown[]): TofuPlanView => ({
      format_version: '1.2', planned_values: { root_module: { resources: [] } },
      resource_changes: [{
        address: 'google_cloud_run_v2_service.services["api"]', type: 'google_cloud_run_v2_service', mode: 'managed',
        name: 'services', index: 'api', change: { actions: ['update'], before: container(before), after: container(after) },
      } as never],
    });
    const address = { name: 'SOLDECK_SERVICE_URL_SHOP_WORKER', value: 'https://shop-worker-1.us-central1.run.app', value_source: [] };
    const added = describeServiceChanges(view([], [address]), [api, worker(['shop-api'])], [api, worker()]);
    expect(added.lines).toEqual(['Service shop-api, environment variables: adds SOLDECK_SERVICE_URL_SHOP_WORKER (the address of Service shop-worker).']);
    expect(added.outsideChanges).toEqual([]);
    const removed = describeServiceChanges(view([address], []), [api, worker()], [api, worker(['shop-api'])]);
    expect(removed.lines).toEqual(['Service shop-api, environment variables: removes SOLDECK_SERVICE_URL_SHOP_WORKER (it may no longer call Service shop-worker).']);
    expect(removed.outsideChanges).toEqual([]);
  });
});

test('fake cloud: the preview names each permission to call a service, and its removal', async () => {
  const tofu = new FakeOpenTofuExecutionAdapter();
  const first = await tofu.planEnvironment(environment, [api, worker(['shop-api', 'gone'])]);
  expect(first.planOutput).toContain('+ Create Permission to call (Cloud Run invoker) Service shop-worker for Service shop-api');
  expect(first.planOutput).not.toContain('for Service gone');
  await tofu.applyEnvironment(environment, first.planRef);
  const second = await tofu.planEnvironment({ ...environment, changeId: 'change-2' }, [api, worker()]);
  expect(second.planOutput).toContain('- Delete Permission to call (Cloud Run invoker) Service shop-worker for Service shop-api');
});

test('a Service accepts only services of its environment as callers and plans their invoker permission', async () => {
  const { pool, boss, targets, close } = await createHarness();
  try {
    const target = await targets.register({ projectId: 'service-invokers-test', displayName: 'Test', defaultRegion: 'us-central1' });
    const organizationId = DEFAULT_ORGANIZATION_ID;
    const apps = applications(pool, organizationId);
    const app = await apps.createApplication({ name: 'Test app' });
    const env = await apps.createEnvironment(app.id, { reviewChanges: false, name: 'Protected', cloudTargetId: target.id, protectionTier: 'standard' }, new Set(['review_changes_off']));
    const other = await apps.createEnvironment(app.id, { reviewChanges: false, name: 'Other', cloudTargetId: target.id, protectionTier: 'standard' }, new Set(['review_changes_off']));
    const service = managedResources(pool, boss, { actor: 'Admin', organizationId });
    await runStructuralWorker(pool, boss, new FakeOpenTofuExecutionAdapter());

    const shopApi = await service.upsertService(env.id, { ...authenticated, name: 'shop-api' });
    await expect.poll(async () => (await service.getChange(shopApi.change.id)).status, { timeout: WAIT_TIME_MS, interval: 100 }).toBe('succeeded');

    // Edit configuration: a caller must be a service Soldeck created in this environment.
    const spec = { ...authenticated, name: 'lonely' };
    await expect(service.upsertService(other.id, { ...spec, invokers: ['no-such-service'] }))
      .rejects.toThrow(/no-such-service is not a service Soldeck created in this environment/);
    await expect(service.upsertService(other.id, { ...spec, invokers: ['shop-api'] }))
      .rejects.toThrow(/shop-api is not a service Soldeck created in this environment/);
    // The same for an Internal service: its callers must be services of its environment too.
    await expect(service.upsertService(other.id, { ...base, ingress: 'private', name: 'lonely', invokers: ['shop-api'] }))
      .rejects.toThrow(/shop-api is not a service Soldeck created in this environment/);
    expect(await service.listForEnvironment(other.id)).toEqual([]);

    // A service of the same environment is accepted.
    const caller = await service.upsertService(other.id, { ...authenticated, name: 'caller' });
    await expect.poll(async () => (await service.getChange(caller.change.id)).status, { timeout: WAIT_TIME_MS, interval: 100 }).toBe('succeeded');
    const callee = await service.upsertService(other.id, { ...authenticated, name: 'callee', invokers: ['caller'] });
    await expect.poll(async () => (await service.getChange(callee.change.id)).status, { timeout: WAIT_TIME_MS, interval: 100 }).toBe('succeeded');
    expect((await service.getChange(callee.change.id)).planOutput).toContain('+ Create Permission to call (Cloud Run invoker) Service callee for Service caller');
    expect((await service.listForEnvironment(other.id)).find(resource => resource.name === 'callee')?.spec)
      .toMatchObject({ invokers: ['caller'] });
  } finally {
    await close();
  }
});

test('a caller must be a service Soldeck manages here now, and a deleted caller\'s name grants nothing to a new service of that name', async () => {
  const { pool, boss, targets, close } = await createHarness();
  try {
    const target = await targets.register({ projectId: 'service-callers-test', displayName: 'Test', defaultRegion: 'us-central1' });
    const organizationId = DEFAULT_ORGANIZATION_ID;
    const apps = applications(pool, organizationId);
    const app = await apps.createApplication({ name: 'Callers app' });
    const env = await apps.createEnvironment(app.id, { reviewChanges: false, name: 'Callers', cloudTargetId: target.id, protectionTier: 'standard' }, new Set(['review_changes_off']));
    const service = managedResources(pool, boss, { actor: 'Admin', organizationId });
    await runStructuralWorker(pool, boss, new FakeOpenTofuExecutionAdapter());
    const settled = async (changeId: string) => {
      await expect.poll(async () => (await service.getChange(changeId)).status, { timeout: WAIT_TIME_MS, interval: 100 })
        .toMatch(/^(succeeded|awaiting_confirmation)$/);
      if ((await service.getChange(changeId)).status === 'awaiting_confirmation') {
        await service.confirmChange(changeId, await approvalOf(service, changeId, env.name), new Set(['permanent_delete']));
        await expect.poll(async () => (await service.getChange(changeId)).status, { timeout: WAIT_TIME_MS, interval: 100 }).toBe('succeeded');
      }
      return service.getChange(changeId);
    };
    const named = async (name: string) => (await service.listForEnvironment(env.id)).find(resource => resource.name === name)!;

    // A caller that is deleted is taken off the list; a new service of its name gets nothing.
    const caller = await service.upsertService(env.id, { ...authenticated, name: 'caller' });
    await settled(caller.change.id);
    const callee = await service.upsertService(env.id, { ...authenticated, name: 'callee', invokers: ['caller'] });
    await settled(callee.change.id);
    const removal = await service.removeService(env.id, (await named('caller')).id, new Set(['permanent_delete'])) as { change: { id: string } };
    const removed = await settled(removal.change.id);
    expect(removed.planOutput).toContain('- Delete Permission to call (Cloud Run invoker) Service callee for Service caller');
    expect((await named('callee')).spec).not.toHaveProperty('invokers');
    expect((await named('callee')).appliedSpec ?? {}).not.toHaveProperty('invokers');

    const again = await service.upsertService(env.id, { ...authenticated, name: 'caller' });
    const recreated = await settled(again.change.id);
    expect(recreated.planOutput).not.toContain('Permission to call');

    // A service Soldeck adopted, or one it released, has no service account Soldeck made: refused as a caller.
    const adoptedEnv = await apps.createEnvironment(app.id, { reviewChanges: false, name: 'Adopted', cloudTargetId: target.id, protectionTier: 'standard' }, new Set(['review_changes_off']));
    const adopted = await service.upsertService(adoptedEnv.id, { ...authenticated, name: 'adopted' });
    await settled(adopted.change.id);
    await pool.query(`UPDATE managed_resources SET adoption = $2 WHERE environment_id = $1 AND name = 'adopted'`,
      [adoptedEnv.id, { identity: { projectId: 'service-callers-test', region: 'us-central1', nativeName: 'adopted' } }]);
    await expect(service.upsertService(adoptedEnv.id, { ...authenticated, name: 'callee', invokers: ['adopted'] }))
      .rejects.toThrow(/adopted is not a service Soldeck created in this environment/);
    await pool.query(`UPDATE managed_resources SET released_at = clock_timestamp()
      WHERE environment_id = $1 AND name = 'adopted'`, [adoptedEnv.id]);
    await expect(service.upsertService(adoptedEnv.id, { ...authenticated, name: 'callee', invokers: ['adopted'] }))
      .rejects.toThrow(/adopted is not a service Soldeck created in this environment/);

  } finally {
    await close();
  }
});

// A service's own address: the variables a Blueprint lists in `ownUrlEnv` (n8n's N8N_WEBHOOK_URL and
// N8N_EDITOR_BASE_URL) get the service's deterministic run.app URL, built by the OpenTofu module.
describe('the service\'s own address', () => {
  const n8n = (extra: Record<string, unknown> = {}): PlannedResource => ({
    id: 'n8n', resourceType: 'service', spec: parseServiceSpec({ ...authenticated, name: 'demo-n8n', ...extra }),
  });

  it('keeps the variable names each once and sorted, and refuses a reserved name or a plain variable of the same name', () => {
    expect(parseServiceSpec({ ...authenticated, name: 'w', ownUrlEnv: ['N8N_WEBHOOK_URL', 'N8N_EDITOR_BASE_URL', 'N8N_WEBHOOK_URL'] }).ownUrlEnv)
      .toEqual(['N8N_EDITOR_BASE_URL', 'N8N_WEBHOOK_URL']);
    expect(parseServiceSpec({ ...authenticated, name: 'w', ownUrlEnv: [] })).not.toHaveProperty('ownUrlEnv');
    for (const ownUrlEnv of ['A', [1], ['1A'], ['PORT'], ['SOLDECK_X'], Array.from({ length: 11 }, (_, index) => `V${index}`)]) {
      expect(() => parseServiceSpec({ ...authenticated, name: 'w', ownUrlEnv })).toThrow(InvalidManagedResource);
    }
    expect(() => parseServiceSpec({ ...authenticated, name: 'w', ownUrlEnv: ['N8N_WEBHOOK_URL'], env: [{ name: 'N8N_WEBHOOK_URL', value: 'x' }] }))
      .toThrow(/Soldeck sets N8N_WEBHOOK_URL to this service's own address/);
  });

  it('is kept when a save leaves it out (the service form), replaced when a save sends it, and still refuses a clashing variable', () => {
    const stored = n8n({ ownUrlEnv: ['N8N_WEBHOOK_URL'] }).spec;
    const edit = { ...authenticated, name: 'demo-n8n', env: [{ name: 'MINE', value: 'x' }] };
    const kept = withKeptOwnUrlEnv(parseServiceSpec(edit), edit, stored);
    expect(kept).toEqual(parseServiceSpec({ ...edit, ownUrlEnv: ['N8N_WEBHOOK_URL'] }));
    // Same key order as a spec parsed with it, so an unchanged save compares equal.
    expect(JSON.stringify(withKeptOwnUrlEnv(parseServiceSpec(stored), { ...stored, ownUrlEnv: undefined }, stored))).toBe(JSON.stringify(stored));
    const cleared = { ...edit, ownUrlEnv: [] };
    expect(withKeptOwnUrlEnv(parseServiceSpec(cleared), cleared, stored)).not.toHaveProperty('ownUrlEnv');
    const clash = { ...authenticated, name: 'demo-n8n', env: [{ name: 'N8N_WEBHOOK_URL', value: 'https://example.com' }] };
    expect(() => withKeptOwnUrlEnv(parseServiceSpec(clash), clash, stored)).toThrow(/Soldeck sets N8N_WEBHOOK_URL/);
  });

  it('is passed to OpenTofu, and left out for a service without any', () => {
    const variables = buildOpenTofuVariables(environment, [api, n8n({ ownUrlEnv: ['N8N_WEBHOOK_URL', 'N8N_EDITOR_BASE_URL'] })]);
    expect(variables.services.n8n).toMatchObject({ own_url_env: ['N8N_EDITOR_BASE_URL', 'N8N_WEBHOOK_URL'] });
    expect(variables.services.api).not.toHaveProperty('own_url_env');
  });

  it('is Soldeck\'s own variable: never kept as set outside Soldeck, also while it is being dropped', () => {
    const live = new Map([['n8n', [{ name: 'N8N_WEBHOOK_URL', value: 'https://demo-n8n-1.us-central1.run.app' }, { name: 'MINE', value: 'x' }]]]);
    const keptNames = (resource: PlannedResource) => (resource.spec as ServiceSpec & { keptEnv?: { name: string }[] }).keptEnv?.map(item => item.name);
    expect(keptNames(keepOutsideServiceEnv([n8n({ ownUrlEnv: ['N8N_WEBHOOK_URL'] })], [], live)[0])).toEqual(['MINE']);
    expect(keptNames(keepOutsideServiceEnv([n8n()], [n8n({ ownUrlEnv: ['N8N_WEBHOOK_URL'] })], live)[0])).toEqual(['MINE']);
    // Without it, a variable of that name was set outside Soldeck and is kept.
    expect(keptNames(keepOutsideServiceEnv([n8n()], [], live)[0])).toEqual(['N8N_WEBHOOK_URL', 'MINE']);
  });

  it('says in the preview that the variable holds the service\'s address, and sets it back when changed outside Soldeck', () => {
    const container = (env: unknown[]) => ({
      template: [{ labels: {}, scaling: [{ min_instance_count: 0, max_instance_count: 3 }], containers: [{ env }], volumes: [] }],
    });
    const view = (before: unknown[], after: unknown[]): TofuPlanView => ({
      format_version: '1.2', planned_values: { root_module: { resources: [] } },
      resource_changes: [{
        address: 'google_cloud_run_v2_service.services["n8n"]', type: 'google_cloud_run_v2_service', mode: 'managed',
        name: 'services', index: 'n8n', change: { actions: ['update'], before: container(before), after: container(after) },
      } as never],
    });
    const address = { name: 'N8N_WEBHOOK_URL', value: 'https://demo-n8n-1.us-central1.run.app', value_source: [] };
    const withIt = n8n({ ownUrlEnv: ['N8N_WEBHOOK_URL'] });
    const added = describeServiceChanges(view([], [address]), [withIt], [n8n()]);
    expect(added.lines).toEqual(['Service demo-n8n, environment variables: adds N8N_WEBHOOK_URL (the address of this service).']);
    expect(added.outsideChanges).toEqual([]);
    // Unchanged: nothing to say, so it never reads as changed outside Soldeck.
    expect(describeServiceChanges(view([address], [address]), [withIt], [withIt]).lines).toEqual([]);
    const changed = describeServiceChanges(view([{ ...address, value: 'https://elsewhere.example' }], [address]), [withIt], [withIt]);
    expect(changed.outsideChanges).toEqual(['Service demo-n8n: the variable N8N_WEBHOOK_URL was changed outside Soldeck. This change sets it back to the address of this service.']);
    const removed = describeServiceChanges(view([address], []), [n8n()], [withIt]);
    expect(removed.lines).toEqual(['Service demo-n8n, environment variables: removes N8N_WEBHOOK_URL (the address of this service).']);
    expect(removed.outsideChanges).toEqual([]);
  });

  it('is named in the preview of the first creation too, in the real and the fake preview', async () => {
    // A create has no "before", and its create line lists no variables: the Service sentence names them.
    const created: TofuPlanView = {
      format_version: '1.2', planned_values: { root_module: { resources: [] } },
      resource_changes: [{
        address: 'google_cloud_run_v2_service.services["n8n"]', type: 'google_cloud_run_v2_service', mode: 'managed',
        name: 'services', index: 'n8n', change: { actions: ['create'], before: null, after: { template: [{ containers: [{ env: [] }] }] } },
      } as never],
    };
    const both = n8n({ ownUrlEnv: ['N8N_WEBHOOK_URL', 'N8N_EDITOR_BASE_URL'] });
    const line = 'Service demo-n8n, environment variables: adds N8N_EDITOR_BASE_URL (the address of this service), '
      + 'N8N_WEBHOOK_URL (the address of this service).';
    expect(describeServiceChanges(created, [both], [])).toMatchObject({ lines: [line], outsideChanges: [] });
    expect(describeServiceChanges(created, [n8n()], []).lines).toEqual([]);
    const tofu = new FakeOpenTofuExecutionAdapter();
    const first = await tofu.planEnvironment({ ...environment, changeId: 'own-1', resourceId: 'n8n' }, [both]);
    expect(first.planOutput.split('\n')).toContain(line);
    // Once it exists, an edit that leaves the variables as they are says nothing about them.
    await tofu.applyEnvironment({ ...environment, changeId: 'own-1', resourceId: 'n8n' }, first.planRef);
    expect((await tofu.planEnvironment({ ...environment, changeId: 'own-2', resourceId: 'n8n' }, [both])).planOutput).not.toContain('the address of this service');
  });
});

test('saving a service keeps the variables that get its own address, and refuses a plain variable or a Secret of the same name', async () => {
  const { pool, boss, targets, close } = await createHarness();
  try {
    const target = await targets.register({ projectId: 'service-own-url-test', displayName: 'Test', defaultRegion: 'us-central1' });
    const organizationId = DEFAULT_ORGANIZATION_ID;
    const apps = applications(pool, organizationId);
    const app = await apps.createApplication({ name: 'Own address app' });
    const env = await apps.createEnvironment(app.id, { reviewChanges: false, name: 'Own', cloudTargetId: target.id, protectionTier: 'standard' }, new Set(['review_changes_off']));
    const service = managedResources(pool, boss, { actor: 'Admin', organizationId });
    await runStructuralWorker(pool, boss, new FakeOpenTofuExecutionAdapter());
    const settled = (changeId: string) => expect.poll(async () => (await service.getChange(changeId)).status, { timeout: WAIT_TIME_MS, interval: 100 }).toBe('succeeded');
    const stored = async () => (await service.listForEnvironment(env.id)).find(resource => resource.name === 'demo-n8n')!.spec;

    const created = await service.upsertService(env.id, { ...authenticated, name: 'demo-n8n', ownUrlEnv: ['N8N_WEBHOOK_URL', 'N8N_EDITOR_BASE_URL'] });
    await settled(created.change.id);
    // Edit configuration sends the variables without ownUrlEnv: it is kept.
    const edited = await service.upsertService(env.id, { ...authenticated, name: 'demo-n8n', env: [{ name: 'MINE', value: 'x' }] });
    await settled(edited.change.id);
    expect(await stored()).toMatchObject({ env: [{ name: 'MINE', value: 'x' }], ownUrlEnv: ['N8N_EDITOR_BASE_URL', 'N8N_WEBHOOK_URL'] });
    await expect(service.upsertService(env.id, { ...authenticated, name: 'demo-n8n', env: [{ name: 'N8N_WEBHOOK_URL', value: 'x' }] }))
      .rejects.toThrow(/Soldeck sets N8N_WEBHOOK_URL to this service's own address/);
    // A Secret bound to it under one of these names is refused too.
    await pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, status)
      VALUES ($1, $2, 'secret', 'n8n-webhook-url', $3, 'healthy')`,
    [organizationId, env.id, { name: 'n8n-webhook-url', boundWorkloads: ['demo-n8n'], hasValue: true }]);
    await expect(service.upsertService(env.id, { ...authenticated, name: 'demo-n8n' })).rejects.toThrow(/N8N_WEBHOOK_URL/);
  } finally {
    await close();
  }
});
