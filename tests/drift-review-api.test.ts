import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { getDiscoverySchedule, listDriftReviewItems, transitionDriftReviewItem, updateDiscoverySchedule } from '../apps/web/src/drift-review-api';
import { FakeExternalResourceDiscoveryAdapter } from '../packages/core/src/fakes/external-resources';
import { driftReview, externalResources, runDiscoveryWorker } from '../packages/db/src/index';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

test('scopes pages, preserves retry notes, and keeps disconnected history readable', async () => {
  const harness = await createHarness();
  try {
    const target = await harness.targets.register({
      projectId: 'drift-review-api-test', displayName: 'Test project', defaultRegion: 'us-central1',
    });
    const id = target.id;
    const request = (query = '', method = 'GET', body?: object) =>
      new Request('http://localhost/api/queue' + query, { method, body: body && JSON.stringify(body) });
    const get = async (actor: Parameters<typeof driftReview>[1]) => driftReview(harness.pool, actor);
    const patch = (body: object) => updateDiscoverySchedule(id, request('', 'PATCH', body), get);
    expect(await (await getDiscoverySchedule(id, request(), get)).json())
      .toMatchObject({ cloudTargetId: id, enabled: false, intervalMinutes: 1440, nextRunAt: null });
    expect((await patch({})).status).toBe(400);
    expect((await patch({ intervalMinutes: 14 })).status).toBe(400);
    expect(await (await patch({ enabled: true, intervalMinutes: 60 })).json())
      .toMatchObject({ enabled: true, intervalMinutes: 60, nextRunAt: expect.any(String) });
    expect((await listDriftReviewItems(id, request(), actor => get({ ...actor, organizationId: randomUUID() }))).status).toBe(404);

    const adapter = new FakeExternalResourceDiscoveryAdapter();
    await runDiscoveryWorker(harness.pool, harness.boss, adapter);
    const store = externalResources(harness.pool, harness.boss, target.organizationId);
    const scan = async () => {
      const { discoveryId } = await store.requestDiscovery(id);
      await expect.poll(() => store.readDiscoveryRun(id, discoveryId), { timeout: WAIT_TIME_MS })
        .toMatchObject({ inventory: { status: 'succeeded' } });
    };
    await scan();
    adapter.setDiscoveredResources(target, ['api', 'worker'].map(nativeName => ({
      resourceType: 'service', region: 'us-central1', nativeName, status: 'active', metadata: {},
    })));
    await scan();
    const list = (query = '') => listDriftReviewItems(id, request(query), get);
    expect((await list('?cursor=broken')).status).toBe(400);
    expect((await list('?limit=101')).status).toBe(400);
    const first = await (await list('?status=open&limit=1')).json();
    expect(first).toMatchObject({ nextCursor: expect.any(String), items: [{ status: 'open', version: 1, links: {
      consoleUrl: expect.stringContaining('https://console.cloud.google.com/'), remediationHref: null,
      inspectHref: expect.stringMatching(/^\/services\/external\//),
    } }] });
    const second = await (await list('?limit=1&cursor=' + first.nextCursor)).json();
    expect(second.nextCursor).toBeNull();
    expect(second.items).toHaveLength(1);
    const item = first.items[0];
    expect(second.items[0].id).not.toBe(item.id);
    const update = (status: 'acknowledged' | 'investigating' | 'resolved', expectedVersion: number, note?: string) =>
      transitionDriftReviewItem(item.id, request('', 'POST', { expectedVersion, note }), get, status);
    expect((await update('acknowledged', 1)).status).toBe(200);
    expect((await update('investigating', 1)).status).toBe(409);
    expect((await update('resolved', 2, '  ')).status).toBe(400);
    expect(await (await update('resolved', 2, 'Reviewed with owner.')).json())
      .toMatchObject({ status: 'resolved', version: 3, resolutionNote: 'Reviewed with owner.' });
    expect(await (await update('resolved', 2, 'Do not replace.')).json())
      .toMatchObject({ status: 'resolved', version: 3, resolutionNote: 'Reviewed with owner.' });
    expect((await update('investigating', 3)).status).toBe(409);

    // Managed resources that drift link to the Resources tab with their resource kind filter.
    const { rows: [application] } = await harness.pool.query(
      "INSERT INTO applications (organization_id, name) VALUES ($1, 'app') RETURNING id",
      [target.organizationId],
    );
    const { rows: [environment] } = await harness.pool.query(`
      INSERT INTO environments (organization_id, application_id, cloud_target_id, name, protection_tier)
      VALUES ($1, $2, $3, 'prod', 'standard') RETURNING id`,
    [target.organizationId, application.id, id]);
    const { rows: [managedDb] } = await harness.pool.query(`
      INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, 'database', 'orders-db', '{}', '{}', 'healthy') RETURNING id`,
    [target.organizationId, environment.id]);
    const { rows: [managedSvc] } = await harness.pool.query(`
      INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, 'service', 'checkout-api', '{}', '{}', 'healthy') RETURNING id`,
    [target.organizationId, environment.id]);
    adapter.setDiscoveredResources(target, [
      { resourceType: 'database', region: 'us-central1', nativeName: 'orders-db', status: 'active', metadata: {} },
      { resourceType: 'service', region: 'us-central1', nativeName: 'checkout-api', status: 'active', metadata: {} },
    ]);
    await scan();
    adapter.setDiscoveredResources(target, []);
    await scan();
    const managedItems = (await (await list('?status=open&limit=10')).json()).items as Array<{
      identity: { resourceType: string; nativeName: string };
      links: { inspectHref: string | null; remediationHref: string | null };
    }>;
    const dbDrift = managedItems.find(entry => entry.identity.nativeName === 'orders-db');
    const svcDrift = managedItems.find(entry => entry.identity.nativeName === 'checkout-api');
    expect(dbDrift?.links).toMatchObject({
      inspectHref: `/databases/managed/${managedDb.id}`,
      remediationHref: `/projects/${id}/environments/${environment.id}?tab=resources&kind=database`,
    });
    expect(svcDrift?.links).toMatchObject({
      inspectHref: `/services/managed/${managedSvc.id}`,
      remediationHref: `/projects/${id}/environments/${environment.id}?tab=resources&kind=service`,
    });
    expect(managedDb.id).toBeTruthy();

    await harness.targets.disconnect(id, { confirmProjectId: target.projectId });
    expect((await patch({ enabled: false })).status).toBe(409);
    expect((await update('resolved', 3, 'Reviewed.')).status).toBe(409);
    expect(await (await list('?status=resolved')).json()).toMatchObject({ items: [{ id: item.id, status: 'resolved' }] });
  } finally {
    await harness.close();
  }
});
