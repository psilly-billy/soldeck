import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { FakeBillingAdapter } from '../packages/gcp/src/fakes/gcp-billing';
import { BillingError, type BillingCosts } from '../packages/core/src';
import { billing, DEFAULT_ORGANIZATION_ID } from '../packages/db/src';
import { migrateBillingCost } from '../packages/db/src/migrations/037-billing-cost';
import { createHarness } from './harness';

const actor = { actor: 'billing-admin', organizationId: DEFAULT_ORGANIZATION_ID };
const config = { billingProjectId: 'billing-project', datasetId: 'cost_export', tableName: 'invoice_data' };

async function setup() {
  const harness = await createHarness();
  try {
    const target = await harness.targets.register({
      projectId: 'target-project', displayName: 'Target', defaultRegion: 'us-central1',
    });
    let time = Date.parse('2026-01-02T03:04:05Z');
    const options = { now: () => new Date(time) };
    const port = new FakeBillingAdapter({ scenario: 'multi_currency' });
    return {
      ...harness, id: target.id, port, options, service: billing(harness.pool, actor, port, options),
      advance: (seconds: number) => { time += seconds * 1000; },
    };
  } catch (error) {
    await harness.close();
    throw error;
  }
}

test('resolves actionable BigQuery guidance to a connected export project in the actor organization', async () => {
  const { close, id, service, port, pool, forOrganization, targets } = await setup();
  try {
    const exportTarget = { projectId: config.billingProjectId, displayName: 'Export', defaultRegion: 'us-central1' };
    const otherOrg = randomUUID();
    await pool.query("INSERT INTO organizations (id, name) VALUES ($1,'Other')", [otherOrg]);
    await forOrganization(otherOrg).register(exportTarget);
    await service.saveConfig(id, config);
    const enableApi = { serviceName: 'bigquery.googleapis.com', projectId: config.billingProjectId };
    port.responses.costs = new BillingError('api_disabled', 'BigQuery is disabled.', 503, { message: 'Enable BigQuery in Google Cloud.', enableApi });
    const first = await service.refresh(id);
    expect(first.costs.error?.guidance?.enableApi).toEqual(enableApi);
    const connected = await targets.register(exportTarget);
    expect((await service.get(id)).costs.error?.guidance?.enableApi).toEqual({ ...enableApi, cloudTargetId: connected.id });
    await targets.disconnect(connected.id);
    expect((await service.get(id)).costs.error?.guidance?.enableApi).toEqual(enableApi);
  } finally { await close(); }
}, 30_000);

test('GET caches Tier 1 for 15 minutes, skips BigQuery, and returns stale snapshots for disconnected targets', async () => {
  const { close, id, service, port, advance, targets } = await setup();
  try {
    await expect(service.get(id)).resolves.toMatchObject({ connection: { status: 'available' }, budgets: { data: [] } });
    await service.saveConfig(id, config);
    advance(899);
    await service.get(id);
    expect(port.calls.map(c => c.method)).toEqual(['readBillingInfo', 'listBudgets']);
    advance(1);
    await service.get(id);
    expect(port.calls.map(c => c.method)).toEqual(['readBillingInfo', 'listBudgets', 'readBillingInfo', 'listBudgets']);
    await targets.disconnect(id);
    await expect(service.get(id)).resolves.toMatchObject({ connection: { stale: true }, budgets: { stale: true }, costs: { stale: true } });
    expect(port.calls).toHaveLength(4);
    await expect(service.refresh(id)).rejects.toMatchObject({ code: 'target_disconnected' });
  } finally { await close(); }
}, 30000);

test('refresh preserves prior successful tiers on failure and config changes clear costs while retaining cooldown', async () => {
  const { close, id, service, port, advance, pool } = await setup();
  try {
    const saved = await service.saveConfig(id, config);
    expect(port.calls).toHaveLength(0);
    const first = await service.refresh(id);
    expect(first.costs.data?.currencies.map(c => c.currency)).toEqual(['EUR', 'USD']);
    expect(first.costs.data?.previousInvoiceMonth).toBe('202512');
    await expect(service.refresh(id)).rejects.toMatchObject({ code: 'refresh_rate_limited', retryAfterSeconds: 300 });
    advance(300);
    port.responses.costs = new BillingError('bytes_limit_exceeded', 'Limit');
    port.responses.budgets = new Error('Offline');
    const second = await service.refresh(id);
    expect(second.connection.observedAt).not.toBe(first.connection.observedAt);
    expect(second.costs).toMatchObject({
      data: first.costs.data, observedAt: first.costs.observedAt, stale: true, error: { code: 'bytes_limit_exceeded' },
    });
    expect(second.budgets).toMatchObject({ data: [], observedAt: first.budgets.observedAt, stale: true });
    const replaced = await service.saveConfig(id, config);
    expect(replaced.config?.revision).not.toBe(saved.config?.revision);
    expect(replaced.costs.data).toBeNull();
    expect(replaced.nextRefreshAt).toBe(second.nextRefreshAt);
    await expect(service.clearConfig(id)).resolves.toMatchObject({ config: null, nextRefreshAt: second.nextRefreshAt });
    await expect(service.clearConfig(id)).resolves.toMatchObject({ config: null });
    expect((await pool.query("SELECT action FROM audit_log WHERE action LIKE 'billing_%' ORDER BY id")).rows.map(row => row.action))
      .toEqual(['billing_export_config_saved', 'billing_refresh', 'billing_refresh', 'billing_export_config_saved',
        'billing_export_config_cleared', 'billing_export_config_cleared']);
  } finally { await close(); }
}, 30000);

test.each(['replace', 'clear', 'disconnect'] as const)('rejects late refresh results after %s', async mutation => {
  const { close, id, service, port, targets } = await setup();
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  let finish!: (costs: BillingCosts) => void;
  const pendingCosts = new Promise<BillingCosts>(resolve => { finish = resolve; });
  const costs = { invoiceMonth: '202601', previousInvoiceMonth: '202512', currencies: [] };
  try {
    await service.saveConfig(id, config);
    vi.spyOn(port, 'readCosts').mockImplementation(() => { markStarted(); return pendingCosts; });
    const refresh = service.refresh(id);
    const outcome = expect(refresh).rejects.toMatchObject({
      code: mutation === 'disconnect' ? 'target_disconnected' : 'configuration_changed',
    });
    await started;
    await expect(service.refresh(id)).rejects.toMatchObject({ status: 409, code: 'refresh_in_progress' });
    if (mutation === 'replace') await service.saveConfig(id, { ...config, tableName: 'replacement' });
    else if (mutation === 'clear') await service.clearConfig(id);
    else await targets.disconnect(id);
    finish(costs);
    await outcome;
    const current = await service.get(id);
    expect(current.costs.data).toBeNull();
    expect(current.nextRefreshAt).toBe('2026-01-02T03:09:05.000Z');
  } finally {
    finish(costs);
    await close();
  }
}, 30000);

test('scopes targets to the actor organization and lets any signed-in account change settings', async () => {
  const { close, pool, port, id, options, service } = await setup();
  try {
    const outsider = billing(pool, { ...actor, organizationId: randomUUID() }, port, options);
    await expect(outsider.get(id)).rejects.toMatchObject({ status: 404 });
    await expect(outsider.saveConfig(id, config)).rejects.toMatchObject({ status: 404 });
    // Soldeck has no roles of its own: the signed-in account refreshes, saves and clears.
    await expect(service.refresh(id)).resolves.toMatchObject({ config: null });
    expect(port.calls.map(c => c.method)).toEqual(['readBillingInfo', 'listBudgets']);
    await expect(service.saveConfig(id, config)).resolves.toBeDefined();
    expect((await service.get(id)).config).toMatchObject({ tableName: config.tableName });
    await expect(service.clearConfig(id)).resolves.toBeDefined();
    expect((await service.get(id)).config).toBeNull();
  } finally { await close(); }
}, 30000);

test('the database itself enforces tenant and BigQuery identifier constraints on billing records', async () => {
  const { close, pool, id } = await setup();
  try {
    const insert = `
      INSERT INTO billing_export_configs
        (organization_id, cloud_target_id, billing_project_id, dataset_id, table_name, revision, updated_at, updated_by)
      VALUES ($1, $2, $3, $4, $5, gen_random_uuid(), now(), 'test')`;
    const valid = [DEFAULT_ORGANIZATION_ID, id, 'billing-project', 'cost_export', 'export_table'];
    for (const invalid of [
      [valid[0], valid[1], 'bad', valid[3], valid[4]],
      [valid[0], valid[1], valid[2], 'bad.dataset', valid[4]],
      [valid[0], valid[1], valid[2], valid[3], 'A'.repeat(1025)],
    ]) await expect(pool.query(insert, invalid)).rejects.toMatchObject({ code: '23514' });
    await expect(pool.query(insert, [randomUUID(), ...valid.slice(1)])).rejects.toMatchObject({ code: '23503' });
    await pool.query(insert, valid);
    await expect(pool.query(insert, valid)).rejects.toMatchObject({ code: '23505' });
    const snapshot = 'INSERT INTO billing_cost_snapshots (organization_id, cloud_target_id) VALUES ($1, $2)';
    await expect(pool.query(snapshot, [randomUUID(), id])).rejects.toMatchObject({ code: '23503' });
    await expect(pool.query(snapshot, valid.slice(0, 2))).resolves.toMatchObject({ rowCount: 1 });
  } finally { await close(); }
}, 30000);

test('migration 037 runs once when two starts apply it at the same time', async () => {
  const { close, pool } = await setup();
  try {
    await pool.query(`
      DROP TABLE billing_cost_snapshots, billing_export_configs;
      DELETE FROM soldeck_migrations WHERE version = 37;
    `);
    await Promise.all([migrateBillingCost(pool), migrateBillingCost(pool)]);
    expect((await pool.query('SELECT version FROM soldeck_migrations WHERE version = 37')).rows).toEqual([{ version: 37 }]);
    expect((await pool.query(
      "SELECT to_regclass('billing_export_configs') IS NOT NULL AS configs, to_regclass('billing_cost_snapshots') IS NOT NULL AS snapshots",
    )).rows).toEqual([{ configs: true, snapshots: true }]);
  } finally { await close(); }
}, 30000);
