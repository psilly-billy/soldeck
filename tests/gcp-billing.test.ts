import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { GcpBillingAdapter } from '../packages/gcp/src/gcp-billing';
import { FakeBillingAdapter } from '../packages/gcp/src/fakes/gcp-billing';
import { resetQuotaProjectMemory } from '../packages/gcp/src/gcp-user-credentials';

const target = { projectId: 'target-project' };
const config = { billingProjectId: 'billing-project', datasetId: 'export_data', tableName: 'export_table' };
const account = 'billingAccounts/AA-BB';
const result = (...values: (string | null)[]) => ({ f: values.map(v => ({ v })) });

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

test('submits precisely two bounded, named queries and polls and pages using the job location', async () => {
  const job = { jobId: 'job-1', location: 'europe-west1' };
  const total = ['123.456', '-23.456', '100', '2', '2026-01-01T10:00:00Z'];
  const { billing, fetcher, tokens } = adapter(
    Response.json({ jobComplete: false, jobReference: job }),
    Response.json({ jobComplete: true, rows: [result('period', 'USD', '202601', '', '', ...total)], pageToken: 'next' }),
    Response.json({ jobComplete: true, rows: [
      result('period', 'EUR', '202512', '', '', ...total),
      result('service', 'USD', '202601', 'svc', 'Compute', ...total),
      result('sku', 'USD', '202601', 'sku', 'CPU', ...total),
    ] }),
    Response.json({ jobComplete: true, rows: [result('daily', 'USD', '2026-01-01', '', '', ...total)] }),
  );
  expect(await billing.readCosts(target, config, '202601')).toMatchObject({
    invoiceMonth: '202601', previousInvoiceMonth: '202512',
    currencies: [
      { currency: 'EUR', current: null, previous: { net: '100' } },
      { currency: 'USD', current: { gross: '123.456', credits: '-23.456', rowCount: '2' },
        services: [{ id: 'svc' }], skus: [{ id: 'sku' }], daily: [{ date: '2026-01-01' }] },
    ],
  });
  const posts = fetcher.mock.calls.filter(([, init]) => init?.method === 'POST');
  expect(posts).toHaveLength(2);
  for (const [url, init] of posts) {
    expect(url).toContain('/projects/billing-project/queries');
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ useLegacySql: false, parameterMode: 'NAMED', maximumBytesBilled: '1073741824', timeoutMs: 10000 });
    expect(body.requestId).toHaveLength(36);
    expect(body.query).toContain('`billing-project.export_data.export_table`');
    expect(body.query).toContain('SELECT SUM(CAST(credit.amount AS NUMERIC)) FROM UNNEST(credits)');
    expect(body.queryParameters[0]).toMatchObject({ name: 'projectId', parameterValue: { value: target.projectId } });
  }
  expect(String(fetcher.mock.calls[1][0])).toContain('queries/job-1?timeoutMs=2000&location=europe-west1');
  expect(String(fetcher.mock.calls[2][0])).toContain('location=europe-west1&pageToken=next');
  expect(tokens.getAccessToken.mock.calls.map(args => args[0])).toEqual(Array(4).fill(target.projectId));
});

test.each([
  [403, { details: [{ reason: 'SERVICE_DISABLED', metadata: { service: 'bigquery.googleapis.com' } }] }, 'api_disabled'],
  [403, { status: 'PERMISSION_DENIED' }, 'permission_denied'],
  [404, { errors: [{ reason: 'notFound' }] }, 'table_not_found'],
  [400, { errors: [{ reason: 'bytesBilledLimitExceeded' }] }, 'bytes_limit_exceeded'],
])('maps BigQuery status %s and structured reasons', async (status, error, code) => {
  const { billing, fetcher } = adapter(Response.json({ error }, { status }));
  await expect(billing.readCosts(target, config, '202601')).rejects.toMatchObject({ code, guidance: { api: 'bigquery.googleapis.com' } });
  if (code === 'api_disabled') {
    fetcher.mockResolvedValueOnce(Response.json({ error }, { status }));
    await expect(billing.readCosts(target, config, '202601')).rejects.toMatchObject({
      guidance: { enableApi: { serviceName: 'bigquery.googleapis.com', projectId: config.billingProjectId } },
    });
  }
  expect(fetcher).toHaveBeenCalledTimes(code === 'api_disabled' ? 2 : 1);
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

test('validates identifiers and months before requesting credentials', async () => {
  const { billing, tokens } = adapter();
  await expect(billing.readCosts(target, { ...config, tableName: 'x`.y' }, '202601')).rejects.toMatchObject({ code: 'invalid_request' });
  await expect(billing.readCosts(target, config, '202613')).rejects.toMatchObject({ code: 'invalid_request' });
  expect(tokens.getAccessToken).not.toHaveBeenCalled();
});

test('cancels a known timed-out job in its region without starting another query', async () => {
  const { billing, fetcher } = adapter(
    Response.json({ jobComplete: false, jobReference: { jobId: 'slow-job', location: 'EU' } }),
    // The poll is a read: tried again after 504 (transient-read.ts), here four times in all.
    ...Array.from({ length: 4 }, () => Response.json({}, { status: 504 })),
    Response.json({}),
  );
  await expect(billing.readCosts(target, config, '202601')).rejects.toMatchObject({ code: 'provider_timeout' });
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    expect.stringContaining('/queries'), ...Array.from({ length: 4 }, () => expect.stringContaining('/queries/slow-job?')),
    expect.stringContaining('/jobs/slow-job/cancel?location=EU'),
  ]);
});

test('fake preserves supplied errors and records arguments', async () => {
  const fake = new FakeBillingAdapter({ scenario: 'year_rollover' });
  await expect(fake.readCosts(target, config, '202601')).resolves.toMatchObject({ previousInvoiceMonth: '202512' });
  fake.responses.costs = new Error('test failure');
  await expect(fake.readCosts(target, config, '202602')).rejects.toThrow('test failure');
  expect(fake.calls).toHaveLength(2);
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
