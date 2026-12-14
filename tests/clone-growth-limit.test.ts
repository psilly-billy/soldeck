/**
 * Cloud SQL copies a source instance's settings into its clone, a storage growth limit of 0 ("no
 * limit") too. Soldeck gives the clone the limit chosen in the request, or the default for its disk
 * size, in the same PATCH that removes inherited ownership labels.
 *
 * The fake Cloud SQL Admin answers follow the real API: `instances.get` returns `settings.storageAutoResize`
 * (bool), `settings.storageAutoResizeLimit` and `settings.dataDiskSizeGb` (int64, as strings) and
 * `settings.userLabels`; `clone` and `PATCH` return an Operation that `operations.get` reports DONE.
 */
import { beforeEach, afterEach, expect, test, vi } from 'vitest';
import { GcpDay2OperationsAdapter } from '../packages/gcp/src/gcp-day2-operations-adapter';
import type { GcpFetch } from '../packages/gcp/src/gcp-token-provider';
import { resetQuotaProjectMemory, userCredentials } from '../packages/gcp/src/gcp-user-credentials';
import type { CloudSqlOperationHandle, DurableDatabaseExecutionContext } from '../packages/core/src/operations';
import { buildCloneRequestPayload } from '../apps/web/src/components/workspace/database-manage-model';

beforeEach(() => {
  resetQuotaProjectMemory();
  vi.spyOn(userCredentials, 'getAccessToken').mockResolvedValue('token');
  vi.spyOn(userCredentials, 'signedInAccount').mockResolvedValue('someone@example.com');
});
afterEach(() => { vi.restoreAllMocks(); });

const SOURCE_PROJECT = 'example-source';
const TARGET_PROJECT = 'example-target';
const NETWORK = 'soldeck-92bf76527467dba9c32c'; // environmentNetworkName('org-1', 'env-staging')

interface CloneSettings { labels: Record<string, string>; autoResize: boolean; limit: string; diskGb: string }

function cloudSql(initial: CloneSettings) {
  const clone = { ...initial };
  const patches: Array<Record<string, unknown>> = [];
  const fetchImpl: GcpFetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'GET' && url.endsWith(`/projects/${TARGET_PROJECT}/global/networks/${NETWORK}`)) {
      return Response.json({ name: NETWORK, peerings: [{ name: 'servicenetworking-googleapis-com', state: 'ACTIVE' }] });
    }
    if (method === 'GET' && url.includes('servicenetworking.googleapis.com/v1/services/servicenetworking.googleapis.com/connections')) {
      return Response.json({ connections: [{
        network: `projects/${TARGET_PROJECT}/global/networks/${NETWORK}`, peering: 'servicenetworking-googleapis-com', reservedPeeringRanges: [NETWORK],
      }] });
    }
    if (method === 'POST' && url.endsWith('/instances/orders/clone')) return Response.json({ name: 'op-clone', status: 'PENDING' });
    if (url.endsWith(`/projects/${TARGET_PROJECT}/instances/orders-copy`)) {
      if (method === 'GET') {
        return Response.json({
          name: 'orders-copy', state: 'RUNNABLE',
          settings: {
            tier: 'db-custom-1-3840', userLabels: clone.labels, storageAutoResize: clone.autoResize,
            storageAutoResizeLimit: clone.limit, dataDiskSizeGb: clone.diskGb,
          },
        });
      }
      if (method === 'PATCH') {
        const body = JSON.parse(String(init?.body)) as { settings: { userLabels?: Record<string, null>; storageAutoResizeLimit?: string } };
        patches.push(body.settings);
        if (body.settings.userLabels) {
          clone.labels = Object.fromEntries(Object.entries(clone.labels).filter(([key]) => !(key in body.settings.userLabels!)));
        }
        if (body.settings.storageAutoResizeLimit !== undefined) clone.limit = body.settings.storageAutoResizeLimit;
        return Response.json({ name: 'op-patch', status: 'PENDING' });
      }
    }
    if (method === 'GET' && /\/operations\/op-(clone|patch)$/.test(url)) {
      return Response.json({ name: url.split('/').pop(), status: 'DONE', endTime: '2026-12-10T12:00:00Z' });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  };
  return { fetchImpl, patches, clone };
}

function context(adapter: GcpDay2OperationsAdapter): DurableDatabaseExecutionContext {
  return {
    async ensureTemporaryBucketGrant() {},
    async runCloudSqlStep(_key, submission) {
      await submission.prepare?.();
      const handle: CloudSqlOperationHandle = await submission.submit();
      const snapshot = await adapter.getCloudSqlOperation(handle);
      if (snapshot.status !== 'DONE') throw new Error('not done');
      return snapshot;
    },
    async recordProgress() {},
  };
}

const input = {
  operationId: 'op-1', organizationId: 'org-1', sourceOwnership: 'external' as const, sourceEnvironmentId: null,
  sourceDatabaseId: 'db-src', sourceNativeName: 'orders', sourceProjectId: SOURCE_PROJECT, sourceRegion: 'us-central1',
  targetEnvironmentId: 'env-staging', targetEnvironmentName: 'staging', targetNativeName: 'orders-copy',
  targetProjectId: TARGET_PROJECT, targetRegion: 'us-central1',
};
const managedLabels = { 'managed-by': 'soldeck', 'soldeck-org': 'org-1', 'soldeck-env': 'env-prod', owner: 'orders' };

test('a clone of a source with no limit gets the default for its size, in the label cleanup PATCH', async () => {
  const sql = cloudSql({ labels: managedLabels, autoResize: true, limit: '0', diskGb: '80' });
  const adapter = new GcpDay2OperationsAdapter({ fetchImpl: sql.fetchImpl, pollIntervalMs: 0 });
  const result = await adapter.cloneDatabase(input, context(adapter));
  expect(sql.patches).toEqual([{
    userLabels: { 'managed-by': null, 'soldeck-env': null, 'soldeck-org': null, 'soldeck-install': null },
    storageAutoResizeLimit: '160',
  }]);
  expect(result).toMatchObject({ ownershipLabelCleanup: 'succeeded', storageGrowthLimitGb: 160, warnings: [] });
  expect(result.logs).toContain('Storage growth limit of the clone: 160 GB.');
});

test('a clone without inherited labels still gets a limit; the one asked for wins, never below the disk size', async () => {
  const sql = cloudSql({ labels: { owner: 'orders' }, autoResize: true, limit: '0', diskGb: '80' });
  const adapter = new GcpDay2OperationsAdapter({ fetchImpl: sql.fetchImpl, pollIntervalMs: 0 });
  const result = await adapter.cloneDatabase({ ...input, storageGrowthLimitGb: 20 }, context(adapter));
  expect(sql.patches).toEqual([{ storageAutoResizeLimit: '80' }]);
  expect(result).toMatchObject({ ownershipLabelCleanup: 'not_needed', storageGrowthLimitGb: 80 });
});

test('no limit is kept only when asked for, and a clone whose disk does not grow is left alone', async () => {
  const unlimited = cloudSql({ labels: { owner: 'orders' }, autoResize: true, limit: '500', diskGb: '10' });
  let adapter = new GcpDay2OperationsAdapter({ fetchImpl: unlimited.fetchImpl, pollIntervalMs: 0 });
  expect(await adapter.cloneDatabase({ ...input, storageGrowthLimitGb: 0 }, context(adapter))).toMatchObject({ storageGrowthLimitGb: 0 });
  expect(unlimited.patches).toEqual([{ storageAutoResizeLimit: '0' }]);

  const fixed = cloudSql({ labels: { owner: 'orders' }, autoResize: false, limit: '0', diskGb: '10' });
  adapter = new GcpDay2OperationsAdapter({ fetchImpl: fixed.fetchImpl, pollIntervalMs: 0 });
  const result = await adapter.cloneDatabase(input, context(adapter));
  expect(fixed.patches).toEqual([]);
  expect(result).toMatchObject({ ownershipLabelCleanup: 'not_needed' });
  expect(result).not.toHaveProperty('storageGrowthLimitGb');
});

test('the clone form sends the limit typed, nothing for the default, and refuses anything else', () => {
  const form = { mode: 'current' as const, sourceOwnership: 'managed' as const, sourceDatabaseId: 'db', targetEnvironmentId: 'env', targetInstanceName: 'copy' };
  expect(buildCloneRequestPayload(form)).not.toHaveProperty('storageGrowthLimitGb');
  expect(buildCloneRequestPayload({ ...form, storageGrowthLimitGb: ' ' })).not.toHaveProperty('storageGrowthLimitGb');
  expect(buildCloneRequestPayload({ ...form, storageGrowthLimitGb: '0' })).toMatchObject({ storageGrowthLimitGb: 0 });
  expect(buildCloneRequestPayload({ ...form, storageGrowthLimitGb: '250' })).toMatchObject({ storageGrowthLimitGb: 250 });
  for (const bad of ['-1', '1.5', 'ten', '70000']) {
    expect(() => buildCloneRequestPayload({ ...form, storageGrowthLimitGb: bad })).toThrow('storage growth limit');
  }
});
