import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { FakeBillingAdapter } from '../packages/gcp/src/fakes/gcp-billing';
import { GcpBillingAdapter } from '../packages/gcp/src/gcp-billing';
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
    expect(port.calls.map(c => c.method)).toEqual(['readBillingInfo', 'listBudgets', 'readBudgetAccess']);
    advance(1);
    await service.get(id);
    expect(port.calls.map(c => c.method)).toEqual(['readBillingInfo', 'listBudgets', 'readBudgetAccess', 'readBillingInfo', 'listBudgets', 'readBudgetAccess']);
    await targets.disconnect(id);
    await expect(service.get(id)).resolves.toMatchObject({ connection: { stale: true }, budgets: { stale: true } });
    expect(port.calls).toHaveLength(6);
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
    expect(port.calls.map(c => c.method)).toEqual(['readBillingInfo', 'listBudgets', 'readBudgetAccess']);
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

const ACCOUNT = 'billingAccounts/AAAAAA-BBBBBB-CCCCCC';
const alert = { amount: 100, thresholds: [{ percent: 90 }, { percent: 50 }] };

function foreignBudget(name: string, scope: BillingBudget['scope'], extra: Partial<BillingBudget> = {}): BillingBudget {
  return {
    name, displayName: name, scope, amount: { type: 'specified', money: { currency: 'USD', amount: '5' } },
    period: { type: 'calendar', calendarPeriod: 'MONTH' }, thresholds: [],
    filterSummary: { projects: [], services: [], subaccounts: [], creditTypes: [], creditTypesTreatment: null, labels: {}, resourceAncestors: [] },
    consoleUrl: 'https://console.cloud.google.com/billing', etag: 'e', emailProjectOwners: false,
    editable: scope === 'project', deletable: scope === 'project', ...extra,
  };
}

const budgetAudit = async (pool: { query: (sql: string) => Promise<{ rows: unknown[] }> }) => (await pool.query(
  "SELECT action, outcome, details FROM audit_log WHERE action LIKE 'billing_budget_%' ORDER BY id")).rows as
  { action: string; outcome: string; details: Record<string, unknown> }[];

test('budget access is read with the billing figures, cached with them, and its failure leaves it unknown', async () => {
  const { close, id, service, port, advance } = await setup();
  try {
    expect((await service.get(id)).budgetAccess).toEqual({ canCreate: true, canUpdate: true, canDelete: true, currency: 'USD' });
    expect((await service.get(id)).budgetAccess).toMatchObject({ currency: 'USD' });
    expect(port.calls.filter(call => call.method === 'readBudgetAccess')).toHaveLength(1);
    advance(900);
    port.responses.budgetAccess = new BillingError('permission_denied', 'No.', 403);
    const failed = await service.get(id);
    expect(failed.budgetAccess).toBeNull();
    expect(failed.budgets).toMatchObject({ status: 'available', data: [] });
    expect(failed.connection.status).toBe('available');
    advance(900);
    port.responses.connection = { billingEnabled: false, billingAccountName: null, consoleUrl: 'x' };
    port.responses.budgetAccess = undefined;
    expect((await service.get(id)).budgetAccess).toBeNull();
  } finally { await close(); }
});

test('budgets cached before budget alerts existed are shown, with nothing offered to change, until the next read', async () => {
  const { close, id, service, pool } = await setup();
  try {
    await service.get(id);
    const old = foreignBudget(`${ACCOUNT}/budgets/old`, 'project') as Partial<BillingBudget>;
    delete old.etag; delete old.editable; delete old.deletable; delete old.emailProjectOwners;
    await pool.query(`UPDATE billing_cost_snapshots SET budgets = jsonb_set(budgets, '{data}', $1::jsonb), budget_access = NULL`, [JSON.stringify([old])]);
    const view = await service.get(id);
    expect(view.budgets.data).toEqual([{ ...old, etag: null, emailProjectOwners: false, editable: false, deletable: false }]);
    expect(view.budgetAccess).toBeNull();
  } finally { await close(); }
});

test('create, edit and delete a budget: each is written to Activity, and the billing figures are read again past the cooldown', async () => {
  const { close, id, service, port, pool } = await setup();
  try {
    await service.refresh(id);
    await expect(service.refresh(id)).rejects.toMatchObject({ code: 'refresh_rate_limited' });
    const created = await service.createBudget(id, alert);
    expect(created.budget).toMatchObject({ displayName: 'target-project monthly budget', editable: true });
    expect(created.billing.budgets.data?.map(budget => budget.name)).toEqual([created.budget!.name]);
    expect(port.calls.find(call => call.method === 'createBudget')).toMatchObject({
      billingAccountName: ACCOUNT, input: { thresholds: [{ percent: 50, forecast: false }, { percent: 90, forecast: false }] },
    });

    const name = created.budget!.name;
    const edited = await service.updateBudget(id, { name, etag: created.budget!.etag, ...alert, amount: 250 });
    expect(edited.budget).toMatchObject({ amount: { money: { amount: '250' } }, emailProjectOwners: false });
    // Google keeps the owners' emails as created, so an edit that asks to change them is refused before it is sent.
    await expect(service.updateBudget(id, { name, ...alert, emailProjectOwners: true })).rejects.toMatchObject({ code: 'invalid_request', status: 400 });
    expect(edited.billing.budgets.data?.[0]).toMatchObject({ amount: { money: { amount: '250' } } });

    const deleted = await service.deleteBudget(id, { name });
    expect(deleted.budget).toBeNull();
    expect(deleted.billing.budgets.data).toEqual([]);

    const entries = await budgetAudit(pool);
    expect(entries.map(entry => [entry.action, entry.outcome])).toEqual([
      ['billing_budget_create', 'requested'], ['billing_budget_create', 'succeeded'],
      ['billing_budget_update', 'requested'], ['billing_budget_update', 'succeeded'],
      ['billing_budget_delete', 'requested'], ['billing_budget_delete', 'succeeded'],
    ]);
    expect(entries[1]!.details).toMatchObject({
      projectId: 'target-project', amount: 100, budgetName: name,
      thresholds: [{ percent: 50, forecast: false }, { percent: 90, forecast: false }],
    });
    expect(entries[2]!.details).toMatchObject({ budgetName: name, amount: 250, emailProjectOwners: false });
    expect(entries[4]!.details).toMatchObject({ budgetName: name, displayName: 'target-project monthly budget' });
    expect(JSON.stringify(entries)).not.toMatch(/token|Bearer/i);
  } finally { await close(); }
});

test('only this project\'s own budgets can be changed: other names are not found, wider budgets are refused', async () => {
  const { close, id, service, port, pool } = await setup();
  try {
    port.responses.budgets = [
      foreignBudget(`${ACCOUNT}/budgets/shared`, 'multiple_projects'),
      foreignBudget(`${ACCOUNT}/budgets/quarterly`, 'project', { editable: false, deletable: true }),
    ];
    const before = port.calls.length;
    for (const name of [
      'billingAccounts/OTHER-ACCOUNT/budgets/x', `${ACCOUNT}/budgets/not-listed`, `${ACCOUNT}/budgets/../x`, 'projects/p', '',
    ]) {
      const edit = service.updateBudget(id, { name, ...alert });
      await expect(edit).rejects.toMatchObject(name ? { code: 'not_found', status: 404, message: 'Budget not found.' } : { code: 'invalid_request' });
      if (name) await expect(service.deleteBudget(id, { name })).rejects.toMatchObject({ code: 'not_found', status: 404 });
    }
    await expect(service.updateBudget(id, { name: `${ACCOUNT}/budgets/shared`, ...alert })).rejects.toMatchObject({
      code: 'budget_not_editable', status: 409, message: 'This budget covers more than this project. Change it in Google Cloud.',
    });
    await expect(service.deleteBudget(id, { name: `${ACCOUNT}/budgets/shared` })).rejects.toMatchObject({
      code: 'budget_not_editable', message: 'This budget covers more than this project. Delete it in Google Cloud.',
    });
    await expect(service.updateBudget(id, { name: `${ACCOUNT}/budgets/quarterly`, ...alert })).rejects.toMatchObject({
      code: 'budget_not_editable', message: 'Soldeck edits only monthly budgets with a set amount. Change this budget in Google Cloud.',
    });
    expect(port.calls.slice(before).filter(call => ['updateBudget', 'deleteBudget'].includes(call.method))).toEqual([]);
    expect(await budgetAudit(pool)).toEqual([]);
  } finally { await close(); }
});

test('a project budget that is not editable can still be deleted', async () => {
  const { close, id, service, port } = await setup();
  try {
    port.responses.budgets = [foreignBudget(`${ACCOUNT}/budgets/quarterly`, 'project', { editable: false, deletable: true })];
    // The fake knows only budgets it created; Google answers the delete itself.
    await expect(service.deleteBudget(id, { name: `${ACCOUNT}/budgets/quarterly` })).rejects.toMatchObject({ code: 'not_found' });
    expect(port.calls.some(call => call.method === 'deleteBudget')).toBe(true);
  } finally { await close(); }
});

test('hidden, missing, disconnected and unlinked projects are refused before Google is asked to change anything', async () => {
  const { close, id, service, port, pool, options, targets } = await setup();
  try {
    const hidden = billing(pool, { ...actor, hiddenCloudTargetIds: [id] }, port, options);
    const missingId = randomUUID();
    for (const run of [
      (store: typeof service, target: string) => store.createBudget(target, alert),
      (store: typeof service, target: string) => store.updateBudget(target, { name: `${ACCOUNT}/budgets/x`, ...alert }),
      (store: typeof service, target: string) => store.deleteBudget(target, { name: `${ACCOUNT}/budgets/x` }),
    ]) {
      const asHidden = await run(hidden, id).catch(error => error);
      const asMissing = await run(service, missingId).catch(error => error);
      expect(asHidden).toMatchObject({ code: 'not_found', status: 404, message: 'Project was not found.' });
      expect({ ...asHidden, message: asHidden.message }).toEqual({ ...asMissing, message: asMissing.message });
    }
    expect(port.calls).toEqual([]);

    port.responses.connection = { billingEnabled: false, billingAccountName: null, consoleUrl: 'x' };
    await expect(service.createBudget(id, alert)).rejects.toMatchObject({
      code: 'billing_unlinked', status: 409, message: 'This project has no billing account linked. Link one in Google Cloud first.',
    });
    await expect(service.createBudget(id, { amount: 0, thresholds: [] })).rejects.toMatchObject({ code: 'invalid_request', status: 400 });

    await targets.disconnect(id);
    await expect(service.createBudget(id, alert)).rejects.toMatchObject({ code: 'target_disconnected', status: 409 });
    expect(port.calls.map(call => call.method)).toEqual(['readBillingInfo']);
  } finally { await close(); }
});

test('a refused change is written to Activity as failed, and the cache is read again', async () => {
  const { close, id, service, port, pool } = await setup();
  try {
    await service.get(id);
    port.denyBudgetWrites = true;
    const error = await service.createBudget(id, alert).catch(caught => caught);
    expect(error).toMatchObject({ code: 'permission_denied', status: 403, guidance: { roles: ['roles/billing.costsManager'] } });
    expect((await budgetAudit(pool)).map(entry => [entry.outcome, entry.details.code])).toEqual([['requested', undefined], ['failed', 'permission_denied']]);
    const { rows: [snapshot] } = await pool.query('SELECT observed_at FROM billing_cost_snapshots');
    expect(snapshot.observed_at).toBeNull();

    port.denyBudgetWrites = false;
    const { budget } = await service.createBudget(id, alert);
    port.conflictOnNextUpdate = true;
    await expect(service.updateBudget(id, { name: budget!.name, etag: budget!.etag, ...alert })).rejects.toMatchObject({
      code: 'conflict', status: 409, message: 'This budget changed in Google Cloud. Refresh and try again.',
    });
    port.createBudget = async () => { throw new Error('socket hang up'); };
    await expect(service.createBudget(id, alert)).rejects.toMatchObject({ code: 'provider_error', status: 502 });
    expect((await budgetAudit(pool)).at(-1)).toMatchObject({ outcome: 'failed', details: { code: 'provider_error' } });
    expect(JSON.stringify(await budgetAudit(pool))).not.toContain('socket hang up');
  } finally { await close(); }
});

test('a project has at most 5 budgets of its own', async () => {
  const { close, id, service, port } = await setup();
  try {
    port.responses.budgets = [foreignBudget(`${ACCOUNT}/budgets/shared`, 'billing_account')];
    for (let index = 0; index < 5; index++) await service.createBudget(id, { ...alert, displayName: `Budget ${index}` });
    await expect(service.createBudget(id, alert)).rejects.toMatchObject({
      code: 'budget_limit_reached', status: 409, message: 'This project already has 5 budgets of its own. Delete one before adding another.',
    });
  } finally { await close(); }
});

test('denied budget rights reach the page as budgetAccess', async () => {
  const { close, id, service, port } = await setup();
  try {
    port.denyBudgetWrites = true;
    expect((await service.get(id)).budgetAccess).toEqual({ canCreate: false, canUpdate: false, canDelete: false, currency: 'USD' });
  } finally { await close(); }
});

test('the currency goes with the amount: the account\'s on a create (read again when not cached), the budget\'s own on an edit', async () => {
  const { close, id, service, port, pool } = await setup();
  try {
    await service.get(id);
    port.responses.budgetAccess = { canCreate: true, canUpdate: true, canDelete: true, currency: 'EUR' };
    const created = await service.createBudget(id, alert);
    // The cached rights said USD: the cache is what a create uses when it has the currency.
    expect(port.calls.find(call => call.method === 'createBudget')).toMatchObject({ currency: 'USD' });
    expect(created.billing.budgetAccess?.currency).toBe('EUR');

    await service.updateBudget(id, { name: created.budget!.name, ...alert });
    expect(port.calls.find(call => call.method === 'updateBudget')).toMatchObject({ currency: 'USD' });

    // No currency cached: it is read again for the write.
    await pool.query('UPDATE billing_cost_snapshots SET budget_access = NULL');
    const before = port.calls.length;
    await service.createBudget(id, alert);
    expect(port.calls.slice(before).map(call => call.method).slice(0, 4)).toEqual(['readBillingInfo', 'listBudgets', 'readBudgetAccess', 'createBudget']);
    expect(port.calls.filter(call => call.method === 'createBudget').at(-1)).toMatchObject({ currency: 'EUR' });

    // That read failing leaves the currency out; the create still goes ahead.
    await pool.query('UPDATE billing_cost_snapshots SET budget_access = NULL');
    port.responses.budgetAccess = new Error('offline');
    await service.createBudget(id, alert);
    expect(port.calls.filter(call => call.method === 'createBudget').at(-1)).toMatchObject({ currency: null });
    const entries = await budgetAudit(pool);
    expect(entries.filter(entry => entry.action === 'billing_budget_create' && entry.outcome === 'succeeded').map(entry => entry.details.currency))
      .toEqual(['USD', 'EUR', null]);
  } finally { await close(); }
});

test('through the Google adapter: this project named by ID, by number or both is one project, and an edit never sends budgetFilter', async () => {
  const harness = await createHarness();
  try {
    const target = await harness.targets.register({ projectId: 'target-project', displayName: 'Target', defaultRegion: 'us-central1' });
    const account = 'billingAccounts/AA-BB';
    const google = (name: string, projects: string[]) => ({
      name: `${account}/budgets/${name}`, displayName: name, etag: `etag-${name}`,
      budgetFilter: { projects, calendarPeriod: 'MONTH' },
      amount: { specifiedAmount: { currencyCode: 'EUR', units: '10' } },
      thresholdRules: [{ thresholdPercent: 1, spendBasis: 'CURRENT_SPEND' }],
    });
    const budgets = [
      google('by-number', ['projects/12345']),
      google('by-id', ['projects/target-project']),
      google('by-both', ['projects/target-project', 'projects/12345']),
      google('with-other', ['projects/target-project', 'projects/999']),
    ];
    const sent: { method: string; url: string; body: unknown }[] = [];
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      sent.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.endsWith('/billingInfo')) return Response.json({ billingEnabled: true, billingAccountName: account });
      if (url.endsWith(':testIamPermissions')) return Response.json({ permissions: ['billing.budgets.update'] });
      if (url.endsWith(`/v1/${account}`)) return Response.json({ name: account, currencyCode: 'EUR' });
      if (url.includes('cloudresourcemanager')) return Response.json({ projectNumber: '12345' });
      if (method === 'PATCH') return Response.json({ ...budgets[1], displayName: 'Edited', etag: 'etag-new' });
      return Response.json({ budgets });
    });
    const adapter = new GcpBillingAdapter({ getAccessToken: async () => 'token' }, fetcher);
    const service = billing(harness.pool, actor, adapter);

    const view = await service.get(target.id);
    expect(view.budgets.data?.map(budget => [budget.displayName, budget.scope, budget.editable, budget.deletable])).toEqual([
      ['by-number', 'project', true, true], ['by-id', 'project', true, true], ['by-both', 'project', true, true],
      ['with-other', 'multiple_projects', false, false],
    ]);
    expect(view.budgetAccess).toEqual({ canCreate: false, canUpdate: true, canDelete: false, currency: 'EUR' });

    const edited = await service.updateBudget(target.id, { name: `${account}/budgets/by-id`, etag: 'etag-by-id', ...alert });
    expect(edited.budget).toMatchObject({ displayName: 'Edited', editable: true });
    const patch = sent.find(request => request.method === 'PATCH')!;
    expect(patch.body).not.toHaveProperty('budgetFilter');
    expect(patch.body).toMatchObject({ etag: 'etag-by-id', amount: { specifiedAmount: { currencyCode: 'EUR', units: '100', nanos: 0 } } });
    expect(new URL(patch.url).searchParams.get('updateMask')).not.toMatch(/budgetFilter/);

    await expect(service.updateBudget(target.id, { name: `${account}/budgets/with-other`, ...alert }))
      .rejects.toMatchObject({ code: 'budget_not_editable' });
    expect(sent.filter(request => request.method === 'PATCH')).toHaveLength(1);
  } finally { await harness.close(); }
});
