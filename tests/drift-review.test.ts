import { expect, test } from 'vitest';
import { type DiscoveredExternalResource } from '../packages/core/src/external-resources';
import { FakeExternalResourceDiscoveryAdapter } from '../packages/core/src/fakes/external-resources';
import { driftReview, externalResources, runDiscoveryWorker } from '../packages/db/src/index';
import { compareDiscoverySnapshots, normalizeDriftResource } from '../packages/db/src/discovery-snapshots';
import type { DiscoverySnapshot } from '../packages/core/src/drift-review';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

const service = (nativeName: string, metadata: Record<string, unknown> = {}): DiscoveredExternalResource =>
  ({ resourceType: 'service', nativeName, region: 'us-central1', status: 'active', metadata });

const serviceCoverage = { resourceType: 'service', scope: '*', status: 'complete', count: 1, message: null } as const;

test('compares covered scopes independently and attributes only exact overlapping evidence', () => {
  const api = normalizeDriftResource('example', service('api', { image: 'image:1', cloudSqlConnections: ['z', 'a'] }));
  const dbJob = { ...api, identity: { ...api.identity, resourceType: 'job' as const } };
  const old: DiscoverySnapshot = {
    cloudTargetId: 'target', discoveryId: 'old', projectId: 'example',
    requestedAt: '2026-01-01T10:00:00Z', startedAt: '2026-01-01T10:00:01Z', completedAt: '2026-01-01T10:00:02Z',
    inventoryStatus: 'succeeded', normalizationVersion: 1, resources: [api, dbJob], correlations: [],
    coverage: [serviceCoverage, { ...serviceCoverage, resourceType: 'job' },
      { ...serviceCoverage, resourceType: 'job', scope: 'us-central1' }],
  };
  const updated = normalizeDriftResource('example', service('api', {
    image: 'image:2', cloudSqlConnections: ['a', 'z'], labels: { password: 'secret' }, executionCount: 123,
  }));
  expect(updated.configuration).toEqual({ image: 'image:2', cloudSqlConnections: ['a', 'z'] });
  const execution = {
    kind: 'deployment' as const, id: 'deployment', resource: api.identity, status: 'succeeded',
    startedAt: '2026-01-01T11:00:00Z', completedAt: '2026-01-01T11:01:00Z',
  };
  const next: DiscoverySnapshot = {
    ...old, discoveryId: 'new', inventoryStatus: 'partial',
    requestedAt: '2026-01-01T12:00:00Z', startedAt: '2026-01-01T12:00:01Z', completedAt: '2026-01-01T12:00:02Z',
    resources: [updated], correlations: [execution, { ...execution, id: 'other-region',
      resource: { ...execution.resource, region: 'us-east1' } }],
    coverage: [serviceCoverage, { ...serviceCoverage, resourceType: 'job' }],
  };
  expect(compareDiscoverySnapshots(null, old).scopeResults).toContainEqual({
    resourceType: 'service', scope: '*', status: 'baseline',
  });
  const result = compareDiscoverySnapshots(old, next);
  expect(result.scopeResults).toContainEqual({ resourceType: 'job', scope: 'us-central1', status: 'unknown' });
  expect(result.changes).toMatchObject([{ kind: 'changed', classification: 'soldeck_change_possible', correlations: [execution] }]);
  expect(compareDiscoverySnapshots(old, { ...next, startedAt: old.startedAt }).changes).toEqual([]);
});

test('a failed inventory snapshot breaks the chain and provider ownership filtering does not create drift', async () => {
  const harness = await createHarness();
  try {
    const target = await harness.targets.register({
      projectId: 'drift-chain-project', displayName: 'Drift chain', defaultRegion: 'us-central1',
    });
    const adapter = new FakeExternalResourceDiscoveryAdapter();
    let fail = false;
    let hideFromExternal = false;
    await runDiscoveryWorker(harness.pool, harness.boss, {
      async discoverExternalResources(target) {
        if (fail) throw new Error('private upstream content');
        const scan = await adapter.discoverExternalResources(target);
        return { ...scan, snapshotResources: scan.resources, resources: hideFromExternal ? [] : scan.resources };
      },
      observeExternalResource: adapter.observeExternalResource.bind(adapter),
    });
    const store = externalResources(harness.pool, harness.boss, target.organizationId);
    const scan = async (status: 'succeeded' | 'failed') => {
      const { discoveryId } = await store.requestDiscovery(target.id);
      await expect.poll(() => store.readDiscoveryRun(target.id, discoveryId), { timeout: WAIT_TIME_MS })
        .toMatchObject({ inventory: { status } });
      return discoveryId;
    };
    adapter.setDiscoveredResources(target, [service('original')]);
    await scan('succeeded');
    fail = true;
    const failed = await scan('failed');
    fail = false;
    adapter.setDiscoveredResources(target, [service('replacement')]);
    const reset = await scan('succeeded');
    hideFromExternal = true;
    const ownershipOnly = await scan('succeeded');
    hideFromExternal = false;
    await scan('succeeded');
    const [external] = await store.listForCloudTarget(target.id);
    const { rows: [operation] } = await harness.pool.query(`
      INSERT INTO operations (organization_id, operation_type, ownership, resource_id, resource_name, cloud_target_id, status)
      VALUES ($1, 'external_revision_rollback', 'external', $2, $3, $4, 'running') RETURNING id`,
    [target.organizationId, external.id, external.nativeName, target.id]);
    await harness.pool.query("UPDATE operations SET status = 'succeeded', completed_at = clock_timestamp() WHERE id = $1", [operation.id]);
    await harness.pool.query('DELETE FROM external_resources WHERE id = $1', [external.id]);
    adapter.setDiscoveredResources(target, [service('replacement', { image: 'image:2' })]);
    const changed = await scan('succeeded');
    const { rows: [application] } = await harness.pool.query(
      "INSERT INTO applications (organization_id, name) VALUES ($1, 'app') RETURNING id", [target.organizationId]);
    const { rows: [environment] } = await harness.pool.query(`
      INSERT INTO environments (organization_id, application_id, cloud_target_id, name, protection_tier)
      VALUES ($1, $2, $3, 'test', 'standard') RETURNING id`, [target.organizationId, application.id, target.id]);
    const { rows: [resource] } = await harness.pool.query(`
      INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, 'service', 'replacement', '{}', '{}', 'healthy') RETURNING id`, [target.organizationId, environment.id]);
    const { rows: [teardown] } = await harness.pool.query(`
      INSERT INTO environment_teardowns (organization_id, environment_id, status, confirmed_at)
      VALUES ($1, $2, 'destroying', clock_timestamp()) RETURNING id`, [target.organizationId, environment.id]);
    await harness.pool.query('DELETE FROM managed_resources WHERE organization_id = $1 AND id = $2', [target.organizationId, resource.id]);
    await harness.pool.query("UPDATE environment_teardowns SET status = 'destroyed', completed_at = clock_timestamp() WHERE id = $1", [teardown.id]);
    adapter.setDiscoveredResources(target, []);
    const removed = await scan('succeeded');

    const { rows } = await harness.pool.query(`
      SELECT s.discovery_id, s.inventory_status, c.previous_discovery_id, c.changes, c.scope_results
      FROM discovery_snapshots s JOIN discovery_comparisons c USING (organization_id, cloud_target_id, discovery_id)
      ORDER BY s.requested_at`);
    expect(rows).toHaveLength(7);
    expect(rows[1]).toMatchObject({ discovery_id: failed, inventory_status: 'failed', changes: [] });
    expect(rows[2]).toMatchObject({ discovery_id: reset, previous_discovery_id: failed, changes: [],
      scope_results: expect.arrayContaining([{ resourceType: 'service', scope: '*', status: 'unknown' }]) });
    expect(rows[3]).toMatchObject({ discovery_id: ownershipOnly, changes: [] });
    expect(rows[4].changes).toEqual([]);
    expect(rows[5]).toMatchObject({ discovery_id: changed, changes: [{
      kind: 'changed', classification: 'soldeck_change_possible', correlations: [{ id: operation.id, kind: 'operation' }],
    }] });
    expect(rows[6]).toMatchObject({ discovery_id: removed, changes: [{
      kind: 'removed', classification: 'soldeck_change_possible', correlations: [{ id: teardown.id, kind: 'teardown' }],
    }] });
    await expect(harness.pool.query('DELETE FROM discovery_comparisons WHERE discovery_id = $1', [failed])).rejects.toThrow('immutable');
  } finally {
    await harness.close();
  }
});

test('the sync closes changes Soldeck finished itself, records it in Activity once, and leaves the rest open', async () => {
  const harness = await createHarness();
  try {
    const target = await harness.targets.register({
      projectId: 'drift-auto-resolve', displayName: 'Auto resolve', defaultRegion: 'us-central1',
    });
    const org = target.organizationId;
    const adapter = new FakeExternalResourceDiscoveryAdapter();
    await runDiscoveryWorker(harness.pool, harness.boss, adapter);
    const store = externalResources(harness.pool, harness.boss, org);
    const scan = async () => {
      const { discoveryId } = await store.requestDiscovery(target.id);
      await expect.poll(() => store.readDiscoveryRun(target.id, discoveryId), { timeout: WAIT_TIME_MS })
        .toMatchObject({ inventory: { status: 'succeeded' } });
      return discoveryId;
    };
    const names = ['finished', 'pending', 'outside'];
    adapter.setDiscoveredResources(target, names.map(name => service(name, { image: 'image:1' })));
    await scan();
    const externals = await store.listForCloudTarget(target.id);
    const operation = async (name: string) => {
      const external = externals.find(row => row.nativeName === name)!;
      const { rows: [row] } = await harness.pool.query<{ id: string }>(`
        INSERT INTO operations (organization_id, operation_type, ownership, resource_id, resource_name, cloud_target_id, status)
        VALUES ($1, 'external_revision_rollback', 'external', $2, $3, $4, 'running') RETURNING id`,
      [org, external.id, name, target.id]);
      return row.id;
    };
    const finishedOperation = await operation('finished');
    await harness.pool.query("UPDATE operations SET status = 'succeeded', completed_at = clock_timestamp() WHERE id = $1", [finishedOperation]);
    // Still running: possibly Soldeck's change, but not finished, so a person still reviews it.
    const runningOperation = await operation('pending');
    await harness.pool.query('UPDATE operations SET drift_execution_started_at = clock_timestamp() WHERE id = $1', [runningOperation]);
    adapter.setDiscoveredResources(target, names.map(name => service(name, { image: 'image:2' })));
    const changed = await scan();

    const items = async () => (await harness.pool.query<{
      id: string; native_name: string; status: string; classification: string; updated_by: string;
      resolution_note: string | null; version: number;
    }>(`SELECT id, native_name, status, classification, updated_by, resolution_note, version
        FROM drift_review_items WHERE cloud_target_id = $1 ORDER BY native_name`, [target.id])).rows;
    const audits = async (action: string) => (await harness.pool.query<{ actor: string; outcome: string; details: Record<string, unknown> }>(
      'SELECT actor, outcome, details FROM audit_log WHERE cloud_target_id = $1 AND action = $2 ORDER BY id', [target.id, action])).rows;

    const [finished, outside, pending] = await items();
    expect(finished).toMatchObject({
      native_name: 'finished', status: 'resolved', classification: 'soldeck_change_possible', updated_by: 'discovery worker',
      resolution_note: 'Done by Soldeck: an operation finished.', version: 1,
    });
    expect(pending).toMatchObject({ native_name: 'pending', status: 'open', classification: 'soldeck_change_possible' });
    expect(outside).toMatchObject({ native_name: 'outside', status: 'open', classification: 'out_of_band' });
    let recorded = await audits('outside_change_auto_resolved');
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      actor: 'discovery worker', outcome: 'resolved',
      details: { discoveryId: changed, count: 1, items: [{
        driftReviewItemId: finished.id, nativeName: 'finished', resourceType: 'service', kind: 'changed', earlier: false,
        soldeckChanges: [{ kind: 'operation', id: finishedOperation, status: 'succeeded' }],
      }] },
    });

    // An item stored open before the sync closed such items itself is closed on the next sync.
    await harness.pool.query(`UPDATE drift_review_items SET status = 'open', resolution_note = NULL, updated_by = 'system'
      WHERE id = $1`, [finished.id]);
    const sweep = await scan();
    expect((await items())[0]).toMatchObject({ status: 'resolved', updated_by: 'discovery worker', version: 2 });
    recorded = await audits('outside_change_auto_resolved');
    expect(recorded).toHaveLength(2);
    expect(recorded[1].details).toMatchObject({ discoveryId: sweep, count: 1, items: [{ driftReviewItemId: finished.id, earlier: true }] });

    // Syncing again adds no items and no audit entries.
    await scan();
    expect(await items()).toHaveLength(3);
    expect(await audits('outside_change_auto_resolved')).toHaveLength(2);
    expect((await items()).find(item => item.native_name === 'pending')).toMatchObject({ status: 'open' });

    // A person resolving an item keeps the version check and is recorded in Activity.
    const review = driftReview(harness.pool, { organizationId: org, actor: 'ada@example.com' });
    await expect(review.transitionItem(outside.id, 'resolved', { expectedVersion: 7, note: 'x' })).rejects.toThrow('version');
    expect(await review.transitionItem(outside.id, 'resolved', { expectedVersion: 1, note: 'Checked with the team.' }))
      .toMatchObject({ status: 'resolved', version: 2, updatedBy: 'ada@example.com' });
    expect(await audits('outside_change_resolved')).toMatchObject([{
      actor: 'ada@example.com', outcome: 'resolved',
      details: { driftReviewItemId: outside.id, nativeName: 'outside', note: 'Checked with the team.' },
    }]);
  } finally {
    await harness.close();
  }
});

test('the state bucket Soldeck created in the project is closed by the sync; a similarly named bucket stays open', async () => {
  const harness = await createHarness();
  try {
    const target = await harness.targets.register({
      projectId: 'drift-state-bucket', displayName: 'State bucket', defaultRegion: 'us-central1',
    });
    const adapter = new FakeExternalResourceDiscoveryAdapter();
    await runDiscoveryWorker(harness.pool, harness.boss, adapter);
    const store = externalResources(harness.pool, harness.boss, target.organizationId);
    const scan = async () => {
      const { discoveryId } = await store.requestDiscovery(target.id);
      await expect.poll(() => store.readDiscoveryRun(target.id, discoveryId), { timeout: WAIT_TIME_MS })
        .toMatchObject({ inventory: { status: 'succeeded' } });
    };
    const bucket = (nativeName: string): DiscoveredExternalResource =>
      ({ resourceType: 'bucket', nativeName, region: 'us-central1', status: 'active', metadata: {} });
    adapter.setDiscoveredResources(target, [service('api')]);
    await scan();
    await harness.pool.query(`UPDATE cloud_targets SET state_bucket = 'drift-state-bucket-soldeck-state', state_bucket_source = 'project'
      WHERE id = $1`, [target.id]);
    adapter.setDiscoveredResources(target, [service('api'), bucket('drift-state-bucket-soldeck-state'),
      bucket('drift-state-bucket-soldeck-state-copy')]);
    await scan();
    const { rows } = await harness.pool.query(`SELECT native_name, status, updated_by, resolution_note
      FROM drift_review_items WHERE cloud_target_id = $1 ORDER BY native_name`, [target.id]);
    expect(rows).toMatchObject([
      { native_name: 'drift-state-bucket-soldeck-state', status: 'resolved', updated_by: 'discovery worker',
        resolution_note: 'Done by Soldeck: Soldeck created this bucket to keep its records for this project.' },
      { native_name: 'drift-state-bucket-soldeck-state-copy', status: 'open', updated_by: 'system', resolution_note: null },
    ]);
    const { rows: audits } = await harness.pool.query(
      "SELECT details FROM audit_log WHERE cloud_target_id = $1 AND action = 'outside_change_auto_resolved'", [target.id]);
    expect(audits).toMatchObject([{ details: { count: 1, items: [{ nativeName: 'drift-state-bucket-soldeck-state' }] } }]);
  } finally {
    await harness.close();
  }
});

test("Soldeck's own removals (secret, bucket, database, job) are closed by the sync; earlier missed items close on the next sync", async () => {
  const harness = await createHarness();
  try {
    const target = await harness.targets.register({
      projectId: 'drift-own-removal', displayName: 'Own removal', defaultRegion: 'us-central1',
    });
    const org = target.organizationId;
    const adapter = new FakeExternalResourceDiscoveryAdapter();
    await runDiscoveryWorker(harness.pool, harness.boss, adapter);
    const store = externalResources(harness.pool, harness.boss, org);
    const scan = async () => {
      const { discoveryId } = await store.requestDiscovery(target.id);
      await expect.poll(() => store.readDiscoveryRun(target.id, discoveryId), { timeout: WAIT_TIME_MS })
        .toMatchObject({ inventory: { status: 'succeeded' } });
      return discoveryId;
    };
    const found = (resourceType: DiscoveredExternalResource['resourceType'], nativeName: string, region = 'us-central1'): DiscoveredExternalResource =>
      ({ resourceType, nativeName, region, status: 'active', metadata: {} });
    const { rows: [application] } = await harness.pool.query(
      "INSERT INTO applications (organization_id, name) VALUES ($1, 'app') RETURNING id", [org]);
    const { rows: [environment] } = await harness.pool.query(`
      INSERT INTO environments (organization_id, application_id, cloud_target_id, name, protection_tier)
      VALUES ($1, $2, $3, 'default', 'standard') RETURNING id`, [org, application.id, target.id]);
    const managed: Record<string, string> = {};
    for (const [type, name] of [['secret', 'testsecret'], ['bucket', 'own-bucket'], ['database', 'own-db'], ['job', 'own-job']]) {
      const { rows: [row] } = await harness.pool.query<{ id: string }>(`
        INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
        VALUES ($1, $2, $3, $4, '{}', '{}', 'healthy') RETURNING id`, [org, environment.id, type, name]);
      managed[name] = row.id;
    }
    // Secrets are "global" in Google Cloud: Soldeck creates them with automatic replication.
    adapter.setDiscoveredResources(target, [
      found('secret', 'testsecret', 'global'), found('secret', 'someone-elses', 'global'),
      found('bucket', 'own-bucket'), found('database', 'own-db'), found('job', 'own-job'),
    ]);
    await scan();
    const destroys: string[] = [];
    for (const id of Object.values(managed)) {
      const { rows: [change] } = await harness.pool.query<{ id: string }>(`
        INSERT INTO structural_changes (organization_id, environment_id, resource_id, action, status, confirmed_at, drift_apply_started_at, completed_at)
        VALUES ($1, $2, $3, 'destroy', 'succeeded', clock_timestamp(), clock_timestamp(), clock_timestamp()) RETURNING id`,
      [org, environment.id, id]);
      destroys.push(change.id);
    }
    adapter.setDiscoveredResources(target, []);
    await scan();

    const items = async () => (await harness.pool.query<{
      id: string; native_name: string; kind: string; status: string; classification: string; updated_by: string; resolution_note: string | null;
    }>(`SELECT id, native_name, kind, status, classification, updated_by, resolution_note
        FROM drift_review_items WHERE cloud_target_id = $1 ORDER BY native_name`, [target.id])).rows;
    const done = { kind: 'removed', status: 'resolved', classification: 'soldeck_change_possible', updated_by: 'discovery worker',
      resolution_note: 'Done by Soldeck: a resource change finished.' };
    expect(await items()).toMatchObject([
      { native_name: 'own-bucket', ...done },
      { native_name: 'own-db', ...done },
      { native_name: 'own-job', ...done },
      { native_name: 'someone-elses', kind: 'removed', status: 'open', classification: 'out_of_band' },
      { native_name: 'testsecret', ...done },
    ]);

    // An item stored open as "outside Soldeck" before the secret region was matched correctly is
    // matched again and closed by the next sync; the real outside change stays open.
    const secretItem = (await items()).find(item => item.native_name === 'testsecret')!;
    await harness.pool.query(`UPDATE drift_review_items SET status = 'open', classification = 'out_of_band',
      resolution_note = NULL, updated_by = 'system' WHERE id = $1`, [secretItem.id]);
    const sweep = await scan();
    const after = await items();
    expect(after.find(item => item.native_name === 'testsecret')).toMatchObject(done);
    expect(after.find(item => item.native_name === 'someone-elses')).toMatchObject({ status: 'open' });
    // The list shows it as Soldeck's own change, not "Changed outside Soldeck".
    const page = await driftReview(harness.pool, { organizationId: org, actor: 'ada@example.com' })
      .listItems(target.id, { limit: 50 });
    expect(page.items.find(item => item.id === secretItem.id)).toMatchObject({
      status: 'resolved', classification: 'soldeck_change_possible', doneBySoldeck: true,
    });
    const { rows: audits } = await harness.pool.query<{ details: Record<string, unknown> }>(
      "SELECT details FROM audit_log WHERE cloud_target_id = $1 AND action = 'outside_change_auto_resolved' ORDER BY id", [target.id]);
    expect(audits.at(-1)?.details).toMatchObject({ discoveryId: sweep, count: 1, items: [{
      driftReviewItemId: secretItem.id, nativeName: 'testsecret', earlier: true,
      soldeckChanges: [{ kind: 'structural', id: destroys[0], status: 'succeeded' }],
    }] });
  } finally {
    await harness.close();
  }
});
