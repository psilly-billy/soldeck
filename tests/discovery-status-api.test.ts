import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { getDiscoveryStatus, triggerDiscovery } from '../apps/web/src/external-resources-api';
import type { ActorContext } from '../packages/core/src/actor';
import { type DiscoveredExternalResource, type ExternalResourceScan } from '../packages/core/src/external-resources';
import { FakeExternalResourceDiscoveryAdapter } from '../packages/core/src/fakes/external-resources';
import { DEFAULT_ORGANIZATION_ID, externalResources, runDiscoveryWorker } from '../packages/db/src/index';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

test('reports independent durable phases and scopes status to the organization and target', async () => {
  const harness = await createHarness();
  let releaseArchitecture!: () => void;
  const blocked = new Promise<void>(resolve => { releaseArchitecture = resolve; });
  try {
    const target = await harness.targets.register({
      projectId: 'discovery-status-test', displayName: 'Status test', defaultRegion: 'us-central1',
    });
    const adapter = new FakeExternalResourceDiscoveryAdapter();
    adapter.setDiscoveredResources(target, [{
      resourceType: 'service', nativeName: 'api', region: 'us-central1', status: 'active', metadata: {},
    }]);
    const get = async (actor: ActorContext) => externalResources(harness.pool, harness.boss, actor);
    const otherOrganization: typeof get = actor => get({ ...actor, organizationId: randomUUID() });
    const request = (method = 'GET') => new Request('http://localhost/api/cloud-targets', { method });
    const queued = await triggerDiscovery(target.id, request('POST'), get);
    expect(queued.status).toBe(202);
    const { discoveryId } = await queued.json();
    const status = () => getDiscoveryStatus(target.id, discoveryId, request(), get);
    expect((await getDiscoveryStatus(target.id, discoveryId, request(), otherOrganization)).status).toBe(404);
    expect((await getDiscoveryStatus('invalid', discoveryId, request(), get)).status).toBe(404);
    expect((await getDiscoveryStatus(target.id, randomUUID(), request(), get)).status).toBe(404);
    const pending = await status();
    expect(pending.status).toBe(200);
    expect(pending.headers.get('cache-control')).toBe('no-store');
    expect(await pending.json()).toMatchObject({
      discoveryId, cloudTargetId: target.id, requestedAt: expect.any(String),
      inventory: { status: 'queued', startedAt: null, completedAt: null, errorMessage: null, coverage: [] },
      architecture: { status: 'queued', startedAt: null, completedAt: null, errorMessage: null },
    });
    await runDiscoveryWorker(harness.pool, harness.boss, adapter, async () => {
      await blocked;
      throw new Error('private upstream details');
    });
    await expect.poll(async () => (await (await status()).json()), { timeout: WAIT_TIME_MS }).toMatchObject({
      inventory: { status: 'succeeded', startedAt: expect.any(String), completedAt: expect.any(String),
        coverage: expect.arrayContaining([expect.objectContaining({ resourceType: 'service', count: 1, status: 'complete' })]) },
      architecture: { status: 'running', completedAt: null },
    });
    await expect(externalResources(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID).listForCloudTarget(target.id))
      .resolves.toMatchObject([{ nativeName: 'api' }]);
    releaseArchitecture();
    await expect.poll(async () => {
      const result = await status();
      return { status: result.status, body: await result.json() };
    }, { timeout: WAIT_TIME_MS }).toMatchObject({
      status: 200, body: { architecture: { status: 'failed', completedAt: expect.any(String),
        errorMessage: 'The architecture scan could not be completed.' }, inventory: { status: 'succeeded' } },
    });
    const failure = await getDiscoveryStatus(target.id, discoveryId, request(), async () => {
      throw new Error('private database details');
    });
    expect(failure.status).toBe(500);
    expect(await failure.json()).toMatchObject({
      error: 'Discovery status could not be loaded.',
      requestId: expect.any(String),
    });
  } finally {
    releaseArchitecture();
    await harness.close();
  }
});

test('updates observed inventory and deletes only in completely listed scopes', async () => {
  const harness = await createHarness();
  try {
    const target = await harness.targets.register({
      projectId: 'partial-inventory-test', displayName: 'Partial inventory', defaultRegion: 'us-central1',
    });
    const adapter = new FakeExternalResourceDiscoveryAdapter();
    const item = (resourceType: DiscoveredExternalResource['resourceType'], nativeName: string, region = 'us-central1') =>
      ({ resourceType, nativeName, region, status: 'active', metadata: {} });
    adapter.setDiscoveredResources(target, [
      item('service', 'legacy-service'), item('database', 'old-database'), item('secret', 'legacy-secret'),
      item('job', 'old-job'), item('job', 'unread-job', 'asia-northeast1'),
    ]);
    let override: ExternalResourceScan | undefined;
    await runDiscoveryWorker(harness.pool, harness.boss, {
      discoverExternalResources: async target => override ?? adapter.discoverExternalResources(target),
      observeExternalResource: adapter.observeExternalResource.bind(adapter),
    });
    const store = externalResources(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);
    const first = await store.requestDiscovery(target.id);
    await expect.poll(() => store.readDiscoveryRun(target.id, first.discoveryId), { timeout: WAIT_TIME_MS }).toMatchObject({
      inventory: { status: 'succeeded' }, architecture: { status: 'skipped' },
    });
    override = {
      resources: [item('database', 'new-database')],
      coverage: [
        { resourceType: 'database', scope: '*', status: 'complete', count: 1, message: null },
        { resourceType: 'service', scope: '*', status: 'denied', count: 0, message: 'Permission denied.' },
        { resourceType: 'job', scope: '*', status: 'complete', count: 2, message: null },
        { resourceType: 'job', scope: 'us-central1', status: 'complete', count: 0, message: null },
        { resourceType: 'job', scope: 'asia-northeast1', status: 'failed', count: 0, message: 'Listing failed.' },
      ],
    };
    const second = await store.requestDiscovery(target.id);
    await expect.poll(() => store.readDiscoveryRun(target.id, second.discoveryId), { timeout: WAIT_TIME_MS }).toMatchObject({
      inventory: { status: 'partial', coverage: override.coverage },
    });
    expect((await store.listForCloudTarget(target.id)).map(resource => resource.nativeName).sort())
      .toEqual(['legacy-secret', 'legacy-service', 'new-database', 'unread-job']);
  } finally {
    await harness.close();
  }
});

test('an older overlapping run cannot overwrite the inventory or snapshot committed by a newer run', async () => {
  const harness = await createHarness();
  let releaseOlder!: () => void;
  const olderBlocked = new Promise<void>(resolve => { releaseOlder = resolve; });
  try {
    const target = await harness.targets.register({
      projectId: 'overlapping-discovery-test', displayName: 'Overlapping discovery', defaultRegion: 'us-central1',
    });
    const adapter = new FakeExternalResourceDiscoveryAdapter();
    let scans = 0;
    let architectureScans = 0;
    const runWorkers = () => runDiscoveryWorker(harness.pool, harness.boss, {
      async discoverExternalResources(target) {
        const name = ++scans === 1 ? 'older' : 'newer';
        if (name === 'older') await olderBlocked;
        const scan = await adapter.discoverExternalResources(target);
        return { ...scan, resources: [{ resourceType: 'service', nativeName: name, region: 'us-central1', status: 'active', metadata: {} }] };
      },
      observeExternalResource: adapter.observeExternalResource.bind(adapter),
    }, async target => {
      const name = ++architectureScans === 1 ? 'older' : 'newer';
      if (name === 'older') await olderBlocked;
      return {
        projectId: target.projectId, discoveredAt: new Date().toISOString(),
        nodes: [{ id: name, kind: 'network', name }], edges: [],
        coverage: [{ source: 'compute.networks', status: 'complete', count: 1 }],
      };
    });
    const store = externalResources(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);
    await runWorkers();
    const older = await store.requestDiscovery(target.id);
    await expect.poll(() => [scans, architectureScans], { timeout: WAIT_TIME_MS }).toEqual([1, 1]);

    await runWorkers();
    const newer = await store.requestDiscovery(target.id);
    await expect.poll(() => store.readDiscoveryRun(target.id, newer.discoveryId), { timeout: WAIT_TIME_MS }).toMatchObject({
      inventory: { status: 'succeeded' }, architecture: { status: 'succeeded' },
    });
    await expect(store.readArchitecture(target.id)).resolves.toMatchObject({ nodes: [{ name: 'newer' }] });
    await expect(harness.pool.query('SELECT 1 FROM discovery_comparisons WHERE discovery_id = $1', [newer.discoveryId]))
      .resolves.toMatchObject({ rowCount: 0 });

    releaseOlder();
    await expect.poll(() => store.readDiscoveryRun(target.id, older.discoveryId), { timeout: WAIT_TIME_MS }).toMatchObject({
      inventory: { status: 'skipped' }, architecture: { status: 'skipped' },
    });
    await expect(harness.pool.query(`
      SELECT s.inventory_status, c.previous_discovery_id, c.changes, c.scope_results
      FROM discovery_snapshots s JOIN discovery_comparisons c USING (organization_id, cloud_target_id, discovery_id)
      WHERE s.cloud_target_id = $1 ORDER BY s.requested_at`, [target.id])).resolves.toMatchObject({
      rows: [
        { inventory_status: 'skipped', changes: [] },
        { inventory_status: 'succeeded', previous_discovery_id: older.discoveryId, changes: [],
          scope_results: expect.arrayContaining([{ resourceType: 'service', scope: '*', status: 'unknown' }]) },
      ],
    });
    await expect(store.listForCloudTarget(target.id)).resolves.toMatchObject([{ nativeName: 'newer' }]);
    await expect(store.readArchitecture(target.id)).resolves.toMatchObject({ nodes: [{ name: 'newer' }] });
  } finally {
    releaseOlder();
    await harness.close();
  }
});
