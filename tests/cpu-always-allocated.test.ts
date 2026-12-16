import { describe, expect, it } from 'vitest';
import { parseServiceSpec, InvalidManagedResource } from '../packages/core/src/managed-resources';
import { expandBlueprint } from '../packages/core/src/blueprints';
import { fakeCreateLines } from '../packages/core/src/fakes/plan-setting-lines';
import { estimateResourceCost } from '../packages/core/src/cost-estimate';
import { buildOpenTofuVariables } from '../apps/worker/src/opentofu-variables';
import { buildSpec, initialValues } from '../apps/web/src/components/workspace/resource-form-model';
import type { WorkspaceResource } from '../apps/web/src/components/workspace/model';

// In a real project, n8n behind request-based CPU never became usable: between requests its start-up
// work, task runner (expired grant token) and database pool (connection time-outs) stalled. With CPU
// always allocated (n8n's own Cloud Run guide: --no-cpu-throttling) the same image started in
// 20 seconds. So a service can ask for CPU between requests, and the n8n Blueprint does.
const base = {
  name: 'flow', port: 5678, cpuPreset: '1', memoryPreset: '2Gi', minInstances: 0, maxInstances: 1,
  ingress: 'public', computeDriver: 'cloud_run',
} as const;
const target = { organizationId: 'org', environmentId: 'env', projectId: 'project', region: 'europe-west1' };

describe('CPU always allocated on a service', () => {
  it('is stored only when on, so every existing service spec stays exactly as it was', () => {
    expect(parseServiceSpec(base)).not.toHaveProperty('cpuAlwaysAllocated');
    expect(parseServiceSpec({ ...base, cpuAlwaysAllocated: false })).toEqual(parseServiceSpec(base));
    expect(parseServiceSpec({ ...base, cpuAlwaysAllocated: true })).toMatchObject({ cpuAlwaysAllocated: true });
    expect(() => parseServiceSpec({ ...base, cpuAlwaysAllocated: 'yes' })).toThrow(InvalidManagedResource);
  });

  it('reaches OpenTofu only when on', () => {
    const variables = buildOpenTofuVariables(target, [
      { id: 'on', resourceType: 'service', spec: parseServiceSpec({ ...base, cpuAlwaysAllocated: true }) },
      { id: 'off', resourceType: 'service', spec: parseServiceSpec({ ...base, name: 'web' }) },
    ]) as { services: Record<string, Record<string, unknown>> };
    expect(variables.services.on).toMatchObject({ cpu_always_allocated: true });
    expect(variables.services.off).not.toHaveProperty('cpu_always_allocated');
  });

  it('is on for the n8n Blueprint main service only', () => {
    const n8n = expandBlueprint('n8n-automation', { stackPrefix: 'flow' }, '9d0c1f2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f');
    expect(n8n.find(resource => resource.key === 'n8n')?.spec).toMatchObject({ cpuAlwaysAllocated: true });
    const umami = expandBlueprint('self-hosted-analytics', { stackPrefix: 'stats' }, '9d0c1f2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f');
    expect(umami.find(resource => resource.resourceType === 'service')?.spec).not.toHaveProperty('cpuAlwaysAllocated');
  });

  it('survives saving the service from the resource form, and can be turned off there', () => {
    const resource = { name: 'flow', managed: { spec: { ...base, cpuAlwaysAllocated: true }, appliedSpec: {} } } as unknown as WorkspaceResource;
    const values = initialValues(resource);
    expect(values.cpuAlwaysAllocated).toBe(true);
    expect(parseServiceSpec(buildSpec('service', values))).toMatchObject({ cpuAlwaysAllocated: true });
    expect(parseServiceSpec(buildSpec('service', { ...values, cpuAlwaysAllocated: false }))).not.toHaveProperty('cpuAlwaysAllocated');
    expect(initialValues().cpuAlwaysAllocated).toBe(false);
  });

  it('is named in the cost estimate: charged for all the time an instance runs', () => {
    const on = estimateResourceCost({ resourceType: 'service', spec: { ...base, cpuAlwaysAllocated: true } }, 'europe-west1');
    expect(on).toMatchObject({ monthlyUsd: 0 });
    expect((on as { byUse: string }).byUse).toContain('all the time an instance runs');
    const off = estimateResourceCost({ resourceType: 'service', spec: base }, 'europe-west1');
    expect((off as { byUse: string }).byUse).toBe('Requests, and CPU and memory while instances handle them, are charged by use. It scales to zero when idle.');
    const warm = estimateResourceCost({ resourceType: 'service', spec: { ...base, minInstances: 1, cpuAlwaysAllocated: true } }, 'europe-west1');
    expect((warm as { byUse: string }).byUse).toContain('cost more than shown');
  });

  it("is named in the fake preview's create line as the real one names it, and only when on", () => {
    expect(fakeCreateLines('service', { ...parseServiceSpec({ ...base, cpuAlwaysAllocated: true }) }).join(' ')).toContain('CPU allocated: always');
    expect(fakeCreateLines('service', { ...parseServiceSpec(base) }).join(' ')).not.toContain('CPU allocated');
  });
});

describe('point-in-time recovery in the fake preview', () => {
  it('names the choice on a new database, on or off', () => {
    expect(fakeCreateLines('database', { postgresVersion: 'POSTGRES_16', tierPreset: 'micro', pointInTimeRecovery: true }).join(' '))
      .toContain('Point-in-time recovery: on');
    expect(fakeCreateLines('database', { postgresVersion: 'POSTGRES_16', tierPreset: 'micro', pointInTimeRecovery: false }).join(' '))
      .toContain('Point-in-time recovery: off');
  });
});
