// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CloudTargetBilling } from '../packages/core/src/billing';

const { useWorkspaceMock, useIamMock } = vi.hoisted(() => ({
  useWorkspaceMock: vi.fn(),
  useIamMock: vi.fn(),
}));

vi.mock('@/components/workspace/workspace-context', () => ({
  useWorkspace: useWorkspaceMock,
}));

vi.mock('@/components/workspace/iam-context', () => ({
  useIam: useIamMock,
}));

import { BillingTab } from '../apps/web/src/components/workspace/billing-tab';
import { BillingConfigForm } from '../apps/web/src/components/workspace/billing-config-form';
import { ViewerContext } from '../apps/web/src/components/started-by';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const unconfiguredBilling: CloudTargetBilling = {
  cloudTargetId: 'target-1',
  config: null,
  connection: {
    status: 'available',
    data: { billingEnabled: true, billingAccountName: 'billingAccounts/0123-4567', consoleUrl: 'https://console.cloud.google.com/billing' },
    stale: false,
    observedAt: '2026-12-02T12:00:00.000Z',
  },
  budgets: {
    status: 'available',
    data: [{
      name: 'billingAccounts/0123-4567/budgets/b1',
      displayName: 'Monthly Guardrail',
      scope: 'project',
      amount: { type: 'specified', money: { currency: 'USD', amount: '500.00' } },
      period: { type: 'calendar', calendarPeriod: 'MONTH' },
      thresholds: [{ thresholdPercent: 0.9, spendBasis: 'CURRENT_SPEND' }],
      filterSummary: { projects: [], services: [], subaccounts: [], creditTypes: [], creditTypesTreatment: null, labels: {}, resourceAncestors: [] },
      consoleUrl: 'https://console.cloud.google.com/billing/0123-4567/budgets',
    }],
    stale: false,
    observedAt: '2026-12-02T12:00:00.000Z',
  },
  costs: { status: 'unlinked', data: null, stale: false, observedAt: null },
  attemptedAt: '2026-12-02T12:00:00.000Z',
  nextRefreshAt: null,
};

describe('BillingTab', () => {
  it('leads with estimated monthly cost scan before billing export setup guide without triggering BigQuery POST on load', async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method });
      return Response.json(unconfiguredBilling);
    }));

    const runAudit = vi.fn(() => Promise.resolve());
    useIamMock.mockReturnValue({ iam: null, reload: vi.fn(() => Promise.resolve()) });
    useWorkspaceMock.mockReturnValue({
      target: { id: 'target-1', projectId: 'example-project' },
      audits: [{
        id: 'scan-1',
        organizationId: 'org-1',
        cloudTargetId: 'target-1',
        status: 'succeeded',
        billableCount: 4,
        orphanCount: 1,
        createdAt: '2026-12-02T11:55:00.000Z',
        completedAt: '2026-12-02T11:56:00.000Z',
        items: [{
          resourceType: 'service',
          nativeName: 'api-svc',
          region: 'europe-west1',
          ownership: 'managed',
          billable: true,
          estimatedMonthlyUsd: 18,
          driftOrOrphan: false,
        }],
      }],
      auditing: false,
      runAudit,
      setTab: vi.fn(),
    });

    render(<BillingTab />);

    expect(await screen.findByText('BigQuery Billing Export is not configured')).toBeTruthy();
    const estimateHeading = screen.getByText('Estimated monthly cost');
    const exportHeading = screen.getByText('Billing export');
    expect(estimateHeading.compareDocumentPosition(exportHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByText('~$18').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('api-svc')).toBeTruthy();
    expect(screen.getByText('Monthly Guardrail')).toBeTruthy();
    expect(screen.getByText(/Billing exports update throughout the day/)).toBeTruthy();
    const trialNote = screen.getByTestId('free-trial-note');
    expect(trialNote.textContent).toContain("If you are on Google's free trial");
    expect(trialNote.textContent).toContain('90 days');
    expect(trialNote.textContent).toContain('$300');
    expect(trialNote.textContent).toContain('30 days');
    expect(screen.getByRole('link', { name: /Google's free trial details/ }).getAttribute('href'))
      .toBe('https://docs.cloud.google.com/free/docs/free-cloud-features');
    const refresh = screen.getByRole<HTMLButtonElement>('button', { name: 'Refresh actual costs' });
    // Refreshing only reads billing data as the signed-in account: never gated on a Soldeck role.
    expect(refresh.getAttribute('aria-disabled')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Run cost scan' }));
    expect(runAudit).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBeUndefined();
    // No Soldeck change finished after the scan: no stale notice.
    expect(screen.queryByText(/changed since this scan/)).toBeNull();
  });

  it('the GCP Billing and Budgets Console links open as the signed-in account and say which account Google should show', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(unconfiguredBilling)));
    useIamMock.mockReturnValue({ iam: null, reload: vi.fn(() => Promise.resolve()) });
    useWorkspaceMock.mockReturnValue({
      target: { id: 'target-1', projectId: 'example-project' }, audits: [], auditing: false, runAudit: vi.fn(), setTab: vi.fn(),
    });
    render(<ViewerContext.Provider value="new.user@example.com"><BillingTab /></ViewerContext.Provider>);
    const billing = await screen.findByRole('link', { name: /GCP Billing/ });
    expect(billing.getAttribute('href')).toBe('https://console.cloud.google.com/billing?authuser=new.user%40example.com');
    expect(screen.getByRole('link', { name: /Budgets Console/ }).getAttribute('href'))
      .toBe('https://console.cloud.google.com/billing/0123-4567/budgets?authuser=new.user%40example.com');
    const notes = screen.getAllByTestId('google-account-note').map(note => note.textContent);
    expect(notes).toHaveLength(2);
    for (const note of notes) expect(note).toMatch(/^Make sure Google shows you signed in as \S+ on that page\.$/);
  });

  it('always links Google\'s billing report and budgets for the billing account, and says when no budget alert is set', async () => {
    const noBudgets: CloudTargetBilling = { ...unconfiguredBilling, budgets: { ...unconfiguredBilling.budgets, data: [] } };
    let answer: CloudTargetBilling = noBudgets;
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(answer)));
    useIamMock.mockReturnValue({ iam: null, reload: vi.fn(() => Promise.resolve()) });
    useWorkspaceMock.mockReturnValue({
      target: { id: 'target-1', projectId: 'example-project' }, audits: [], auditing: false, runAudit: vi.fn(), setTab: vi.fn(),
    });
    const view = render(<BillingTab />);
    const links = within(screen.getByRole('navigation', { name: 'Google billing pages' }));
    // Before the billing account is known: Google's billing home.
    expect(links.getByRole('link', { name: 'Google billing report' }).getAttribute('href')).toBe('https://console.cloud.google.com/billing');
    expect(await screen.findByText(/No budget alert is set\. Google can email you when spending passes an amount\./)).toBeTruthy();
    const report = links.getByRole('link', { name: 'Google billing report' });
    expect(report.getAttribute('href')).toBe('https://console.cloud.google.com/billing/0123-4567/reports');
    expect(report.getAttribute('target')).toBe('_blank');
    expect(links.getByRole('link', { name: 'Google budgets' }).getAttribute('href')).toBe('https://console.cloud.google.com/billing/0123-4567/budgets');

    // A budget applies: no nudge.
    view.unmount();
    answer = unconfiguredBilling;
    render(<BillingTab />);
    expect(await screen.findByText('Monthly Guardrail')).toBeTruthy();
    expect(screen.queryByText(/No budget alert is set/)).toBeNull();
  });

  it('says what a row with no fixed charge is charged by, and that the total covers fixed charges only', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(unconfiguredBilling)));
    useIamMock.mockReturnValue({ iam: null, reload: vi.fn(() => Promise.resolve()) });
    const item = (resourceType: string, nativeName: string, extra: Record<string, unknown> = {}) => ({
      resourceType, nativeName, region: 'europe-west1', ownership: 'managed', billable: true, driftOrOrphan: false, ...extra,
    });
    useWorkspaceMock.mockReturnValue({
      target: { id: 'target-1', projectId: 'example-project' },
      audits: [{
        id: 'scan-1', organizationId: 'org-1', cloudTargetId: 'target-1', status: 'succeeded', billableCount: 4, orphanCount: 0,
        createdAt: '2026-12-02T11:55:00.000Z', completedAt: '2026-12-02T11:56:00.000Z',
        items: [
          item('service', 'web'), item('job', 'etl'), item('bucket', 'files'),
          item('database', 'big-db', { notes: 'No amount: Soldeck has no list price for the Cloud SQL machine type db-c4-8.' }),
        ],
      }],
      auditing: false, runAudit: vi.fn(), setTab: vi.fn(),
    });
    render(<BillingTab />);
    expect(await screen.findByText('Fixed charges. Use is extra.')).toBeTruthy();
    expect(screen.getAllByText('Pay per use')).toHaveLength(3);
    expect(screen.getByText('$0 while idle')).toBeTruthy();
    expect(screen.getByText('$0 while not running')).toBeTruthy();
    expect(screen.getByText('By storage and traffic')).toBeTruthy();
    expect(screen.getByText('No estimate')).toBeTruthy();
    expect(screen.queryByText('Billable only')).toBeNull();
  });

  it('says how many resources changed since the last cost scan and offers Rescan', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(unconfiguredBilling)));
    const runAudit = vi.fn(() => Promise.resolve());
    const done = (resourceId: string, completedAt: string) => ({
      id: `c-${resourceId}`, resourceId, status: 'succeeded', action: 'plan_apply', createdAt: completedAt, completedAt,
    });
    useIamMock.mockReturnValue({ iam: null, reload: vi.fn(() => Promise.resolve()) });
    useWorkspaceMock.mockReturnValue({
      target: { id: 'target-1', projectId: 'example-project' },
      audits: [{
        id: 'scan-1', organizationId: 'org-1', cloudTargetId: 'target-1', status: 'succeeded', billableCount: 0, orphanCount: 0,
        createdAt: '2026-12-02T11:55:00.000Z', completedAt: '2026-12-02T11:56:00.000Z', items: [],
      }],
      changes: [done('db-new', '2026-12-03T09:00:00.000Z'), done('web-new', '2026-12-03T10:00:00.000Z'), done('old', '2026-12-01T10:00:00.000Z')],
      auditing: false,
      runAudit,
      setTab: vi.fn(),
    });

    render(<BillingTab />);
    expect(await screen.findByText('2 resources changed since this scan.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Rescan' }));
    expect(runAudit).toHaveBeenCalledTimes(1);
  });

  it('renders stale cached costs alongside error and surfaces 429 cooldown Retry-After', async () => {
    const withCosts: CloudTargetBilling = {
      ...unconfiguredBilling,
      config: {
        billingProjectId: 'billing-proj',
        datasetId: 'billing_ds',
        tableName: 'gcp_billing_export_v1_ABC',
        revision: 'rev-1',
        updatedAt: '2026-12-02T10:00:00.000Z',
        updatedBy: 'admin',
      },
      costs: {
        status: 'unavailable',
        stale: true,
        observedAt: '2026-12-02T11:00:00.000Z',
        error: { error: 'BigQuery query timed out.', code: 'provider_timeout' },
        data: {
          invoiceMonth: '202612',
          previousInvoiceMonth: '202611',
          currencies: [{
            currency: 'USD',
            current: { gross: '120.00', credits: '-20.00', net: '100.00', rowCount: '10', latestExportTime: '2026-12-02T10:30:00.000Z' },
            previous: { gross: '80.00', credits: '0.00', net: '80.00', rowCount: '8', latestExportTime: null },
            services: [{ id: 's1', name: 'Cloud Run', gross: '100.00', credits: '-20.00', net: '80.00', rowCount: '5', latestExportTime: null }],
            skus: [],
            daily: [{ date: '2026-12-01', gross: '10.00', credits: '0.00', net: '10.00', rowCount: '2', latestExportTime: null }],
          }],
        },
      },
    };

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && url.endsWith('/billing/refresh')) {
        return Response.json(
          { error: 'Too many requests', code: 'refresh_rate_limited', retryAfterSeconds: 180 },
          { status: 429, headers: { 'Retry-After': '180' } },
        );
      }
      return Response.json(withCosts);
    }));

    useIamMock.mockReturnValue({ iam: null, reload: vi.fn(() => Promise.resolve()) });
    useWorkspaceMock.mockReturnValue({
      target: { id: 'target-1', projectId: 'example-project' },
      audits: [],
      setTab: vi.fn(),
    });

    render(<BillingTab />);
    expect((await screen.findAllByText('$100.00 USD')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('May be out of date').length).toBeGreaterThan(0);
    expect(screen.getByText('BigQuery query timed out.')).toBeTruthy();
    expect(screen.getByText('Cloud Run')).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Refresh actual costs' }));
    });
    expect(await screen.findByText(/Try again in 180s/)).toBeTruthy();
  });

  it('offers one-click API enable on api_disabled errors and refreshes billing after activation', async () => {
    const reloadIam = vi.fn(() => Promise.resolve());
    useIamMock.mockReturnValue({
      iam: { protectedEnvironments: [] },
      reload: reloadIam,
    });
    useWorkspaceMock.mockReturnValue({
      target: { id: 'target-1', projectId: 'example-project' },
      audits: [],
      setTab: vi.fn(),
    });

    const withDisabledApi: CloudTargetBilling = {
      ...unconfiguredBilling,
      budgets: {
        status: 'unavailable',
        data: null,
        stale: false,
        observedAt: null,
        error: {
          error: 'Cloud Billing Budgets API is disabled.',
          code: 'api_disabled',
          guidance: {
            message: 'Enable Cloud Billing Budgets API in Google Cloud.',
            api: 'billingbudgets.googleapis.com',
            enableApi: {
              serviceName: 'billingbudgets.googleapis.com',
              projectId: 'example-project',
              cloudTargetId: 'target-1',
            },
          },
        },
      },
    };

    const calls: Array<{ url: string; method?: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: init?.method });
      if (url.endsWith('/apis/enable') && init?.method === 'POST') {
        return Response.json({
          status: 'succeeded',
          serviceName: 'billingbudgets.googleapis.com',
          correlationId: 'corr-enable-1',
        });
      }
      if (url.endsWith('/billing/refresh') && init?.method === 'POST') {
        return Response.json(unconfiguredBilling);
      }
      return Response.json(withDisabledApi);
    }));

    render(<BillingTab />);

    expect(await screen.findByText('gcloud services enable billingbudgets.googleapis.com --project=example-project')).toBeTruthy();
    const enableBtn = screen.getByRole('button', { name: /Enable billingbudgets\.googleapis\.com automatically/i });
    fireEvent.click(enableBtn);

    const confirmBtn = await screen.findByRole('button', { name: 'Enable API' });
    await act(async () => {
      fireEvent.click(confirmBtn);
      await Promise.resolve();
    });

    expect(calls.some(c => c.url === '/api/cloud-targets/target-1/apis/enable' && c.method === 'POST')).toBe(true);
    expect(calls.some(c => c.url === '/api/cloud-targets/target-1/billing/refresh' && c.method === 'POST')).toBe(true);
    expect(reloadIam).toHaveBeenCalledTimes(1);
  });

  it('hides the cost scan failure banner when a newer scan succeeded or is in flight', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(unconfiguredBilling)));
    useIamMock.mockReturnValue({ iam: null, reload: vi.fn(() => Promise.resolve()) });

    const olderFailed = {
      id: 'scan-old-failed',
      organizationId: 'org-1',
      cloudTargetId: 'target-1',
      status: 'failed',
      billableCount: 0,
      orphanCount: 0,
      errorMessage: 'GCP inventory is incomplete.',
      createdAt: '2026-12-03T22:29:11.000Z',
      completedAt: '2026-12-03T22:29:25.000Z',
      items: [],
    };
    const newerSucceeded = {
      id: 'scan-new-ok',
      organizationId: 'org-1',
      cloudTargetId: 'target-1',
      status: 'succeeded',
      billableCount: 1,
      orphanCount: 0,
      errorMessage: null,
      createdAt: '2026-12-03T22:32:36.000Z',
      completedAt: '2026-12-03T22:32:50.000Z',
      items: [{
        resourceType: 'service',
        nativeName: 'api-svc',
        region: 'europe-west1',
        ownership: 'managed',
        billable: true,
        estimatedMonthlyUsd: 12,
        driftOrOrphan: false,
      }],
    };
    const newerRunning = {
      id: 'scan-new-running',
      organizationId: 'org-1',
      cloudTargetId: 'target-1',
      status: 'running',
      billableCount: 0,
      orphanCount: 0,
      errorMessage: null,
      createdAt: '2026-12-03T22:35:00.000Z',
      completedAt: null,
      items: [],
    };

    // Case 1: older failed + newer succeeded -> no failure banner, estimate shown, old failure in Earlier reports.
    useWorkspaceMock.mockReturnValue({
      target: { id: 'target-1', projectId: 'example-project' },
      audits: [olderFailed, newerSucceeded],
      auditing: false,
      runAudit: vi.fn(() => Promise.resolve()),
      setTab: vi.fn(),
    });
    const view = render(<BillingTab />);
    expect((await screen.findAllByText('~$12')).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText('The latest cost scan failed')).toBeNull();
    expect(screen.getByText('Earlier reports')).toBeTruthy();

    // Case 2: older failed + newer running -> shows running banner, not the old failure banner.
    useWorkspaceMock.mockReturnValue({
      target: { id: 'target-1', projectId: 'example-project' },
      audits: [olderFailed, newerRunning],
      auditing: false,
      runAudit: vi.fn(() => Promise.resolve()),
      setTab: vi.fn(),
    });
    view.rerender(<BillingTab />);
    expect(screen.getByText('Scanning')).toBeTruthy();
    expect(screen.queryByText('The latest cost scan failed')).toBeNull();

    // Case 3: older failed + new scan requested (auditing=true before audits updates) -> hides old failure banner.
    useWorkspaceMock.mockReturnValue({
      target: { id: 'target-1', projectId: 'example-project' },
      audits: [olderFailed],
      auditing: true,
      runAudit: vi.fn(() => Promise.resolve()),
      setTab: vi.fn(),
    });
    view.rerender(<BillingTab />);
    expect(screen.queryByText('The latest cost scan failed')).toBeNull();
  });
});

describe('BillingConfigForm', () => {
  it('saves config via PUT without querying BigQuery and supports Clear via DELETE', async () => {
    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return Response.json({
        cloudTargetId: 'target-1',
        config: init?.method === 'DELETE'
          ? null
          : { billingProjectId: 'billing-proj', datasetId: 'billing_ds', tableName: 'gcp_billing_export_v1_01', revision: 'rev-2', updatedAt: '', updatedBy: 'admin' },
      });
    }));

    const onUpdated = vi.fn();
    const onSuggestRefresh = vi.fn();
    const { rerender } = render(
      <BillingConfigForm
        targetId="target-1"
        config={null}
        disconnected={false}
        onUpdated={onUpdated}
        onSuggestRefresh={onSuggestRefresh}
      />,
    );

    fireEvent.change(screen.getByLabelText('Billing export project ID'), { target: { value: 'billing-proj' } });
    fireEvent.change(screen.getByLabelText('BigQuery dataset ID'), { target: { value: 'billing_ds' } });
    fireEvent.change(screen.getByLabelText('Export table name'), { target: { value: 'gcp_billing_export_v1_01' } });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save export config' }));
    });

    expect(calls[0]).toEqual({
      url: '/api/cloud-targets/target-1/billing-config',
      method: 'PUT',
      body: { billingProjectId: 'billing-proj', datasetId: 'billing_ds', tableName: 'gcp_billing_export_v1_01' },
    });
    expect(await screen.findByText(/No BigQuery query was executed yet/)).toBeTruthy();

    rerender(
      <BillingConfigForm
        targetId="target-1"
        config={{ billingProjectId: 'billing-proj', datasetId: 'billing_ds', tableName: 'gcp_billing_export_v1_01', revision: 'rev-2', updatedAt: '', updatedBy: 'admin' }}
        disconnected={false}
        onUpdated={onUpdated}
        onSuggestRefresh={onSuggestRefresh}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Clear config' }));
    });
    expect(calls[1]).toEqual({ url: '/api/cloud-targets/target-1/billing-config', method: 'DELETE', body: undefined });
  });
});
