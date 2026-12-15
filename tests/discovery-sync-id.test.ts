import { afterAll, beforeAll, expect, test } from 'vitest';
import { type DiscoveryScanContext } from '../packages/core/src/external-resources';
import { FakeExternalResourceDiscoveryAdapter } from '../packages/core/src/fakes/external-resources';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { externalResources, runDiscoveryWorker } from '../packages/db/src/external-resources';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

let harness: Awaited<ReturnType<typeof createHarness>>;

beforeAll(async () => {
  harness = await createHarness();
});

afterAll(async () => {
  await harness?.close();
});

test('both scans of a sync carry its discoveryId, so they can share their Google reads; the next sync carries its own', async () => {
  const fake = new FakeExternalResourceDiscoveryAdapter();
  const seen: Array<{ scan: string; syncId?: string }> = [];
  await runDiscoveryWorker(harness.pool, harness.boss, {
    observeExternalResource: fake.observeExternalResource.bind(fake),
    async discoverExternalResources(target, context?: DiscoveryScanContext) {
      seen.push({ scan: 'inventory', syncId: context?.syncId });
      const scan = await fake.discoverExternalResources(target);
      // Cloud Run off, as the worker records it (apiOffCoverage).
      return { ...scan, coverage: scan.coverage.map(entry => entry.resourceType === 'service' && entry.scope === '*' ? {
        resourceType: 'service' as const, scope: '*', status: 'unavailable' as const, count: 0, service: 'run.googleapis.com',
        enableCommand: `gcloud services enable run.googleapis.com --project=${target.projectId}`,
        message: 'Cloud Run services were not read: the run.googleapis.com API is turned off in this project.',
      } : entry) };
    },
  }, async (target, context) => {
    seen.push({ scan: 'architecture', syncId: context.syncId });
    return { projectId: target.projectId, discoveredAt: new Date().toISOString(),
      coverage: [{ source: 'compute.networks', status: 'complete', count: 0 }], nodes: [], edges: [] };
  });
  const target = await harness.targets.register({ projectId: 'sync-id-project', displayName: 'Sync id', defaultRegion: 'us-central1' });
  const service = externalResources(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);

  const finished = async (discoveryId: string) => {
    const run = await service.readDiscoveryRun(target.id, discoveryId);
    return !['queued', 'running'].includes(run.inventory.status) && !['queued', 'running'].includes(run.architecture.status);
  };
  const first = (await service.requestDiscovery(target.id)).discoveryId;
  await expect.poll(() => finished(first), { timeout: WAIT_TIME_MS }).toBe(true);
  const second = (await service.requestDiscovery(target.id)).discoveryId;
  await expect.poll(() => finished(second), { timeout: WAIT_TIME_MS }).toBe(true);

  expect(second).not.toBe(first);
  for (const syncId of [first, second]) {
    expect(seen.filter(entry => entry.syncId === syncId).map(entry => entry.scan).sort()).toEqual(['architecture', 'inventory']);
  }
  expect(seen.every(entry => entry.syncId === first || entry.syncId === second)).toBe(true);

  // What the existing-resources list reads (`inventoryCoverage` on GET /api/external-resources?cloudTargetId=):
  // per kind its status, sentence, the API that is off and the command that turns it on.
  const coverage = await service.readInventoryCoverage(target.id);
  expect(coverage?.discoveryId).toBe(second);
  expect(coverage?.gaps).toContainEqual({
    resourceType: 'service', scope: '*', status: 'unavailable', count: 0, service: 'run.googleapis.com',
    enableCommand: 'gcloud services enable run.googleapis.com --project=sync-id-project',
    message: 'Cloud Run services were not read: the run.googleapis.com API is turned off in this project.',
  });
});
