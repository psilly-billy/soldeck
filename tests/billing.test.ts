import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { FakeBillingAdapter } from '../packages/gcp/src/fakes/gcp-billing';
import { BillingError, type BillingBudget } from '../packages/core/src';
import { billing, DEFAULT_ORGANIZATION_ID } from '../packages/db/src';
import { createHarness } from './harness';

const actor = { actor: 'billing-admin', organizationId: DEFAULT_ORGANIZATION_ID };

async function setup() {
  const harness = await createHarness();
  try {
    const target = await harness.targets.register({
      projectId: 'target-project', displayName: 'Target', defaultRegion: 'us-central1',
    });
    let time = Date.parse('2026-01-02T03:04:05Z');
    const options = { now: () => new Date(time) };
    const port = new FakeBillingAdapter();
    return {
      ...harness, id: target.id, port, options, service: billing(harness.pool, actor, port, options),
      advance: (seconds: number) => { time += seconds * 1000; },
    };
  } catch (error) {
    await harness.close();
    throw error;
  }
}

test('resolves actionable enable-API guidance to a connected project in the actor organization', async () => {
  const { close, id, service, port, pool, forOrganization, targets } = await setup();
  try {
    const otherTarget = { projectId: 'quota-project', displayName: 'Quota', defaultRegion: 'us-central1' };
    const otherOrg = randomUUID();
    await pool.query("INSERT INTO organizations (id, name) VALUES ($1,'Other')", [otherOrg]);
    await forOrganization(otherOrg).register(otherTarget);
    const enableApi = { serviceName: 'billingbudgets.googleapis.com', projectId: otherTarget.projectId };
    port.responses.budgets = new BillingError('api_disabled', 'Billing Budgets is disabled.', 503, { message: 'Turn it on.', enableApi });
    const first = await service.refresh(id);
    expect(first.budgets.error?.guidance?.enableApi).toEqual(enableApi);
    const connected = await targets.register(otherTarget);
    expect((await service.get(id)).budgets.error?.guidance?.enableApi).toEqual({ ...enableApi, cloudTargetId: connected.id });
    await targets.disconnect(connected.id);
    expect((await service.get(id)).budgets.error?.guidance?.enableApi).toEqual(enableApi);
  } finally { await close(); }
});

test('GET caches billing info and budgets for 15 minutes and returns stale snapshots for disconnected targets', async () => {
  const { close, id, service, port, advance, targets } = await setup();
  try {
    await expect(service.get(id)).resolves.toMatchObject({ connection: { status: 'available' }, budgets: { data: [] } });
    advance(899);
    await service.get(id);
    expect(port.calls.map(c => c.method)).toEqual(['readBillingInfo', 'listBudgets']);
    advance(1);
    await service.get(id);
    expect(port.calls.map(c => c.method)).toEqual(['readBillingInfo', 'listBudgets', 'readBillingInfo', 'listBudgets']);
    await targets.disconnect(id);
    await expect(service.get(id)).resolves.toMatchObject({ connection: { stale: true }, budgets: { stale: true } });
    expect(port.calls).toHaveLength(4);
    await expect(service.refresh(id)).rejects.toMatchObject({ code: 'target_disconnected' });
  } finally { await close(); }
});

test('refresh keeps the last good budgets on failure and keeps its cooldown', async () => {
  const { close, id, service, port, advance, pool } = await setup();
  try {
    const first = await service.refresh(id);
    expect(first.budgets).toMatchObject({ status: 'available', data: [] });
    await expect(service.refresh(id)).rejects.toMatchObject({ code: 'refresh_rate_limited', retryAfterSeconds: 300 });
    advance(300);
    port.responses.budgets = new Error('Offline');
    const second = await service.refresh(id);
    expect(second.connection.observedAt).not.toBe(first.connection.observedAt);
    expect(second.budgets).toMatchObject({ data: [], observedAt: first.budgets.observedAt, stale: true });
    expect(second.nextRefreshAt).not.toBe(first.nextRefreshAt);
    expect((await pool.query("SELECT action, outcome FROM audit_log WHERE action LIKE 'billing_%' ORDER BY id")).rows)
      .toEqual([{ action: 'billing_refresh', outcome: 'succeeded' }, { action: 'billing_refresh', outcome: 'failed' }]);
  } finally { await close(); }
});

test('rejects a late refresh result after the project is disconnected', async () => {
  const { close, id, service, port, targets } = await setup();
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  let finish!: (budgets: BillingBudget[]) => void;
  const pendingBudgets = new Promise<BillingBudget[]>(resolve => { finish = resolve; });
  try {
    vi.spyOn(port, 'listBudgets').mockImplementation(() => { markStarted(); return pendingBudgets; });
    const refresh = service.refresh(id);
    const outcome = expect(refresh).rejects.toMatchObject({ code: 'target_disconnected' });
    await started;
    await expect(service.refresh(id)).rejects.toMatchObject({ status: 409, code: 'refresh_in_progress' });
    await targets.disconnect(id);
    finish([]);
    await outcome;
    const current = await service.get(id);
    expect(current.budgets.data).toBeNull();
    expect(current.nextRefreshAt).toBe('2026-01-02T03:09:05.000Z');
  } finally {
    finish([]);
    await close();
  }
});

test('scopes targets to the actor organization and lets any signed-in account refresh', async () => {
  const { close, pool, port, id, options, service } = await setup();
  try {
    const outsider = billing(pool, { ...actor, organizationId: randomUUID() }, port, options);
    await expect(outsider.get(id)).rejects.toMatchObject({ status: 404 });
    await expect(outsider.refresh(id)).rejects.toMatchObject({ status: 404 });
    // Soldeck has no roles of its own: the signed-in account refreshes.
    await expect(service.refresh(id)).resolves.toMatchObject({ connection: { status: 'available' } });
    expect(port.calls.map(c => c.method)).toEqual(['readBillingInfo', 'listBudgets']);
  } finally { await close(); }
});

test('the database itself ties billing snapshots to a project of the organization', async () => {
  const { close, pool, id } = await setup();
  try {
    const snapshot = 'INSERT INTO billing_cost_snapshots (organization_id, cloud_target_id) VALUES ($1, $2)';
    await expect(pool.query(snapshot, [randomUUID(), id])).rejects.toMatchObject({ code: '23503' });
    await expect(pool.query(snapshot, [DEFAULT_ORGANIZATION_ID, id])).resolves.toMatchObject({ rowCount: 1 });
  } finally { await close(); }
});
