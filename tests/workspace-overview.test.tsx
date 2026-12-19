// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://soldeck.example"}

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deployment, ProjectArchitecture } from '../packages/core/src';
import { GCP_CAPABILITIES } from '../packages/core/src/gcp-permissions';
import { ProjectAccessProvider, resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { accessAnswer } from './project-access-fixtures';
import { summarizeArchitecture } from '../apps/web/src/lib/architecture-summary';
import { projectBillingOff } from '../apps/web/src/lib/billing-state';
import type { LiveItem, WorkspaceResource } from '../apps/web/src/components/workspace/model';
import {
  buildAttentionItems, latestFailedDeployments, recentFailedActions, summarizeCostScans,
} from '../apps/web/src/components/workspace/overview-model';
import { recentLiveFailures } from '../apps/web/src/components/workspace/live-activity';
import { liveItemFromAudit } from '../apps/web/src/components/workspace/model';
import { OpenDriftProvider } from '../apps/web/src/components/workspace/open-drift-context';
import { OverviewTab } from '../apps/web/src/components/workspace/overview-tab';

const TARGET_ID = '11111111-1111-4111-8111-111111111111';
const NOW = Date.now();
const iso = (offsetMs = 0) => new Date(NOW + offsetMs).toISOString();

const actions = {
  setTab: vi.fn(), openActivity: vi.fn(), openMap: vi.fn(), openSettings: vi.fn(), openResources: vi.fn(), openForm: vi.fn(),
};

let workspace: Record<string, unknown> = {};
/** What `GET /api/cloud-targets/{id}/access` answers: every permission unless a test says otherwise. */
let accessGranted: readonly string[] | undefined;

vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({
  useWorkspace: () => workspace,
}));

function deployment(overrides: Partial<Deployment>): Deployment {
  return {
    id: 'dep-1', organizationId: 'org', environmentId: 'env-1', managedResourceId: 'svc-web', sourceType: 'github',
    commitSha: 'abc', actor: 'ana', status: 'succeeded', revisionName: null, active: false,
    buildLogs: '', migrationLogs: '', rolloutLogs: '', errorMessage: null, createdAt: iso(-60_000), completedAt: null,
    ...overrides,
  } as Deployment;
}

function liveItem(overrides: Partial<LiveItem>): LiveItem {
  return {
    id: 'operation:op-1', source: 'operation', recordId: 'op-1', title: 'Restart service', subject: 'web', status: 'failed',
    statusLabel: 'Failed', phase: 'failed', tone: 'danger', steps: [], startedAt: iso(-120_000), completedAt: iso(-60_000),
    errorMessage: 'Permission denied', diff: null, detail: null, detailLabel: null, confirmation: null,
    ...overrides,
  };
}

function resource(overrides: Partial<WorkspaceResource>): WorkspaceResource {
  return {
    key: 'external:api', id: 'api', origin: 'external', kind: 'service', name: 'api', region: 'us-central1',
    status: 'healthy', tone: 'success', statusLabel: 'Live', consoleUrl: null, updatedAt: iso(), provisioned: true,
    busy: false, lastError: null,
    ...overrides,
  };
}

const architecture: ProjectArchitecture = {
  projectId: 'example-project',
  discoveredAt: iso(),
  nodes: [],
  edges: [],
  coverage: [
    { source: 'run.services', status: 'complete', count: 3 },
    { source: 'sql.instances', status: 'denied', count: 0 },
  ],
};

function baseWorkspace(overrides: Record<string, unknown> = {}) {
  return {
    target: { id: TARGET_ID, projectId: 'example-project', displayName: 'Sandbox', defaultRegion: 'us-central1' },
    environment: { id: 'env-1', name: 'production' },
    protectedEnvironment: false,
    ready: true, inventoryReady: true, inventoryError: '', syncing: false, lastSyncedAt: iso(-3600_000),
    resources: [], external: [], deployments: [], liveItems: [], activeItems: [], auditEntries: [], audits: [],
    architecture: null, locked: false, lockReason: null,
    resourceName: (id: string) => (id === 'svc-web' ? { name: 'web', kind: 'service' } : undefined),
    ...actions,
    ...overrides,
  };
}

interface FetchSetup { drift?: unknown[]; billing?: unknown; billingStatus?: number }

function stubFetch({ drift = [], billing, billingStatus = 200 }: FetchSetup = {}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/drift-review-items')) return Response.json({ items: drift, nextCursor: null, latestComparison: null });
    if (url.includes('/billing')) {
      return Response.json(billing ?? {
        cloudTargetId: TARGET_ID, config: null, attemptedAt: null, nextRefreshAt: null,
        connection: { status: 'available', data: null, stale: false, observedAt: null },
        budgets: { status: 'available', data: [], stale: false, observedAt: null },
        costs: { status: 'unavailable', data: null, stale: false, observedAt: null, error: { error: 'Export is not set up.', code: 'export_not_configured' } },
      }, { status: billingStatus });
    }
    if (url.startsWith('/api/activity')) return Response.json({ events: [], nextCursor: null });
    if (url.includes('/access')) return Response.json(accessAnswer({ cloudTargetId: TARGET_ID, name: 'Sandbox', granted: accessGranted }));
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderOverview(disconnected = false) {
  return render(
    <ProjectAccessProvider cloudTargetId={TARGET_ID} project="Sandbox">
      <OpenDriftProvider targetId={TARGET_ID}>
        <OverviewTab disconnected={disconnected} />
      </OpenDriftProvider>
    </ProjectAccessProvider>,
  );
}

beforeEach(() => {
  Object.values(actions).forEach(fn => fn.mockReset());
  accessGranted = undefined;
  workspace = baseWorkspace();
});

afterEach(() => {
  cleanup();
  resetProjectAccessCache();
  vi.unstubAllGlobals();
});

describe('Overview tab', () => {
  it('shows the KPI strip, hides the access card when full control, and shows an empty attention list', async () => {
    stubFetch();
    renderOverview();
    expect(screen.getByLabelText('Project summary')).toBeTruthy();
    expect(await screen.findByText('Nothing needs attention')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Your access' })).toBeNull();
    expect(screen.queryByText('Your Google account has full control here')).toBeNull();
    expect(await screen.findByText('No activity yet')).toBeTruthy();
    expect(screen.getByText('No cost scan yet. Run one from Cost & Billing.')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'View all activity' }));
    expect(actions.setTab).toHaveBeenCalledWith('activity');
    expect(screen.getByRole('link', { name: 'Open Cost & Billing' }).getAttribute('href'))
      .toBe(`/projects/${TARGET_ID}?tab=billing&env=env-1`);
  });

  it('separates a Recent activity title from its subject with a real space', async () => {
    const base = stubFetch();
    const event = {
      id: 'audit:1', kind: 'entry', category: 'infrastructure', action: 'managed_resource_remove', title: 'Remove resource',
      subject: 'r13-job', statusLabel: 'Removed', tone: 'success', occurredAt: iso(-60_000),
      environment: { id: 'env-1', name: 'production' }, project: null,
    };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (String(input).startsWith('/api/activity')
      ? Response.json({ events: [event], nextCursor: null })
      : base(input))));
    renderOverview();
    const row = await screen.findByRole('button', { name: /Remove resource r13-job/ });
    expect(row.textContent).toMatch(/Remove resource r13-job/);
  });

  it('lists every kind of attention item, tags project-wide items, hides duplicate setup banner, and links each to the right place', async () => {
    // The account can only view: one "Access & setup" item, from Google's answer (never a Soldeck rule).
    accessGranted = Object.values(GCP_CAPABILITIES).flatMap(capability => capability.view);
    workspace = baseWorkspace({
      architectureSummary: summarizeArchitecture(architecture),
      deployments: [
        deployment({ id: 'old', status: 'succeeded', createdAt: iso(-600_000) }),
        deployment({ id: 'new', status: 'failed', errorMessage: 'Build failed', createdAt: iso(-60_000) }),
      ],
      operations: [
        {
          id: 'op-1', organizationId: 'org', operationType: 'db_start', ownership: 'managed', resourceId: 'db-1',
          resourceName: 'web-db', cloudTargetId: TARGET_ID, applicationId: null, environmentId: 'env-1',
          targetEnvironmentName: 'production', status: 'failed', previewSummary: null, parameters: {}, logs: [],
          exitCode: 1, result: null, errorMessage: 'Permission denied', confirmedAt: null,
          createdAt: iso(-120_000), completedAt: iso(-60_000),
        },
        {
          id: 'op-other-env', organizationId: 'org', operationType: 'db_start', ownership: 'managed', resourceId: 'db-2',
          resourceName: 'other-db', cloudTargetId: TARGET_ID, applicationId: null, environmentId: 'env-other',
          targetEnvironmentName: 'default', status: 'failed', previewSummary: null, parameters: {}, logs: [],
          exitCode: 1, result: null, errorMessage: 'Other env error', confirmedAt: null,
          createdAt: iso(-120_000), completedAt: iso(-60_000),
        },
      ],
      liveItems: [
        liveItem({}),
        liveItem({ id: 'operation:op-other-env', recordId: 'op-other-env', title: 'Start Database other-db', subject: 'other-db' }),
        liveItem({
          id: 'change:chg-1', source: 'change', recordId: 'chg-1', title: 'Create Bucket uploads', phase: 'needs_confirmation',
          status: 'awaiting_confirmation', tone: 'warning', errorMessage: null, completedAt: null,
          confirmation: { phrase: 'uploads', prompt: 'Type uploads to apply', actionLabel: 'Apply', destructive: false },
        }),
      ],
      resources: [resource({ name: 'api', tone: 'danger', status: 'failed' })],
    });
    stubFetch({
      drift: [{ id: 'd-1' }, { id: 'd-2' }],
      billing: {
        cloudTargetId: TARGET_ID, config: null, attemptedAt: null, nextRefreshAt: null,
        connection: { status: 'unavailable', data: null, stale: false, observedAt: null, error: { error: 'Billing access denied.', code: 'permission_denied' } },
        budgets: { status: 'unavailable', data: null, stale: false, observedAt: null },
        costs: { status: 'unavailable', data: null, stale: false, observedAt: null },
      },
    });
    renderOverview();

    // Duplicate access card is omitted when Needs attention already lists the read-only permissions gap.
    expect(screen.queryByRole('region', { name: 'Setup status' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Your access' })).toBeNull();
    // Duplicate Quick actions group is removed from Overview.
    expect(screen.queryByRole('group', { name: 'Quick actions' })).toBeNull();

    const list = await screen.findByRole('region', { name: 'Needs attention' });
    await within(list).findByText('2 changes detected outside Soldeck');
    await within(list).findByText("Soldeck can't read billing data");

    // Failed operation belonging to another environment is filtered out.
    expect(within(list).queryByText('Failed: Start Database other-db')).toBeNull();

    const click = (title: string) => {
      const row = within(list).getByText(title).closest('li')!;
      fireEvent.click(within(row as HTMLElement).getByRole('button'));
    };

    click('Latest deployment of web failed');
    expect(actions.setTab).toHaveBeenLastCalledWith('deployments');

    // A finished Operation opens in the inspector in place, through the URL.
    actions.openActivity.mockClear();
    click('Failed: Restart service');
    expect(new URLSearchParams(window.location.search).get('inspect')).toBe('operation:op-1');
    expect(actions.openActivity).not.toHaveBeenCalled();

    click('Waiting for your confirmation: Create Bucket uploads');
    expect(actions.openActivity).toHaveBeenLastCalledWith({ itemId: 'change:chg-1' });

    const driftRow = within(list).getByText('2 changes detected outside Soldeck').closest('li')!;
    expect(within(driftRow as HTMLElement).getByText('Project')).toBeTruthy();
    expect(within(driftRow as HTMLElement).getByRole('link', { name: /Review changes/ }).getAttribute('href'))
      .toBe(`/projects/${TARGET_ID}?tab=map&view=changes&env=env-1`);

    const coverageRow = within(list).getByText("The last sync couldn't fully read 1 resource type").closest('li')!;
    expect(within(coverageRow as HTMLElement).getByText('Project')).toBeTruthy();
    expect(within(coverageRow as HTMLElement).getByRole('link', { name: /View on the map/ }).getAttribute('href'))
      .toBe(`/projects/${TARGET_ID}?tab=map&env=env-1`);
    expect(within(list).getByText('Cloud SQL instances')).toBeTruthy();

    const permRow = (await within(list).findByText('Your Google account can only view this project')).closest('li')!;
    expect(within(permRow as HTMLElement).getByText('Project')).toBeTruthy();
    expect(within(permRow as HTMLElement).getByRole('link', { name: /Access & setup/ }).getAttribute('href'))
      .toBe(`/projects/${TARGET_ID}?tab=access&env=env-1`);

    const billingRow = within(list).getByText("Soldeck can't read billing data").closest('li')!;
    expect(within(billingRow as HTMLElement).getByText('Project')).toBeTruthy();
    expect(within(billingRow as HTMLElement).getByRole('link', { name: /Open Cost & Billing/ }).getAttribute('href'))
      .toBe(`/projects/${TARGET_ID}?tab=billing&env=env-1`);

    const failingRow = within(list).getByText('Service api is failing').closest('li')!;
    expect(within(failingRow as HTMLElement).getByText('Project')).toBeTruthy();
    expect(within(failingRow as HTMLElement).getByRole('link', { name: /Open Service/ }).getAttribute('href'))
      .toBe('/services/external/api?env=env-1');
  });

  it('lists a project without a billing account in Needs attention, linked to Cost & Billing', async () => {
    stubFetch({ billing: {
      cloudTargetId: TARGET_ID, config: null, attemptedAt: null, nextRefreshAt: null,
      connection: { status: 'unlinked', data: { billingEnabled: false, billingAccountName: null, consoleUrl: 'https://console.cloud.google.com/billing' }, stale: false, observedAt: null },
      budgets: { status: 'unlinked', data: null, stale: false, observedAt: null },
      costs: { status: 'unavailable', data: null, stale: false, observedAt: null },
    } });
    renderOverview();
    const list = await screen.findByRole('region', { name: 'Needs attention' });
    const row = (await within(list).findByText('This project has no billing account')).closest('li')!;
    expect(within(row as HTMLElement).getByRole('link', { name: /Open Cost & Billing/ }).getAttribute('href'))
      .toBe(`/projects/${TARGET_ID}?tab=billing&env=env-1`);
    expect(within(list).queryByText("Soldeck can't read billing data")).toBeNull();
  });

  it('respects a disconnected project: no setup status, no quick actions, no billing check', async () => {
    const fetchMock = stubFetch();
    renderOverview(true);
    expect(await screen.findByText('Nothing needs attention')).toBeTruthy();
    expect(screen.queryByText('All set')).toBeNull();
    expect(screen.queryByRole('group', { name: 'Quick actions' })).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/billing'))).toBe(false);
  });

  it('tags project-wide operations without environmentId as Project-wide or with their environment name', () => {
    const items = buildAttentionItems({
      now: NOW,
      environmentId: 'env-release',
      deployments: [],
      resources: [],
      openDriftCount: 0,
      operations: [
        {
          id: 'op-ext', organizationId: 'org', operationType: 'bucket_delete', ownership: 'external', resourceId: 'b-1',
          resourceName: 'raw-bucket', cloudTargetId: TARGET_ID, applicationId: null, environmentId: null,
          targetEnvironmentName: null, status: 'failed', previewSummary: null, parameters: {}, logs: [],
          exitCode: 1, result: null, errorMessage: 'Denied', confirmedAt: null,
          createdAt: iso(-120_000), completedAt: iso(-60_000),
        },
        {
          id: 'op-named', organizationId: 'org', operationType: 'db_start', ownership: 'external', resourceId: 'db-1',
          resourceName: 'legacy-db', cloudTargetId: TARGET_ID, applicationId: null, environmentId: null,
          targetEnvironmentName: 'default', status: 'failed', previewSummary: null, parameters: {}, logs: [],
          exitCode: 1, result: null, errorMessage: 'Denied', confirmedAt: null,
          createdAt: iso(-120_000), completedAt: iso(-60_000),
        },
      ],
      liveItems: [
        liveItem({ id: 'operation:op-ext', recordId: 'op-ext', title: 'Delete Bucket raw-bucket' }),
        liveItem({ id: 'operation:op-named', recordId: 'op-named', title: 'Start Database legacy-db' }),
      ],
    });
    expect(items.find(i => i.id === 'failed:operation:op-ext')?.scopeLabel).toBe('Project');
    expect(items.find(i => i.id === 'failed:operation:op-named')?.scopeLabel).toBe('default');
  });
});

describe('overview model', () => {
  it('only counts a deployment failure when it is the latest for that service', () => {
    expect(latestFailedDeployments([
      deployment({ id: 'a', status: 'failed', createdAt: iso(-600_000) }),
      deployment({ id: 'b', status: 'succeeded', createdAt: iso(-60_000) }),
    ])).toHaveLength(0);
  });

  it('drops failed actions that are old or were followed by a success', () => {
    const old = liveItem({ id: 'operation:old', recordId: 'old', completedAt: iso(-8 * 24 * 3600_000) });
    const fixed = liveItem({ id: 'operation:fixed', recordId: 'fixed', title: 'Run Job migrate', completedAt: iso(-120_000) });
    const success = liveItem({
      id: 'operation:ok', recordId: 'ok', title: 'Run Job migrate', phase: 'succeeded', status: 'succeeded', completedAt: iso(-30_000),
    });
    expect(recentFailedActions([old, fixed, success], NOW)).toHaveLength(0);
  });

  it('lists Secrets without a value as "needs a value", one by name or several together', () => {
    const secret = (id: string, spec: Record<string, unknown>) => ({
      id, name: id, kind: 'secret', origin: 'managed', status: 'healthy', provisioned: true, busy: false,
      managed: { spec },
    }) as never;
    const base = { now: NOW, environmentId: 'env-1', deployments: [], liveItems: [], openDriftCount: 0 };
    const one = buildAttentionItems({ ...base, resources: [secret('api-key', {}), secret('db-url', { version: '2' })] });
    expect(one.find(i => i.id === 'secrets-needs-value')).toMatchObject({
      tone: 'warning', title: 'Secret api-key needs a value', action: 'Open Secret',
      target: { href: '/secrets/managed/api-key' },
    });
    const two = buildAttentionItems({ ...base, resources: [secret('api-key', {}), secret('token', { hasValue: false })] });
    expect(two.find(i => i.id === 'secrets-needs-value')).toMatchObject({
      title: '2 secrets need a value', detail: 'api-key, token', target: { tab: 'resources', kind: 'secret' },
    });
    expect(buildAttentionItems({ ...base, resources: [secret('db-url', { version: '2' })] })
      .some(i => i.id === 'secrets-needs-value')).toBe(false);
  });

  it('lists waiting AI agent proposals, one by name or several together, linked to the cards', () => {
    const base = { now: NOW, environmentId: 'env-1', deployments: [], liveItems: [], resources: [], openDriftCount: 0 };
    expect(buildAttentionItems(base).some(i => i.id === 'agent-proposals')).toBe(false);
    const one = buildAttentionItems({ ...base, waitingProposals: [{ agentName: 'Claude Code', serviceName: 'web', isNewService: false }] });
    expect(one.find(i => i.id === 'agent-proposals')).toEqual({
      id: 'agent-proposals', tone: 'warning', title: 'AI agent Claude Code proposes a change to service web',
      detail: 'Waiting for you to use or dismiss it. It changes nothing by itself.', action: 'Review proposal', target: { href: '#agent-proposals' },
    });
    const two = buildAttentionItems({ ...base, waitingProposals: [
      { agentName: 'Claude Code', serviceName: 'web', isNewService: false },
      { agentName: 'Helper', serviceName: 'worker', isNewService: true },
    ] });
    expect(two.find(i => i.id === 'agent-proposals')).toMatchObject({
      title: '2 AI agent proposals are waiting for you', detail: 'web, worker', action: 'Review proposals',
    });
  });

  it('ignores billing errors that are not about access, and checks nothing when disconnected', () => {
    const items = buildAttentionItems({
      now: NOW, deployments: [], liveItems: [], resources: [], openDriftCount: 0,
      disconnected: true, accountAccess: { level: 'none' }, billingIssue: 'denied',
    });
    expect(items).toEqual([]);
  });

  it('raises a Cost & Billing item when the project has no billing account or billing is turned off', () => {
    const base = { now: NOW, deployments: [], liveItems: [], resources: [], openDriftCount: 0, projectRecordId: TARGET_ID, environmentId: 'env-1' };
    const unlinked = buildAttentionItems({ ...base, billingOff: 'unlinked' }).find(i => i.id === 'billing-off');
    expect(unlinked).toMatchObject({
      tone: 'danger', title: 'This project has no billing account', action: 'Open Cost & Billing', scopeLabel: 'Project',
      target: { href: `/projects/${TARGET_ID}?tab=billing&env=env-1` },
    });
    expect(unlinked?.detail).toMatch(/Most deploys and new resources fail until you link a billing account/);
    expect(buildAttentionItems({ ...base, billingOff: 'disabled' }).find(i => i.id === 'billing-off'))
      .toMatchObject({ title: 'Billing is turned off for this project' });
    expect(buildAttentionItems({ ...base, billingOff: null }).some(i => i.id === 'billing-off')).toBe(false);
    expect(buildAttentionItems({ ...base, billingOff: 'unlinked', disconnected: true })).toEqual([]);
  });

  it('reads billing as off only from the billing connection', () => {
    const section = (status: 'available' | 'unavailable' | 'unlinked', data: unknown) => ({ connection: { status, data, stale: false, observedAt: null } }) as never;
    expect(projectBillingOff(section('unlinked', null))).toBe('unlinked');
    expect(projectBillingOff(section('available', { billingEnabled: false, billingAccountName: 'billingAccounts/x', consoleUrl: '' }))).toBe('disabled');
    expect(projectBillingOff(section('available', { billingEnabled: true, billingAccountName: 'billingAccounts/x', consoleUrl: '' }))).toBeNull();
    // Unreadable billing is the other item ("Soldeck can't read billing data"), not "billing is off".
    expect(projectBillingOff(section('unavailable', null))).toBeNull();
    expect(projectBillingOff(null)).toBeNull();
  });

  it("raises one account-access item from Google's answer: view only, none, or a failed check", () => {
    const base = { now: NOW, deployments: [], liveItems: [], resources: [], openDriftCount: 0, projectRecordId: TARGET_ID, environmentId: 'env-1' };
    expect(buildAttentionItems({ ...base, accountAccess: { level: 'full' } })).toEqual([]);
    expect(buildAttentionItems({ ...base, accountAccess: { level: 'partial' } })).toEqual([]);
    expect(buildAttentionItems({ ...base, accountAccess: null })).toEqual([]);
    expect(buildAttentionItems({ ...base, accountAccess: { level: 'read_only' } }).find(i => i.id === 'account-access'))
      .toMatchObject({ title: 'Your Google account can only view this project', action: 'Access & setup' });
    expect(buildAttentionItems({ ...base, accountAccess: { level: 'none' } }).find(i => i.id === 'account-access'))
      .toMatchObject({ title: "Your Google account can't use this project" });
    expect(buildAttentionItems({ ...base, accountAccess: { level: 'full', error: 'Google did not answer.' } }).find(i => i.id === 'account-access'))
      .toMatchObject({ title: "Soldeck couldn't check what your Google account can do here", detail: 'Google did not answer.' });
  });

  it('summarizes the latest succeeded cost scan', () => {
    const summary = summarizeCostScans([
      { id: 'a', organizationId: 'o', cloudTargetId: TARGET_ID, status: 'failed', items: [], billableCount: 0, orphanCount: 0, errorMessage: 'x', createdAt: iso(), completedAt: iso() },
      {
        id: 'b', organizationId: 'o', cloudTargetId: TARGET_ID, status: 'succeeded', billableCount: 1, orphanCount: 0, errorMessage: null,
        createdAt: iso(-60_000), completedAt: iso(-30_000),
        items: [{ billable: true, estimatedMonthlyUsd: 12.5 }, { billable: false, estimatedMonthlyUsd: 99 }] as never,
      },
    ]);
    expect(summary.latest?.id).toBe('b');
    expect(summary.total).toBe(12.5);
    expect(summary.lastFailed).toBe(true);
  });

  it('clears lastFailed and live failure banners when a newer cost scan succeeded or is running', () => {
    const olderFailed = {
      id: 'audit-old-fail', organizationId: 'o', cloudTargetId: TARGET_ID, status: 'failed' as const,
      items: [], billableCount: 0, orphanCount: 0, errorMessage: 'GCP inventory is incomplete.',
      createdAt: iso(-180_000), completedAt: iso(-160_000),
    };
    const newerSucceeded = {
      id: 'audit-new-ok', organizationId: 'o', cloudTargetId: TARGET_ID, status: 'succeeded' as const,
      items: [{ billable: true, estimatedMonthlyUsd: 18 }] as never, billableCount: 1, orphanCount: 0, errorMessage: null,
      createdAt: iso(-60_000), completedAt: iso(-45_000),
    };
    const newerRunning = {
      id: 'audit-new-run', organizationId: 'o', cloudTargetId: TARGET_ID, status: 'running' as const,
      items: [], billableCount: 0, orphanCount: 0, errorMessage: null,
      createdAt: iso(-15_000), completedAt: null,
    };

    // Older failed + newer succeeded -> neither Overview summary nor LiveActivityBar reports a failure.
    const afterSuccess = summarizeCostScans([olderFailed, newerSucceeded]);
    expect(afterSuccess.lastFailed).toBe(false);
    expect(afterSuccess.latest?.id).toBe('audit-new-ok');
    expect(recentLiveFailures([liveItemFromAudit(olderFailed), liveItemFromAudit(newerSucceeded)], NOW)).toEqual([]);

    // Older failed + newer running -> shows scanning, suppresses old failure in both summary and LiveActivityBar.
    const whileRunning = summarizeCostScans([olderFailed, newerRunning]);
    expect(whileRunning.scanning).toBe(true);
    expect(whileRunning.lastFailed).toBe(false);
    expect(recentLiveFailures([liveItemFromAudit(olderFailed), liveItemFromAudit(newerRunning)], NOW)).toEqual([]);

    // Older failed + auditing request in flight -> suppresses old failure immediately.
    const whileRequesting = summarizeCostScans([olderFailed], true);
    expect(whileRequesting.scanning).toBe(true);
    expect(whileRequesting.lastFailed).toBe(false);
    expect(recentLiveFailures([liveItemFromAudit(olderFailed)], NOW, new Set(), { auditing: true })).toEqual([]);

    // Latest scan actually failed with no newer scan -> failure is reported.
    expect(summarizeCostScans([olderFailed]).lastFailed).toBe(true);
    expect(recentLiveFailures([liveItemFromAudit(olderFailed)], NOW).map(i => i.recordId)).toEqual(['audit-old-fail']);

    // Older failed action + newer in-flight run of the same action -> Overview attention suppresses the old failure.
    const failedOp = liveItem({ id: 'operation:old', recordId: 'old', title: 'Restart service', subject: 'web', completedAt: iso(-120_000) });
    const runningOp = liveItem({
      id: 'operation:new', recordId: 'new', title: 'Restart service', subject: 'web',
      phase: 'active', status: 'running', startedAt: iso(-30_000), completedAt: null,
    });
    expect(recentFailedActions([failedOp, runningOp], NOW)).toEqual([]);
  });

  it('does not raise an Overview coverage attention item for policy-restricted regions', () => {
    const items = buildAttentionItems({
      now: NOW,
      deployments: [],
      liveItems: [],
      resources: [],
      openDriftCount: 0,
      coverageGaps: summarizeArchitecture({
        projectId: 'example-project',
        discoveredAt: iso(),
        nodes: [],
        edges: [],
        coverage: [
          {
            source: 'run.services',
            status: 'complete',
            count: 2,
            issues: [{ scope: 'me-central2', status: 'policy_restricted', reason: 'location_policy_restricted', message: 'Not available under organisation policy.' }],
          },
          {
            source: 'run.jobs',
            status: 'policy_restricted',
            reason: 'location_policy_restricted',
            count: 0,
            message: 'Not available under organisation policy.',
          },
        ],
      })!.coverageGaps,
    });
    expect(items.find(item => item.id === 'coverage')).toBeUndefined();
  });
});
