import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import {
  assertStructuralMutationAllowed,
  ExternalResourceMutationForbidden,
  gcpConsoleUrl,
  type DiscoveredExternalResource,
  type DiscoveryScanContext,
  type ExternalResource,
  type ExternalResourceObservation,
} from '../packages/core/src/external-resources';
import { FakeExternalResourceDiscoveryAdapter } from '../packages/core/src/fakes/external-resources';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import {
  EXTERNAL_RESOURCE_DISCOVERY_QUEUE,
  PROJECT_ARCHITECTURE_DISCOVERY_QUEUE,
  externalResources,
  reconcileExhaustedDiscoveryJobs,
  runDiscoveryWorker,
  type CloudTargetDiscoverySummary,
} from '../packages/db/src/external-resources';
import {
  getExternalResource,
  listExternalResources,
  readArchitecture,
  observeExternalResource,
  rejectExternalResourceMutation,
  triggerDiscovery,
} from '../apps/web/src/external-resources-api';
import { createHarness } from './harness';
import type { ActorContext } from '../packages/core/src/actor';
import { WAIT_TIME_MS } from './wait-time';

let harness: Awaited<ReturnType<typeof createHarness>>;
let discoveryAdapter: FakeExternalResourceDiscoveryAdapter;

beforeAll(async () => {
  harness = await createHarness();
  discoveryAdapter = new FakeExternalResourceDiscoveryAdapter();
});

afterAll(async () => {
  await harness?.close();
});

test('Guardrail Policy Engine permits Managed Resources and blocks External Resources', () => {
  expect(() => assertStructuralMutationAllowed('managed', 'reconfigure')).not.toThrow();

  expect(() => assertStructuralMutationAllowed('external', 'reconfigure')).toThrow(
    ExternalResourceMutationForbidden,
  );
  expect(() => assertStructuralMutationAllowed('external', 'reconfigure')).toThrow(
    /External Resources are managed outside Soldeck/i,
  );
});

test('generates direct GCP Console escape-hatch URLs for all five resource types', () => {
  expect(gcpConsoleUrl('legacy-prod', 'europe-west1', 'service', 'payments-api')).toBe(
    'https://console.cloud.google.com/run/detail/europe-west1/payments-api/metrics?project=legacy-prod',
  );
  expect(gcpConsoleUrl('legacy-prod', 'europe-west1', 'job', 'nightly-billing')).toBe(
    'https://console.cloud.google.com/run/jobs/details/europe-west1/nightly-billing/executions?project=legacy-prod',
  );
  expect(gcpConsoleUrl('legacy-prod', 'europe-west1', 'database', 'orders-pg')).toBe(
    'https://console.cloud.google.com/sql/instances/orders-pg/overview?project=legacy-prod',
  );
  expect(gcpConsoleUrl('legacy-prod', 'global', 'secret', 'stripe-webhook-key')).toBe(
    'https://console.cloud.google.com/security/secret-manager/secret/stripe-webhook-key/versions?project=legacy-prod',
  );
  expect(gcpConsoleUrl('legacy-prod', 'EU', 'bucket', 'legacy-prod-invoices')).toBe(
    'https://console.cloud.google.com/storage/browser/legacy-prod-invoices?project=legacy-prod',
  );
});

test('discovers External Resources asynchronously via pg-boss, enforces Organization scoping, supports live observation, blocks structural mutations, and records Audit Log entries', async () => {
  const defaultService = externalResources(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);
  const getDefaultService = async () => defaultService;

  // Register a Cloud Target in the default Organization
  const target = await harness.targets.register({
    projectId: 'legacy-prod-01',
    displayName: 'Legacy Production',
    defaultRegion: 'europe-west1',
  });

  // Register a second Organization with its own Cloud Target to verify strict Organization scoping
  const otherOrgId = randomUUID();
  await harness.pool.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [
    otherOrgId,
    'Other Organization',
  ]);
  const otherTargets = harness.forOrganization(otherOrgId);
  const otherTarget = await otherTargets.register({
    projectId: 'other-org-prod',
    displayName: 'Other Org Prod',
    defaultRegion: 'us-central1',
  });
  const otherService = externalResources(harness.pool, harness.boss, otherOrgId);
  const getOtherService = async () => otherService;

  const initialDiscovered: DiscoveredExternalResource[] = [
    {
      resourceType: 'service',
      nativeName: 'payments-api',
      region: 'europe-west1',
      status: 'healthy',
      metadata: { uri: 'https://payments-api.run.app', ingress: 'all' },
    },
    {
      resourceType: 'job',
      nativeName: 'nightly-billing',
      region: 'europe-west1',
      status: 'ready',
      metadata: { schedule: '0 2 * * *' },
    },
    {
      resourceType: 'database',
      nativeName: 'orders-pg',
      region: 'europe-west1',
      status: 'running',
      metadata: { databaseVersion: 'POSTGRES_16' },
    },
    {
      resourceType: 'secret',
      nativeName: 'stripe-webhook-key',
      region: 'global',
      status: 'healthy',
      metadata: { latestVersion: '3' },
    },
    {
      resourceType: 'bucket',
      nativeName: 'legacy-prod-invoices',
      region: 'EU',
      status: 'healthy',
      metadata: { storageClass: 'STANDARD' },
    },
  ];

  discoveryAdapter.setDiscoveredResources(target, initialDiscovered);
  discoveryAdapter.setDiscoveredResources(otherTarget, [
    {
      resourceType: 'service',
      nativeName: 'other-org-secret-svc',
      region: 'us-central1',
      status: 'healthy',
      metadata: {},
    },
  ]);

  // Cross-org discovery trigger must be rejected with 404
  const crossOrgTrigger = await triggerDiscovery(
    target.id,
    new Request('http://localhost/api/cloud-targets/' + target.id + '/discover', { method: 'POST' }),
    getOtherService,
  );
  expect(crossOrgTrigger.status).toBe(404);

  // Reject discovery trigger with unexpected body
  const badTrigger = await triggerDiscovery(
    target.id,
    new Request('http://localhost/api/cloud-targets/' + target.id + '/discover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ unexpected: true }),
    }),
    getDefaultService,
  );
  expect(badTrigger.status).toBe(400);

  // Trigger async discovery for both organizations before starting the worker
  const triggerRes = await triggerDiscovery(
    target.id,
    new Request('http://localhost/api/cloud-targets/' + target.id + '/discover', { method: 'POST' }),
    getDefaultService,
  );
  expect(triggerRes.status).toBe(202);
  const triggerBody = await triggerRes.json();
  expect(triggerBody).toMatchObject({ cloudTargetId: target.id, status: 'queued' });

  const otherTriggerRes = await triggerDiscovery(
    otherTarget.id,
    new Request('http://localhost/api/cloud-targets/' + otherTarget.id + '/discover', { method: 'POST' }),
    getOtherService,
  );
  expect(otherTriggerRes.status).toBe(202);

  // Worker has not started yet, so discoveryPort must not have been called synchronously
  expect(discoveryAdapter.discoveryCalls).toEqual([]);

  // Start the real pg-boss discovery worker
  await runDiscoveryWorker(harness.pool, harness.boss, {
    observeExternalResource: discoveryAdapter.observeExternalResource.bind(discoveryAdapter),
    async discoverExternalResources(target) {
      if (target.projectId === 'architecture-with-denial') throw new Error('Legacy Cloud Run listing denied.');
      return discoveryAdapter.discoverExternalResources(target);
    },
  }, async target => ({
    projectId: target.projectId,
    discoveredAt: new Date().toISOString(),
    coverage: [{ source: 'compute.networks', status: 'complete', count: 1 }],
    nodes: [{ id: 'network:' + target.projectId, kind: 'network', name: target.projectId }],
    edges: [],
  }));

  // Poll until all 5 External Resources are discovered for the default Organization
  await expect
    .poll(
      async () => {
        const res = await listExternalResources(
          new Request('http://localhost/api/external-resources?cloudTargetId=' + target.id),
          getDefaultService,
        );
        const body = (await res.json()) as {
          resources: ExternalResource[];
          cloudTargets: CloudTargetDiscoverySummary[];
        };
        return body.resources.length;
      },
      { timeout: 8000 },
    )
    .toBe(5);

  // Poll until other Organization's resource is also discovered
  await expect
    .poll(async () => (await otherService.listAll()).length, { timeout: 8000 })
    .toBe(1);

  // Verify default Organization sees all 5 resources with 'external' ownership, consoleUrl, and lastDiscoveredAt
  const listRes = await listExternalResources(
    new Request('http://localhost/api/external-resources'),
    getDefaultService,
  );
  expect(listRes.status).toBe(200);
  const listed = (await listRes.json()) as {
    resources: ExternalResource[];
    cloudTargets: CloudTargetDiscoverySummary[];
  };
  expect(listed.resources).toHaveLength(5);
  expect(listed.cloudTargets).toHaveLength(1);
  expect(listed.cloudTargets[0].lastDiscoveredAt).toBeTruthy();

  const types = listed.resources.map(r => r.resourceType).sort();
  expect(types).toEqual(['bucket', 'database', 'job', 'secret', 'service']);
  for (const resource of listed.resources) {
    expect(resource.ownership).toBe('external');
    expect(resource.organizationId).toBe(DEFAULT_ORGANIZATION_ID);
    expect(resource.cloudTargetId).toBe(target.id);
    expect(resource.lastSyncedAt).toBeTruthy();
    expect(resource.consoleUrl).toBe(
      gcpConsoleUrl(target.projectId, resource.region, resource.resourceType, resource.nativeName),
    );
  }

  // Verify Organization isolation: default org does NOT see other org's resources and vice versa
  const otherListed = await otherService.listAll();
  expect(otherListed).toHaveLength(1);
  expect(otherListed[0].nativeName).toBe('other-org-secret-svc');

  const paymentsService = listed.resources.find(r => r.nativeName === 'payments-api')!;
  expect(paymentsService).toBeDefined();

  // Cross-org GET / observe / mutation must return 404
  expect((await getExternalResource(paymentsService.id, getOtherService)).status).toBe(404);
  expect(
    (await observeExternalResource(paymentsService.id, getOtherService, discoveryAdapter)).status,
  ).toBe(404);
  expect(
    (await rejectExternalResourceMutation(paymentsService.id, 'reconfigure', getOtherService)).status,
  ).toBe(404);

  // Configure live observation (status, recent revisions, logs) and inspect via API
  discoveryAdapter.setObservation(
    target,
    { resourceType: 'service', nativeName: 'payments-api' },
    {
      liveStatus: 'healthy',
      observedAt: '2026-11-25T14:00:00.000Z',
      revisionsOrExecutions: [
        {
          id: 'payments-api-00042-xyz',
          label: 'payments-api-00042-xyz',
          status: 'serving',
          createdAt: '2026-11-25T13:30:00.000Z',
          trafficPercent: 100,
        },
        {
          id: 'payments-api-00041-abc',
          label: 'payments-api-00041-abc',
          status: 'retired',
          createdAt: '2026-11-24T09:15:00.000Z',
          trafficPercent: 0,
        },
      ],
      logs: [
        {
          timestamp: '2026-11-25T13:59:50.000Z',
          severity: 'INFO',
          message: 'GET /healthz 200 OK (4ms)',
        },
        {
          timestamp: '2026-11-25T13:59:58.000Z',
          severity: 'WARNING',
          message: 'High connection pool utilization (82%)',
        },
      ],
    },
  );

  const observeRes = await observeExternalResource(
    paymentsService.id,
    getDefaultService,
    discoveryAdapter,
  );
  expect(observeRes.status).toBe(200);
  const observation = (await observeRes.json()) as ExternalResourceObservation;
  expect(observation).toMatchObject({
    resourceId: paymentsService.id,
    resourceType: 'service',
    nativeName: 'payments-api',
    ownership: 'external',
    liveStatus: 'healthy',
    consoleUrl: paymentsService.consoleUrl,
  });
  expect(observation.revisionsOrExecutions).toHaveLength(2);
  expect(observation.revisionsOrExecutions[0].trafficPercent).toBe(100);
  expect(observation.logs).toHaveLength(2);
  expect(observation.logs[1].severity).toBe('WARNING');

  // Guardrail Policy Engine: structural reconfigure (PATCH/PUT) must be rejected with HTTP 403
  await expect(
    defaultService.attemptStructuralMutation(paymentsService.id, 'reconfigure'),
  ).rejects.toThrow(ExternalResourceMutationForbidden);

  const patchRes = await rejectExternalResourceMutation(
    paymentsService.id,
    'reconfigure',
    getDefaultService,
  );
  expect(patchRes.status).toBe(403);
  const patchBody = await patchRes.json();
  expect(patchBody).toMatchObject({
    code: 'EXTERNAL_RESOURCE_MUTATION_FORBIDDEN',
    ownership: 'external',
    mutationType: 'reconfigure',
  });
  expect(patchBody.error).toMatch(/blocked on External Resources/i);

  // Deleting is no longer refused: it is a confirmed delete (tests/external-resource-delete.test.ts).

  // Re-discovery: remove vanished resource (bucket) and update status of payments-api -> degraded
  discoveryAdapter.setDiscoveredResources(
    target,
    initialDiscovered
      .filter(item => item.resourceType !== 'bucket')
      .map(item => (item.nativeName === 'payments-api' ? { ...item, status: 'degraded' } : item)),
  );

  const secondTrigger = await triggerDiscovery(
    target.id,
    new Request('http://localhost/api/cloud-targets/' + target.id + '/discover', { method: 'POST' }),
    getDefaultService,
  );
  expect(secondTrigger.status).toBe(202);

  await expect
    .poll(async () => (await defaultService.listForCloudTarget(target.id)).length, { timeout: 8000 })
    .toBe(4);

  const updatedResources = await defaultService.listForCloudTarget(target.id);
  expect(updatedResources.find(r => r.resourceType === 'bucket')).toBeUndefined();
  expect(updatedResources.find(r => r.nativeName === 'payments-api')?.status).toBe('degraded');

  // Verify immutable Audit Log recorded discovery requests, discovery completions, and blocked structural mutations
  const audit = await harness.targets.auditLog();
  const actions = audit.map(entry => [entry.action, entry.outcome]);
  expect(actions).toContainEqual(['discovery_requested', 'queued']);
  expect(actions).toContainEqual(['discovered', 'succeeded']);
  expect(actions).toContainEqual(['structural_mutation_blocked', 'rejected']);

  const discoveredEntries = audit.filter(entry => entry.action === 'discovered');
  expect(discoveredEntries).toHaveLength(2);
  expect(discoveredEntries[0].details).toMatchObject({ discoveredCount: 5, removedCount: 0 });
  expect(discoveredEntries[1].details).toMatchObject({ discoveredCount: 4, removedCount: 1 });

  // Audit Log remains strictly append-only
  await expect(
    harness.pool.query('DELETE FROM audit_log WHERE organization_id = $1', [DEFAULT_ORGANIZATION_ID]),
  ).rejects.toThrow('Audit Log is append-only');
});

test('preserves same-named External Resources across different regions without overwriting', async () => {
  const regionalTarget = await harness.targets.register({
    projectId: 'multi-region-01',
    displayName: 'Multi Region Target',
    defaultRegion: 'europe-west1',
  });
  const service = externalResources(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);
  discoveryAdapter.setDiscoveredResources(regionalTarget, [
    { resourceType: 'service', nativeName: 'edge-api', region: 'europe-west1', status: 'healthy', metadata: {} },
    { resourceType: 'service', nativeName: 'edge-api', region: 'us-central1', status: 'degraded', metadata: {} },
  ]);

  await service.requestDiscovery(regionalTarget.id);
  await expect
    .poll(async () => (await service.listForCloudTarget(regionalTarget.id)).length, { timeout: 8000 })
    .toBe(2);

  const rows = await service.listForCloudTarget(regionalTarget.id);
  expect(rows.map(r => `${r.region}:${r.nativeName}:${r.status}`).sort()).toEqual([
    'europe-west1:edge-api:healthy',
    'us-central1:edge-api:degraded',
  ]);
});

test('serves persisted architecture to its organization after legacy discovery fails and hides disconnected targets', async () => {
  const target = await harness.targets.register({
    projectId: 'architecture-with-denial', displayName: 'Architecture With Denial', defaultRegion: 'us-central1',
  });
  const defaultService = externalResources(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);
  const { discoveryId } = await defaultService.requestDiscovery(target.id);

  await expect.poll(async () => (await harness.targets.auditLog()).some(entry =>
    entry.cloudTargetId === target.id && entry.action === 'discovered' && entry.outcome === 'failed'),
  { timeout: WAIT_TIME_MS }).toBe(true);
  expect((await harness.targets.auditLog()).filter(entry => entry.cloudTargetId === target.id && entry.action === 'discovered'))
    .toEqual([expect.objectContaining({
      outcome: 'failed',
      details: { projectId: target.projectId, discoveryId, errorMessage: 'External Resource discovery failed.' },
    })]);
  await expect.poll(async () => (await defaultService.readDiscoveryRun(target.id, discoveryId)).architecture.status,
  { timeout: WAIT_TIME_MS }).toBe('succeeded');
  expect(await defaultService.listForCloudTarget(target.id)).toEqual([]);

  const url = 'http://localhost/api/external-resources?cloudTargetId=' + target.id;
  const serviceFactory = vi.fn(async (actor: ActorContext) => externalResources(harness.pool, harness.boss, actor));
  const request = () => new Request(url);
  const otherOrganization = (actor: ActorContext) => serviceFactory({ ...actor, organizationId: randomUUID() });
  expect((await listExternalResources(request(), otherOrganization)).status).toBe(404);
  const response = await listExternalResources(request(), serviceFactory);
  expect(response.status).toBe(200);
  // The list carries a summary; the map itself has its own address.
  const listed = await response.json() as Record<string, unknown>;
  expect(listed).not.toHaveProperty('architecture');
  expect(listed.architectureSummary).toMatchObject({ projectId: target.projectId, nodeCount: 1 });
  const mapRequest = () => new Request(`http://localhost/api/cloud-targets/${target.id}/architecture`);
  expect((await readArchitecture(target.id, mapRequest(), otherOrganization)).status).toBe(404);
  const map = await readArchitecture(target.id, mapRequest(), serviceFactory);
  expect(map.status).toBe(200);
  expect(await map.json()).toMatchObject({
    architecture: { projectId: target.projectId, nodes: [{ kind: 'network', name: target.projectId }] },
  });

  await harness.targets.disconnect(target.id);
  expect((await listExternalResources(request(), serviceFactory)).status).toBe(404);
  expect((await readArchitecture(target.id, mapRequest(), serviceFactory)).status).toBe(404);
});

test('partial inventory discovery preserves configured cloud_targets.default_region', async () => {
  const localHarness = await createHarness();
  try {
    const target = await localHarness.targets.register({
      projectId: 'preserve-region-proj',
      displayName: 'Preserve Region',
      defaultRegion: 'us-central1',
    });
    const service = externalResources(localHarness.pool, localHarness.boss, DEFAULT_ORGANIZATION_ID);
    const fake = new FakeExternalResourceDiscoveryAdapter();
    await runDiscoveryWorker(localHarness.pool, localHarness.boss, {
      observeExternalResource: fake.observeExternalResource.bind(fake),
      async discoverExternalResources() {
        return {
          resources: [
            { resourceType: 'bucket', nativeName: 'eu-archive', region: 'europe-west4', status: 'active', metadata: {} },
          ],
          coverage: [
            { resourceType: 'service', scope: '*', status: 'denied', count: 0, message: 'Cloud Run denied' },
            { resourceType: 'database', scope: '*', status: 'complete', count: 0, message: null },
            { resourceType: 'secret', scope: '*', status: 'complete', count: 0, message: null },
            { resourceType: 'bucket', scope: '*', status: 'complete', count: 1, message: null },
            { resourceType: 'job', scope: '*', status: 'complete', count: 0, message: null },
          ],
        };
      },
    });

    const { discoveryId } = await service.requestDiscovery(target.id);
    await expect.poll(async () => (await service.readDiscoveryRun(target.id, discoveryId)).inventory.status, { timeout: WAIT_TIME_MS })
      .toBe('partial');

    const targets = await localHarness.targets.list();
    const updated = targets.find(item => item.id === target.id);
    expect(updated?.defaultRegion).toBe('us-central1');
  } finally {
    await localHarness.close();
  }
});

test('the worker sweep reconciles exhausted or cancelled pg-boss discovery jobs into terminal failed phases', async () => {
  const localHarness = await createHarness();
  try {
    const target = await localHarness.targets.register({
      projectId: 'reconcile-stranded-proj',
      displayName: 'Reconcile Stranded',
      defaultRegion: 'us-central1',
    });
    const service = externalResources(localHarness.pool, localHarness.boss, DEFAULT_ORGANIZATION_ID);

    const { discoveryId } = await service.requestDiscovery(target.id);
    const { rows: [raw] } = await localHarness.pool.query<{
      inventory: { jobId?: string };
      architecture: { jobId?: string };
    }>(
      'SELECT inventory, architecture FROM discovery_runs WHERE cloud_target_id = $1 AND discovery_id = $2',
      [target.id, discoveryId],
    );
    expect(raw.inventory.jobId).toBe(discoveryId);
    expect(raw.architecture.jobId).toBeTruthy();

    // Simulate inventory stuck in running while its queue job failed/exhausted, and architecture cancelled while queued.
    await localHarness.pool.query(
      `UPDATE discovery_runs
       SET inventory = inventory || '{"status":"running","startedAt":"2026-12-02T10:00:00.000Z"}'::jsonb
       WHERE cloud_target_id = $1 AND discovery_id = $2`,
      [target.id, discoveryId],
    );
    await localHarness.boss.cancel(EXTERNAL_RESOURCE_DISCOVERY_QUEUE, raw.inventory.jobId!);
    await localHarness.boss.cancel(PROJECT_ARCHITECTURE_DISCOVERY_QUEUE, raw.architecture.jobId!);

    // A read shows the run as stored; the worker's discovery sweep records the failure.
    expect((await service.readDiscoveryRun(target.id, discoveryId)).inventory.status).toBe('running');
    await reconcileExhaustedDiscoveryJobs(localHarness.pool, localHarness.boss);
    const reconciled = await service.readDiscoveryRun(target.id, discoveryId);
    expect(reconciled.inventory.status).toBe('failed');
    expect(reconciled.inventory.completedAt).toBeTruthy();
    expect(reconciled.inventory.errorMessage).toContain('failed after retries');
    expect('jobId' in reconciled.inventory).toBe(false);
    await expect(localHarness.pool.query(`
      SELECT inventory_status, resources, correlations FROM discovery_snapshots WHERE discovery_id = $1`, [discoveryId]))
      .resolves.toMatchObject({ rows: [{ inventory_status: 'failed', resources: [], correlations: [] }] });
    expect(reconciled.architecture.status).toBe('failed');
    expect(reconciled.architecture.completedAt).toBeTruthy();
    expect(reconciled.architecture.errorMessage).toContain('failed after retries');
    expect('jobId' in reconciled.architecture).toBe(false);

    // The terminal failure closes the "Sync project" row in Activity, exactly once.
    await reconcileExhaustedDiscoveryJobs(localHarness.pool, localHarness.boss);
    const failures = (await localHarness.targets.auditLog()).filter(entry =>
      entry.cloudTargetId === target.id && entry.action === 'discovered');
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      outcome: 'failed',
      details: { projectId: target.projectId, discoveryId, errorMessage: reconciled.inventory.errorMessage },
    });
  } finally {
    await localHarness.close();
  }
});

test('both scans of a sync carry its discoveryId, so they can share their Google reads; the next sync carries its own', async () => {
  const localHarness = await createHarness();
  try {
    const fake = new FakeExternalResourceDiscoveryAdapter();
    const seen: Array<{ scan: string; syncId?: string }> = [];
    await runDiscoveryWorker(localHarness.pool, localHarness.boss, {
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
    const target = await localHarness.targets.register({ projectId: 'sync-id-project', displayName: 'Sync id', defaultRegion: 'us-central1' });
    const service = externalResources(localHarness.pool, localHarness.boss, DEFAULT_ORGANIZATION_ID);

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
  } finally {
    await localHarness.close();
  }
});
