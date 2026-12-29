import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { GcpBillingAdapter } from '../packages/gcp/src/gcp-billing';
import { FakeBillingAdapter } from '../packages/gcp/src/fakes/gcp-billing';
import { resetQuotaProjectMemory } from '../packages/gcp/src/gcp-user-credentials';

const target = { projectId: 'target-project' };
const account = 'billingAccounts/AA-BB';

function adapter(...pages: Response[]) {
  const tokens = { getAccessToken: vi.fn(async (_projectId: string) => 'target-token') };
  const fetcher = vi.fn<typeof fetch>();
  for (const page of pages) fetcher.mockResolvedValueOnce(page);
  return { billing: new GcpBillingAdapter(tokens, fetcher), fetcher, tokens };
}

test('reads billing status independently of account linkage and filters budgets across pages', async () => {
  const budget = {
    name: account + '/budgets/1', amount: { specifiedAmount: { currencyCode: 'USD', units: '9007199254740993', nanos: 250000000 } },
  };
  const { billing, fetcher, tokens } = adapter(
    Response.json({ billingEnabled: false, billingAccountName: account }),
    Response.json({ projectNumber: '12345' }),
    Response.json({ budgets: [budget, { ...budget, budgetFilter: { projects: ['projects/999'] } }], nextPageToken: 'next&one' }),
    Response.json({ budgets: [
      { ...budget, budgetFilter: { projects: ['projects/12345'] } },
      { ...budget, budgetFilter: { projects: ['projects/12345', 'projects/999'] } },
      { ...budget, amount: { lastPeriodAmount: {} }, thresholdRules: [{ thresholdPercent: 0.8, spendBasis: 'FORECASTED_SPEND' }],
        budgetFilter: { services: ['services/abc'], customPeriod: { startDate: { year: 2026, month: 1, day: 2 } } } },
    ] }),
  );
  expect(await billing.readBillingInfo(target)).toMatchObject({ billingEnabled: false, billingAccountName: account });
  const budgets = await billing.listBudgets(target, account);
  expect(budgets.map(b => b.scope)).toEqual(['billing_account', 'project', 'multiple_projects', 'filtered']);
  expect(budgets[0].amount).toEqual({ type: 'specified', money: { currency: 'USD', amount: '9007199254740993.25' } });
  expect(budgets[3]).toMatchObject({
    amount: { type: 'last_period' }, period: { type: 'custom', startDate: '2026-01-02', endDate: null },
    thresholds: [{ thresholdPercent: 0.8, spendBasis: 'FORECASTED_SPEND' }], filterSummary: { services: ['services/abc'] },
  });
  expect(fetcher.mock.calls[3][0]).toContain('pageToken=next%26one');
  expect(tokens.getAccessToken.mock.calls.map(args => args[0])).toEqual(Array(4).fill(target.projectId));
});

test('adds enable guidance only for a structured disabled-service response with a valid service name', async () => {
  const { billing } = adapter(
    Response.json({ error: { details: [{ reason: 'SERVICE_DISABLED' }] } }, { status: 403 }),
    Response.json({ error: { details: [{ reason: 'SERVICE_DISABLED', metadata: { service: 'https://bad.example' } }] } }, { status: 403 }),
    Response.json({ error: { message: 'Enable cloudbilling.googleapis.com' } }, { status: 403 }),
  );
  await expect(billing.readBillingInfo(target)).rejects.toMatchObject({ code: 'api_disabled', guidance: {
    enableApi: { serviceName: 'cloudbilling.googleapis.com', projectId: target.projectId },
  } });
  await expect(billing.readBillingInfo(target)).rejects.not.toHaveProperty('guidance.enableApi');
  await expect(billing.readBillingInfo(target)).rejects.toMatchObject({ code: 'permission_denied' });
});

test('uses ErrorInfo.metadata.consumer project (including numeric lookup) and omits auto-enable when unresolved', async () => {
  const { billing } = adapter(
    // 1. Conflicting consumer project ID overrides requested projectId
    Response.json({
      error: {
        details: [{
          reason: 'SERVICE_DISABLED',
          metadata: { service: 'cloudbilling.googleapis.com', consumer: 'projects/other-consumer' },
        }],
      },
    }, { status: 403 }),
    // 2. Numeric consumer resolved via Cloud Resource Manager
    Response.json({
      error: {
        details: [{
          reason: 'SERVICE_DISABLED',
          metadata: { service: 'cloudbilling.googleapis.com', consumer: 'projects/9876543210' },
        }],
      },
    }, { status: 403 }),
    Response.json({ projectId: 'resolved-consumer' }, { status: 200 }),
    // 3. Numeric consumer fails lookup -> fail closed (omit enableApi)
    Response.json({
      error: {
        details: [{
          reason: 'SERVICE_DISABLED',
          metadata: { service: 'cloudbilling.googleapis.com', consumer: 'projects/1111222233' },
        }],
      },
    }, { status: 403 }),
    Response.json({ error: { message: 'denied' } }, { status: 403 }),
  );

  await expect(billing.readBillingInfo(target)).rejects.toMatchObject({
    code: 'api_disabled',
    guidance: { enableApi: { serviceName: 'cloudbilling.googleapis.com', projectId: 'other-consumer' } },
  });
  await expect(billing.readBillingInfo(target)).rejects.toMatchObject({
    code: 'api_disabled',
    guidance: { enableApi: { serviceName: 'cloudbilling.googleapis.com', projectId: 'resolved-consumer' } },
  });
  await expect(billing.readBillingInfo(target)).rejects.not.toHaveProperty('guidance.enableApi');
});

test('fake preserves supplied errors and records arguments', async () => {
  const fake = new FakeBillingAdapter();
  await expect(fake.listBudgets(target, account)).resolves.toEqual([]);
  fake.responses.budgets = new Error('test failure');
  await expect(fake.listBudgets(target, account)).rejects.toThrow('test failure');
  expect(fake.calls).toEqual([
    { method: 'listBudgets', projectId: target.projectId, billingAccountName: account },
    { method: 'listBudgets', projectId: target.projectId, billingAccountName: account },
  ]);
});

test('permission guidance names the signed-in Google account in plain words, never a service account (L7/N8)', async () => {
  const { billing } = adapter(Response.json({ error: { status: 'PERMISSION_DENIED' } }, { status: 403 }));
  const failure = await billing.readBillingInfo(target).catch((error: unknown) => error) as { guidance?: { message?: string } };
  expect(failure.guidance?.message).toContain('Your Google account needs the Browser role');
  expect(failure.guidance?.message).not.toMatch(/service account|target project|Access & setup/);
});

// Modelled on Google's real answer to a budgets list sent with a gcloud sign-in and no quota project:
// 403 PERMISSION_DENIED, ErrorInfo SERVICE_DISABLED for billingbudgets.googleapis.com, consumer = Google's
// own sign-in project (a number the account cannot look up). The number here is made up.
const googleSignInProject = 'projects/100000000001';
const serviceDisabled = (consumer: string, service = 'billingbudgets.googleapis.com') => Response.json({ error: {
  code: 403, status: 'PERMISSION_DENIED',
  message: `Your application is authenticating by using local Application Default Credentials. The ${service} API requires a quota project, which is not set by default.`,
  details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED', domain: 'googleapis.com',
    metadata: { service, consumer } }],
} }, { status: 403 });
// Modelled on Google's USER_PROJECT_DENIED answer (the account lacks serviceusage.services.use on the named project).
const userProjectDenied = () => Response.json({ error: {
  code: 403, status: 'PERMISSION_DENIED',
  message: "Caller does not have required permission to use project target-project. Grant the caller the roles/serviceusage.serviceUsageConsumer role, or a custom role with the serviceusage.services.use permission.",
  details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'USER_PROJECT_DENIED', domain: 'googleapis.com',
    metadata: { service: 'billingbudgets.googleapis.com', consumer: 'projects/target-project' } }],
} }, { status: 403 });
const quotaHeader = (call: Parameters<typeof fetch>) => new Headers(call[1]?.headers).get('x-goog-user-project');

describe('budgets name the viewed project as quota project', () => {
  beforeEach(() => resetQuotaProjectMemory());
  afterEach(() => resetQuotaProjectMemory());

  test('the budgets request carries x-goog-user-project; the billing link and project reads do not', async () => {
    const { billing, fetcher } = adapter(
      Response.json({ billingEnabled: true, billingAccountName: account }),
      Response.json({ projectNumber: '12345' }),
      Response.json({ budgets: [] }),
    );
    await billing.readBillingInfo(target);
    await billing.listBudgets(target, account);
    expect(fetcher.mock.calls.map(call => [String(call[0]).split('?')[0], quotaHeader(call)])).toEqual([
      ['https://cloudbilling.googleapis.com/v1/projects/target-project/billingInfo', null],
      ['https://cloudresourcemanager.googleapis.com/v1/projects/target-project', null],
      ['https://billingbudgets.googleapis.com/v1/billingAccounts/AA-BB/budgets', 'target-project'],
    ]);
  });

  test('Billing Budgets off in the viewed project: says so for that project, with the switch, and no extra lookup', async () => {
    // A gcloud sign-in: without the header the request is counted against Google's own sign-in project.
    const { billing, fetcher } = adapter(Response.json({ projectNumber: '12345' }), serviceDisabled('projects/12345'),
      serviceDisabled(googleSignInProject));
    await expect(billing.listBudgets(target, account)).rejects.toMatchObject({
      code: 'api_disabled', message: 'The billingbudgets.googleapis.com API is turned off in target-project.',
      guidance: { enableApi: { serviceName: 'billingbudgets.googleapis.com', projectId: 'target-project' } },
    });
    // One try without the header, and no lookup of the project that answer named: the first answer stands.
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect([quotaHeader(fetcher.mock.calls[1]), quotaHeader(fetcher.mock.calls[2])]).toEqual(['target-project', null]);
  });

  test('a service-account or VM sign-in reads budgets through its own project when the API is off in the viewed one', async () => {
    // Without the header Google counts the request against the service account's own project, where the API is on.
    const budget = { name: account + '/budgets/1', budgetFilter: { projects: ['projects/12345'] },
      amount: { specifiedAmount: { currencyCode: 'USD', units: '10' } } };
    const { billing, fetcher } = adapter(Response.json({ projectNumber: '12345' }), serviceDisabled('projects/12345'),
      Response.json({ budgets: [budget] }));
    expect(await billing.listBudgets(target, account)).toHaveLength(1);
    expect([quotaHeader(fetcher.mock.calls[1]), quotaHeader(fetcher.mock.calls[2])]).toEqual(['target-project', null]);
  });

  test('"ask for the role, then refresh" works: a refused quota project is tried again on the next read', async () => {
    const tokens = { getAccessToken: vi.fn(async () => 'target-token') };
    // First read: the account lacks serviceusage.services.use on the viewed project.
    const before = vi.fn<typeof fetch>();
    for (const page of [Response.json({ projectNumber: '12345' }), userProjectDenied(), serviceDisabled(googleSignInProject),
      Response.json({ error: { code: 403, status: 'PERMISSION_DENIED' } }, { status: 403 })]) before.mockResolvedValueOnce(page);
    await expect(new GcpBillingAdapter(tokens, before).listBudgets(target, account)).rejects.toMatchObject({ code: 'permission_denied' });
    // The role is granted and the user refreshes at once: Google now answers the request with the header.
    const after = vi.fn<typeof fetch>();
    for (const page of [Response.json({ projectNumber: '12345' }), Response.json({ budgets: [] })]) after.mockResolvedValueOnce(page);
    expect(await new GcpBillingAdapter(tokens, after).listBudgets(target, account)).toEqual([]);
    expect(quotaHeader(after.mock.calls[1])).toBe('target-project');
  });

  test('quota project refused: asks once more without it, then names the missing permission, never "turned off"', async () => {
    const { billing, fetcher } = adapter(
      Response.json({ projectNumber: '12345' }),
      userProjectDenied(),
      serviceDisabled(googleSignInProject),
      Response.json({ error: { code: 403, status: 'PERMISSION_DENIED' } }, { status: 403 }),
    );
    const error = await billing.listBudgets(target, account).catch(caught => caught);
    expect(error).toMatchObject({ code: 'permission_denied', guidance: { roles: ['roles/serviceusage.serviceUsageConsumer'] } });
    expect(error.message).toContain('target-project');
    expect(`${error.message} ${error.guidance.message}`).not.toMatch(/turned off|Enable /);
    expect(error).not.toHaveProperty('guidance.enableApi');
    expect([quotaHeader(fetcher.mock.calls[1]), quotaHeader(fetcher.mock.calls[2])]).toEqual(['target-project', null]);
  });

  test('a consumer the account cannot see gets no "turn the API on" advice', async () => {
    const { billing } = adapter(
      serviceDisabled(googleSignInProject, 'cloudbilling.googleapis.com'),
      Response.json({ error: { code: 403, status: 'PERMISSION_DENIED' } }, { status: 403 }),
    );
    const error = await billing.readBillingInfo(target).catch(caught => caught);
    expect(error.code).not.toBe('api_disabled');
    expect(error.message).toContain(googleSignInProject);
    expect(error.message).not.toMatch(/^The .* API is turned off/);
    expect(error).not.toHaveProperty('guidance.enableApi');
  });
});

describe('budget alerts: Billing Budgets API writes', () => {
  beforeEach(() => resetQuotaProjectMemory());
  afterEach(() => resetQuotaProjectMemory());

  const alert = {
    displayName: 'target-project monthly budget', amount: 1234.5, emailProjectOwners: true,
    thresholds: [{ percent: 50, forecast: false }, { percent: 100, forecast: true }],
  };
  const stored = (extra: object = {}) => ({
    name: `${account}/budgets/b1`, displayName: alert.displayName, etag: 'etag-2',
    budgetFilter: { projects: ['projects/12345'], calendarPeriod: 'MONTH', creditTypesTreatment: 'INCLUDE_ALL_CREDITS' },
    amount: { specifiedAmount: { currencyCode: 'EUR', units: '1234', nanos: 500000000 } },
    thresholdRules: [{ thresholdPercent: 0.5, spendBasis: 'CURRENT_SPEND' }, { thresholdPercent: 1, spendBasis: 'FORECASTED_SPEND' }],
    notificationsRule: { enableProjectLevelRecipients: true },
    ...extra,
  });
  const bodyOf = (call: Parameters<typeof fetch>) => JSON.parse(String(call[1]?.body));

  test('create posts a monthly budget for the project number, in the account currency, and reads it back', async () => {
    const { billing, fetcher } = adapter(Response.json({ projectNumber: '12345' }), Response.json(stored()));
    const budget = await billing.createBudget(target, account, alert, 'EUR');
    const [url, init] = fetcher.mock.calls[1]!;
    expect(url).toBe('https://billingbudgets.googleapis.com/v1/billingAccounts/AA-BB/budgets');
    expect(init?.method).toBe('POST');
    expect(quotaHeader(fetcher.mock.calls[1]!)).toBe('target-project');
    expect(bodyOf(fetcher.mock.calls[1]!)).toEqual({
      displayName: 'target-project monthly budget',
      amount: { specifiedAmount: { currencyCode: 'EUR', units: '1234', nanos: 500000000 } },
      thresholdRules: [{ thresholdPercent: 0.5, spendBasis: 'CURRENT_SPEND' }, { thresholdPercent: 1, spendBasis: 'FORECASTED_SPEND' }],
      notificationsRule: { enableProjectLevelRecipients: true },
      budgetFilter: { projects: ['projects/12345'], calendarPeriod: 'MONTH' },
    });
    expect(budget).toMatchObject({
      name: `${account}/budgets/b1`, scope: 'project', etag: 'etag-2', emailProjectOwners: true, editable: true, deletable: true,
      amount: { type: 'specified', money: { currency: 'EUR', amount: '1234.5' } },
    });
    // A write is sent once, never retried like a read.
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  test('an unknown currency is left out of the amount', async () => {
    const { billing, fetcher } = adapter(Response.json({ projectNumber: '12345' }), Response.json(stored()));
    await billing.createBudget(target, account, alert, null);
    expect(bodyOf(fetcher.mock.calls[1]!).amount).toEqual({ specifiedAmount: { units: '1234', nanos: 500000000 } });
  });

  test('update patches only the fields Soldeck sets, with the etag, and delete removes the named budget', async () => {
    const { billing, fetcher } = adapter(
      Response.json({ projectNumber: '12345' }), Response.json(stored({ etag: 'etag-3' })),
      Response.json({ projectNumber: '12345' }), Response.json({}),
    );
    expect(await billing.updateBudget(target, `${account}/budgets/b1`, alert, 'etag-2', 'EUR')).toMatchObject({ etag: 'etag-3' });
    const patch = new URL(String(fetcher.mock.calls[1]![0]));
    expect(fetcher.mock.calls[1]![1]?.method).toBe('PATCH');
    expect(patch.pathname).toBe('/v1/billingAccounts/AA-BB/budgets/b1');
    // The etag is in the mask (Google checks it only then); the owners' emails are not (Google ignores an edit of them).
    expect(patch.searchParams.get('updateMask')).toBe('displayName,amount.specifiedAmount,thresholdRules,etag');
    expect(bodyOf(fetcher.mock.calls[1]!)).not.toHaveProperty('notificationsRule');
    expect(bodyOf(fetcher.mock.calls[1]!)).toMatchObject({
      etag: 'etag-2', amount: { specifiedAmount: { currencyCode: 'EUR', units: '1234', nanos: 500000000 } },
    });
    expect(bodyOf(fetcher.mock.calls[1]!)).not.toHaveProperty('budgetFilter');
    expect(quotaHeader(fetcher.mock.calls[1]!)).toBe('target-project');
    await billing.deleteBudget(target, `${account}/budgets/b1`);
    expect(fetcher.mock.calls[3]![1]?.method).toBe('DELETE');
    expect(String(fetcher.mock.calls[3]![0])).toBe('https://billingbudgets.googleapis.com/v1/billingAccounts/AA-BB/budgets/b1');
  });

  test('an update without a known etag sends none', async () => {
    const { billing, fetcher } = adapter(Response.json({ projectNumber: '12345' }), Response.json(stored()));
    await billing.updateBudget(target, `${account}/budgets/b1`, alert, null, 'EUR');
    expect(bodyOf(fetcher.mock.calls[1]!)).not.toHaveProperty('etag');
    expect(new URL(String(fetcher.mock.calls[1]![0])).searchParams.get('updateMask')).toBe('displayName,amount.specifiedAmount,thresholdRules');
  });

  test('a delete answered with an empty object or with no body at all succeeds; a page that is not JSON does not', async () => {
    const { billing } = adapter(
      Response.json({ projectNumber: '12345' }), Response.json({}),
      Response.json({ projectNumber: '12345' }), new Response('', { status: 200 }),
      Response.json({ projectNumber: '12345' }), new Response('<html>proxy</html>', { status: 200 }),
    );
    await expect(billing.deleteBudget(target, `${account}/budgets/b1`)).resolves.toBeUndefined();
    await expect(billing.deleteBudget(target, `${account}/budgets/b1`)).resolves.toBeUndefined();
    await expect(billing.deleteBudget(target, `${account}/budgets/b1`)).rejects.toMatchObject({ code: 'provider_error', status: 502 });
  });

  test('a malformed budget name is refused before anything is sent', async () => {
    const { billing, fetcher } = adapter();
    for (const name of ['billingAccounts/AA-BB/budgets/../x', 'projects/p/budgets/b1', `${account}/budgets/b1?updateMask=x`]) {
      await expect(billing.updateBudget(target, name, alert, null, null)).rejects.toMatchObject({ code: 'not_found', message: 'Budget not found.' });
      await expect(billing.deleteBudget(target, name)).rejects.toMatchObject({ code: 'not_found' });
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  test('Google refusals become plain errors: the role to ask for, a conflict, a missing budget, refused settings', async () => {
    const { billing } = adapter(
      Response.json({ projectNumber: '12345' }), Response.json({ error: { code: 403, status: 'PERMISSION_DENIED' } }, { status: 403 }),
      Response.json({ projectNumber: '12345' }), Response.json({ error: { code: 409, status: 'ABORTED' } }, { status: 409 }),
      Response.json({ projectNumber: '12345' }), Response.json({ error: { code: 400, status: 'FAILED_PRECONDITION', message: 'Precondition check failed.' } }, { status: 400 }),
      Response.json({ projectNumber: '12345' }), Response.json({ error: { code: 404, status: 'NOT_FOUND' } }, { status: 404 }),
      Response.json({ projectNumber: '12345' }),
      Response.json({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Budget amount currency must match the billing account.' } }, { status: 400 }),
    );
    const denied = await billing.createBudget(target, account, alert, 'EUR').catch(caught => caught);
    expect(denied).toMatchObject({ code: 'permission_denied', status: 403, guidance: { roles: ['roles/billing.costsManager'] } });
    expect(denied.guidance.message).toContain('Billing Account Costs Manager');
    const conflict = { code: 'conflict', status: 409, message: 'This budget changed in Google Cloud. Refresh and try again.' };
    await expect(billing.updateBudget(target, `${account}/budgets/b1`, alert, 'old', 'EUR')).rejects.toMatchObject(conflict);
    await expect(billing.updateBudget(target, `${account}/budgets/b1`, alert, 'old', 'EUR')).rejects.toMatchObject(conflict);
    await expect(billing.deleteBudget(target, `${account}/budgets/b1`)).rejects.toMatchObject({ code: 'not_found', status: 404 });
    await expect(billing.createBudget(target, account, alert, 'EUR')).rejects.toMatchObject({
      code: 'invalid_request', status: 400,
      guidance: { message: 'Google Cloud said: Budget amount currency must match the billing account.' },
    });
  });

  test('reads still name the viewer role when refused', async () => {
    const { billing } = adapter(Response.json({ projectNumber: '12345' }),
      Response.json({ error: { code: 403, status: 'PERMISSION_DENIED' } }, { status: 403 }));
    await expect(billing.listBudgets(target, account)).rejects.toMatchObject({ guidance: { roles: ['roles/billing.viewer'] } });
  });

  test('budgets that are not this project\'s alone, or not a monthly set amount, are not offered for editing', async () => {
    const base = stored();
    const { billing } = adapter(Response.json({ projectNumber: '12345' }), Response.json({ budgets: [
      { ...base, name: `${account}/budgets/mine` },
      { ...base, name: `${account}/budgets/by-id`, budgetFilter: { projects: ['projects/target-project'] } },
      { ...base, name: `${account}/budgets/by-both`, budgetFilter: { projects: ['projects/12345', 'projects/target-project'] } },
      { ...base, name: `${account}/budgets/two`, budgetFilter: { projects: ['projects/12345', 'projects/999'] } },
      { ...base, name: `${account}/budgets/all`, budgetFilter: {} },
      { ...base, name: `${account}/budgets/services`, budgetFilter: { projects: ['projects/12345'], services: ['services/x'] } },
      { ...base, name: `${account}/budgets/quarter`, budgetFilter: { projects: ['projects/12345'], calendarPeriod: 'QUARTER' } },
      { ...base, name: `${account}/budgets/last`, amount: { lastPeriodAmount: {} } },
      { ...base, name: `${account}/budgets/credits`, budgetFilter: { projects: ['projects/12345'], creditTypes: ['PROMOTION'], creditTypesTreatment: 'INCLUDE_SPECIFIED_CREDITS' } },
    ] }));
    const rights = (await billing.listBudgets(target, account)).map(b => [b.name.split('/').pop(), b.editable, b.deletable]);
    expect(rights).toEqual([
      ['mine', true, true], ['by-id', true, true], ['by-both', true, true], ['two', false, false], ['all', false, false], ['services', false, false],
      ['quarter', false, true], ['last', false, true], ['credits', false, true],
    ]);
  });

  test('budget access asks the billing account for the three permissions and its currency', async () => {
    const { billing, fetcher } = adapter(
      Response.json({ permissions: ['billing.budgets.create', 'billing.budgets.delete'] }),
      Response.json({ name: account, currencyCode: 'EUR' }),
    );
    expect(await billing.readBudgetAccess(target, account)).toEqual({ canCreate: true, canUpdate: false, canDelete: true, currency: 'EUR' });
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe('https://cloudbilling.googleapis.com/v1/billingAccounts/AA-BB:testIamPermissions');
    expect(JSON.parse(String(init?.body))).toEqual({ permissions: ['billing.budgets.create', 'billing.budgets.update', 'billing.budgets.delete'] });
    expect(String(fetcher.mock.calls[1]![0])).toBe('https://cloudbilling.googleapis.com/v1/billingAccounts/AA-BB');
  });

  test('a refused currency read leaves the currency unknown; a refused permission check fails', async () => {
    const tokens = { getAccessToken: vi.fn(async () => 'target-token') };
    const fetcher = vi.fn<typeof fetch>(async input => String(input).endsWith(':testIamPermissions')
      ? Response.json({ permissions: ['billing.budgets.update'] })
      : Response.json({ error: { code: 403, status: 'PERMISSION_DENIED' } }, { status: 403 }));
    expect(await new GcpBillingAdapter(tokens, fetcher).readBudgetAccess(target, account))
      .toEqual({ canCreate: false, canUpdate: true, canDelete: false, currency: null });
    const failing = vi.fn<typeof fetch>(async () => Response.json({ error: { code: 403, status: 'PERMISSION_DENIED' } }, { status: 403 }));
    await expect(new GcpBillingAdapter(tokens, failing).readBudgetAccess(target, account)).rejects.toMatchObject({ code: 'permission_denied' });
  });
});

describe('the fake keeps budgets in memory', () => {
  const alert = { displayName: 'Mine', amount: 10, emailProjectOwners: false, thresholds: [{ percent: 100, forecast: false }] };

  test('create, list, edit and delete go round, and the switches refuse like Google', async () => {
    const fake = new FakeBillingAdapter();
    const created = await fake.createBudget(target, account, alert, 'EUR');
    expect(created).toMatchObject({ scope: 'project', editable: true, deletable: true, displayName: 'Mine' });
    expect(await fake.listBudgets(target, account)).toEqual([created]);
    expect(await fake.listBudgets({ projectId: 'other-project' }, account)).toEqual([]);
    const edited = await fake.updateBudget(target, created.name, { ...alert, amount: 20 }, created.etag, 'EUR');
    expect(edited.amount).toEqual({ type: 'specified', money: { currency: 'EUR', amount: '20' } });
    await expect(fake.updateBudget(target, created.name, alert, created.etag, 'EUR')).rejects.toMatchObject({ code: 'conflict' });
    fake.conflictOnNextUpdate = true;
    await expect(fake.updateBudget(target, created.name, alert, edited.etag, 'EUR')).rejects.toMatchObject({ code: 'conflict' });
    fake.denyBudgetWrites = true;
    await expect(fake.deleteBudget(target, created.name)).rejects.toMatchObject({ code: 'permission_denied' });
    expect(await fake.readBudgetAccess(target, account)).toMatchObject({ canCreate: false, canUpdate: false, canDelete: false });
    fake.denyBudgetWrites = false;
    await fake.deleteBudget(target, created.name);
    expect(await fake.listBudgets(target, account)).toEqual([]);
    await expect(fake.deleteBudget(target, created.name)).rejects.toMatchObject({ code: 'not_found' });
  });
});
