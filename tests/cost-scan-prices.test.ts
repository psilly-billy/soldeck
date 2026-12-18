/**
 * The cost scan prices what it finds in Google Cloud from the same bundled price table as the forms,
 * not from fixed guesses. What is charged only by use gets no amount.
 *
 * The fake answers follow Google's list responses: Cloud SQL Admin `instances.list` items (`settings.tier`,
 * `settings.availabilityType`, `settings.dataDiskSizeGb` as a string), Cloud Run v2 `services` with
 * `template.scaling.minInstanceCount` and container `resources.limits`, and a Cloud Storage bucket list.
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { regionPrices } from '../packages/core/src';
import { GcpCloudAuditAdapter } from '../packages/gcp/src/gcp-cloud-audit-adapter';
import { resetQuotaProjectMemory, userCredentials } from '../packages/gcp/src/gcp-user-credentials';

beforeEach(() => {
  resetQuotaProjectMemory();
  vi.spyOn(userCredentials, 'getAccessToken').mockResolvedValue('token');
  vi.spyOn(userCredentials, 'signedInAccount').mockResolvedValue('someone@example.com');
});
afterEach(() => { vi.restoreAllMocks(); });

const PROJECT = 'example-project';
const json = (body: unknown) => Response.json(body);

test('the cost scan prices databases and warm services from the price table', async () => {
  const fetchImpl = vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/locations/-/services')) {
      return json({ services: [
        {
          name: `projects/${PROJECT}/locations/us-central1/services/warm`,
          conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }],
          template: { scaling: { minInstanceCount: 1 }, containers: [{ image: 'us-docker.pkg.dev/cloudrun/container/hello', resources: { limits: { cpu: '1', memory: '512Mi' }, cpuIdle: true } }] },
        },
        {
          // CPU always allocated: Cloud Run leaves `cpuIdle` out when it is false.
          name: `projects/${PROJECT}/locations/us-central1/services/running`,
          conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }],
          template: { scaling: { minInstanceCount: 1 }, containers: [{ image: 'docker.io/n8nio/n8n', resources: { limits: { cpu: '1', memory: '2Gi' } } }] },
        },
        {
          name: `projects/${PROJECT}/locations/us-central1/services/idle`,
          conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }],
          template: { scaling: {}, containers: [{ image: 'us-docker.pkg.dev/cloudrun/container/hello', resources: { limits: { cpu: '1000m', memory: '512Mi' } } }] },
        },
      ] });
    }
    if (url.endsWith('/locations')) return json({ locations: [{ locationId: 'us-central1' }] });
    if (/\/locations\/[^/]+\/jobs/.test(url)) return json({ jobs: [] });
    if (url.includes('/instances')) {
      return json({ items: [{
        name: 'orders', region: 'us-central1', state: 'RUNNABLE', databaseVersion: 'POSTGRES_16',
        connectionName: `${PROJECT}:us-central1:orders`,
        settings: { tier: 'db-custom-2-7680', availabilityType: 'REGIONAL', dataDiskSizeGb: '20', storageAutoResize: true, userLabels: {} },
      }] });
    }
    if (url.includes('/secrets')) return json({ secrets: [] });
    if (url.includes('storage.googleapis.com')) return json({ items: [{ name: 'uploads-bucket', location: 'US-CENTRAL1', storageClass: 'STANDARD' }] });
    throw new Error(`Unexpected request: ${url}`);
  });

  const items = await new GcpCloudAuditAdapter({ fetchImpl }).auditCloudTarget({
    organizationId: 'org-1', cloudTargetId: 'target-1', projectId: PROJECT, defaultRegion: 'us-central1',
    managedResources: [], externalResources: [],
  });
  const byName = new Map(items.map(item => [item.nativeName, item]));
  const p = regionPrices('us-central1')!;
  // 2 vCPU and 7.5 GiB at Regional HA rates, and 20 GB of HA SSD: about $204, not a fixed $90.
  expect(byName.get('orders')?.estimatedMonthlyUsd).toBeCloseTo(2 * p.sqlVcpuHa + 7.5 * p.sqlMemoryGibHa + 20 * p.sqlSsdGibHa, 1);
  expect(byName.get('orders')?.estimatedMonthlyUsd).toBeCloseTo(204.05, 1);
  // One warm instance, 1 vCPU and 0.5 GiB idle all month: about $10, not a fixed $12.
  expect(byName.get('warm')?.estimatedMonthlyUsd).toBeCloseTo(9.86, 1);
  // One instance with CPU always allocated, 1 vCPU and 2 GiB at the instance-based rate all month: about $58.
  expect(byName.get('running')?.estimatedMonthlyUsd).toBeCloseTo((p.runInstanceVcpuSecond + 2 * p.runInstanceGibSecond) * 730 * 3600, 1);
  expect(byName.get('running')?.estimatedMonthlyUsd).toBeCloseTo(57.82, 1);
  // Charged by use: billable, but no made-up amount.
  expect(byName.get('idle')).toMatchObject({ billable: true });
  expect(byName.get('idle')?.estimatedMonthlyUsd).toBeUndefined();
  expect(byName.get('uploads-bucket')?.estimatedMonthlyUsd).toBeUndefined();
});

test('a machine type or region without a list price gets no amount and a note that says why', async () => {
  const fetchImpl = vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/locations/-/services')) return json({ services: [] });
    if (url.endsWith('/locations')) return json({ locations: [{ locationId: 'us-central1' }] });
    if (/\/locations\/[^/]+\/jobs/.test(url)) return json({ jobs: [] });
    if (url.includes('/instances')) {
      return json({ items: [
        {
          name: 'plus', region: 'us-central1', state: 'RUNNABLE', databaseVersion: 'POSTGRES_16', connectionName: `${PROJECT}:us-central1:plus`,
          settings: { tier: 'db-perf-optimized-N-2', edition: 'ENTERPRISE_PLUS', availabilityType: 'ZONAL', dataDiskSizeGb: '10', userLabels: {} },
        },
        {
          name: 'c4a', region: 'us-central1', state: 'RUNNABLE', databaseVersion: 'POSTGRES_16', connectionName: `${PROJECT}:us-central1:c4a`,
          settings: { tier: 'db-c4a-highmem-4', edition: 'ENTERPRISE_PLUS', availabilityType: 'ZONAL', dataDiskSizeGb: '10', userLabels: {} },
        },
      ] });
    }
    if (url.includes('/secrets')) return json({ secrets: [] });
    if (url.includes('storage.googleapis.com')) return json({ items: [{ name: 'multi-region-bucket', location: 'US', storageClass: 'STANDARD' }] });
    throw new Error(`Unexpected request: ${url}`);
  });
  const items = await new GcpCloudAuditAdapter({ fetchImpl }).auditCloudTarget({
    organizationId: 'org-1', cloudTargetId: 'target-1', projectId: PROJECT, defaultRegion: 'us-central1',
    managedResources: [], externalResources: [],
  });
  const byName = new Map(items.map(item => [item.nativeName, item]));
  const p = regionPrices('us-central1')!;
  // Enterprise Plus N2 at its own listed rates: 2 vCPU and 16 GiB, plus 10 GB SSD.
  expect(byName.get('plus')?.estimatedMonthlyUsd).toBeCloseTo(2 * p.sqlPlusVcpu + 16 * p.sqlPlusMemoryGib + 10 * p.sqlSsdGib, 1);
  expect(byName.get('plus')?.notes).toBeUndefined();
  expect(byName.get('c4a')).toMatchObject({ billable: true, notes: 'No amount: Soldeck has no list price for the Cloud SQL machine type db-c4a-highmem-4.' });
  expect(byName.get('c4a')?.estimatedMonthlyUsd).toBeUndefined();
  // A multi-region bucket is charged by use: billable, no amount, no note.
  expect(byName.get('multi-region-bucket')?.estimatedMonthlyUsd).toBeUndefined();
  expect(byName.get('multi-region-bucket')?.notes).toBeUndefined();
});
