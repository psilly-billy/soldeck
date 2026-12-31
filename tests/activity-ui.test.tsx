// @vitest-environment jsdom
/**
 * UI coverage for the unified Activity history: the org-wide page (ported from the
 * former Audit Log page test), the one inspector (`?inspect=`), the project Activity tab,
 * and the live bar hand-off to the tab.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuditLogEntry, AuditLogFilterOptions } from '../packages/core/src/audit-log';
import {
  activityEventFromEntries, activityMissingTargets, buildActivityEvents,
  type ActivityEvent, type ActivityMissingTargetLists, type ActivityPage,
} from '../apps/web/src/lib/activity';
import { deploymentView, operationView } from '../apps/web/src/lib/inspector-model';
import { liveItemFromOperation, type LiveItem } from '../apps/web/src/components/workspace/model';

const { useWorkspaceMock } = vi.hoisted(() => ({ useWorkspaceMock: vi.fn() }));
vi.mock('@/components/workspace/workspace-context', () => ({ useWorkspace: useWorkspaceMock }));
vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({ useWorkspace: useWorkspaceMock }));

import { OrgActivity, projectOptionLabel } from '../apps/web/src/components/activity/org-activity';
import { ActivityTimeline } from '../apps/web/src/components/activity/activity-timeline';
import { InspectorSheet } from '../apps/web/src/components/activity/inspector';
import { resetInspectorForTests } from '../apps/web/src/components/activity/use-inspector';
import { ActivityTab } from '../apps/web/src/components/workspace/activity-tab';
import { WorkspaceInspector } from '../apps/web/src/components/workspace/workspace-inspector';
import { LiveActivityBar } from '../apps/web/src/components/workspace/live-activity';

type Operation = import('../packages/core/src/operations').OperationRecord;

const OP1 = '00000000-0000-4000-8000-0000000000a1';
const DEP1 = '00000000-0000-4000-8000-0000000000d1';

beforeEach(() => {
  resetInspectorForTests();
  window.history.replaceState(null, '', '/activity');
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const entryWithLinks: AuditLogEntry = {
  id: '10',
  organizationId: 'org-1',
  applicationId: 'app-1',
  applicationName: 'Alpha',
  environmentId: 'env-1',
  environmentName: 'default',
  cloudTargetId: 'ct-1',
  cloudTargetName: 'Alpha Prod',
  cloudTargetProjectId: 'alpha-prod',
  actor: 'admin@example.com',
  action: 'cloud_audit_completed',
  outcome: 'awaiting_confirmation',
  details: { deploymentId: '00000000-0000-4000-8000-0000000000d1' },
  occurredAt: '2026-12-03T10:00:00.000Z',
};

const legacyOnlyEntry: AuditLogEntry = {
  id: '11',
  organizationId: 'org-1',
  applicationId: 'app-legacy',
  applicationName: 'Legacy',
  environmentId: 'env-legacy',
  environmentName: 'staging',
  cloudTargetId: null,
  cloudTargetName: null,
  cloudTargetProjectId: null,
  actor: 'admin@example.com',
  action: 'deployment_completed',
  outcome: 'succeeded',
  details: { deploymentId: '00000000-0000-4000-8000-0000000000d2' },
  occurredAt: '2026-12-03T09:00:00.000Z',
};

const operationEntry: AuditLogEntry = {
  ...entryWithLinks,
  id: '12',
  action: 'operation_requested',
  outcome: 'awaiting_confirmation',
  details: { operationId: '00000000-0000-4000-8000-0000000000a1', operationType: 'db_restore', resourceName: 'orders-db' },
  occurredAt: '2026-12-03T11:00:00.000Z',
};

const filterOptions: AuditLogFilterOptions = {
  actions: ['verified', 'cloud_audit_completed', 'registered'],
  outcomes: ['awaiting_confirmation', 'succeeded'],
  applications: [
    { id: 'app-1', name: 'Alpha' },
    { id: 'app-2', name: 'Beta' },
  ],
  environments: [
    { id: 'env-1', applicationId: 'app-1', name: 'default', cloudTargetId: 'ct-1', projectId: 'alpha-prod', projectName: 'Alpha Prod' },
    { id: 'env-1', applicationId: 'app-1', name: 'default', cloudTargetId: 'ct-1', projectId: 'alpha-prod', projectName: 'Alpha Prod' },
    { id: 'env-2', applicationId: 'app-2', name: 'default', cloudTargetId: 'ct-2', projectId: 'beta-dev', projectName: 'Beta Dev' },
  ],
  cloudTargets: [
    { id: 'ct-1', displayName: 'Alpha Prod', projectId: 'alpha-prod' },
    { id: 'ct-1', displayName: 'Alpha Prod', projectId: 'alpha-prod' },
    { id: 'ct-2', displayName: 'Beta Dev', projectId: 'beta-dev' },
  ],
};

const operation: Operation = {
  id: '00000000-0000-4000-8000-0000000000a1',
  organizationId: 'org-1',
  operationType: 'db_restore',
  ownership: 'managed',
  resourceId: 'db-1',
  resourceName: 'orders-db',
  cloudTargetId: 'ct-1',
  applicationId: 'app-1',
  environmentId: 'env-1',
  targetEnvironmentName: 'production',
  status: 'awaiting_confirmation',
  previewSummary: 'Restore backup b-1 over orders-db',
  parameters: { confirmationEnvironmentName: 'production' },
  logs: ['restore requested'],
  exitCode: null,
  result: { backupId: 'b-1' },
  errorMessage: null,
  confirmedAt: null,
  createdAt: '2026-12-03T11:00:00.000Z',
  completedAt: null,
  transferIamCleanup: { status: 'pending', pendingGrantCount: 2, warning: null, nextAttemptAt: null } as never,
};

function page(entries: AuditLogEntry[], nextCursor: string | null = null): ActivityPage {
  return { events: buildActivityEvents(entries), nextCursor };
}

function stubFetch(handler: (url: string, init?: RequestInit) => unknown) {
  const urls: string[] = [];
  const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    const body = handler(url, init);
    return body instanceof Response ? body : Response.json(body ?? {});
  });
  vi.stubGlobal('fetch', fetchMock);
  return { urls, fetchMock };
}

describe('OrgActivity filters, labels, and links', () => {
  it('filters by Project -> Environment without Application, sends raw values, and mirrors filters in the URL', async () => {
    const { urls } = stubFetch(url => {
      if (url.endsWith('/api/audit-log/10')) return entryWithLinks;
      if (url.endsWith('/api/audit-log/11')) return legacyOnlyEntry;
      return page([entryWithLinks, legacyOnlyEntry]);
    });

    render(<OrgActivity filterOptions={filterOptions} initialPage={page([entryWithLinks, legacyOnlyEntry])} />);
    expect(urls).toEqual([]);

    expect(screen.queryByLabelText('Application')).toBeNull();
    expect(screen.queryByText(/App: Alpha/)).toBeNull();

    const projectSelect = screen.getByLabelText('Project') as HTMLSelectElement;
    expect([...projectSelect.options].map(o => o.text)).toEqual(['All projects', 'alpha-prod (Alpha Prod)', 'beta-dev (Beta Dev)']);

    const envSelect = screen.getByLabelText('Environment') as HTMLSelectElement;
    expect([...envSelect.options].map(o => o.text)).toEqual(['All environments', 'alpha-prod / default', 'beta-dev / default']);

    fireEvent.change(envSelect, { target: { value: 'env-2' } });
    expect(envSelect.value).toBe('env-2');
    fireEvent.change(projectSelect, { target: { value: 'ct-1' } });
    expect(envSelect.value).toBe('');
    expect([...envSelect.options].map(o => o.text)).toEqual(['All environments', 'alpha-prod / default']);

    const actionSelect = screen.getByLabelText('Action') as HTMLSelectElement;
    expect([...actionSelect.options].map(o => [o.value, o.text])).toEqual([
      ['', 'All actions'],
      // One option per label; the server matches the request and the result.
      ['verification_requested', 'Check connection'],
      ['registered', 'Connect project'],
      ['cloud_audit_completed', 'Run cost scan'],
    ]);

    const outcomeSelect = screen.getByLabelText('Outcome') as HTMLSelectElement;
    expect([...outcomeSelect.options].map(o => [o.value, o.text])).toEqual([
      ['', 'All outcomes'],
      ['succeeded', 'Succeeded'],
      ['awaiting_confirmation', 'Waiting for confirmation'],
    ]);
    // Merged row: the deployment record shows its latest outcome label.
    expect(screen.getAllByText('Waiting for confirmation').length).toBeGreaterThanOrEqual(2);

    fireEvent.change(actionSelect, { target: { value: 'cloud_audit_completed' } });
    fireEvent.change(outcomeSelect, { target: { value: 'awaiting_confirmation' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    });
    await waitFor(() => expect(urls.some(url => url.startsWith('/api/activity?'))).toBe(true));
    const request = urls.find(url => url.startsWith('/api/activity?'))!;
    expect(request).toContain('cloudTargetId=ct-1');
    expect(request).toContain('action=cloud_audit_completed');
    expect(request).toContain('outcome=awaiting_confirmation');
    expect(request).not.toContain('applicationId=');
    expect(window.location.search).toBe('?projectId=ct-1&outcome=awaiting_confirmation&action=cloud_audit_completed');

    // Category chips apply at once and are part of the URL contract.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Billing' }));
    });
    expect(urls[urls.length - 1]).toContain('category=billing');
    expect(new URLSearchParams(window.location.search).get('category')).toBe('billing');

    // The raw toggle too.
    await act(async () => {
      fireEvent.click(screen.getByLabelText('Show each step separately'));
    });
    expect(urls[urls.length - 1]).toContain('raw=1');
    expect(new URLSearchParams(window.location.search).get('raw')).toBe('1');
  });

  it('opens a log entry in the inspector with canonical links, falling back to legacy environment links', async () => {
    window.history.replaceState(null, '', '/activity?raw=1');
    const rawPage = { events: buildActivityEvents([entryWithLinks, legacyOnlyEntry], { raw: true }), nextCursor: null };
    stubFetch(url => {
      if (url.endsWith('/api/audit-log/10')) return entryWithLinks;
      if (url.endsWith('/api/audit-log/11')) return legacyOnlyEntry;
      return rawPage;
    });
    render(<OrgActivity filterOptions={filterOptions} initialFilters={{ raw: true }} initialPage={rawPage} />);

    // Org rows name their project and environment and link to the canonical workspace.
    expect(screen.getByRole('link', { name: 'alpha-prod / default' }).getAttribute('href')).toBe('/projects/ct-1/environments/env-1');
    expect(screen.getByRole('link', { name: 'staging' }).getAttribute('href')).toBe('/environments/env-legacy');

    const rows = screen.getAllByRole('button', { name: /Show details/ });
    await act(async () => { fireEvent.click(rows[0]); });
    // Opening writes the inspector to the URL and keeps the filters.
    expect(window.location.search).toBe('?raw=1&inspect=activity:10');
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: 'Run cost scan' })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Hidden email address. Press Enter to show.' }));
    expect(within(dialog).getByText('admin@example.com')).toBeTruthy();
    expect(within(dialog).queryByText(/Application:/)).toBeNull();
    expect(within(dialog).getByRole('link', { name: /Project: alpha-prod/ }).getAttribute('href')).toBe('/projects/ct-1');
    expect(within(dialog).getByRole('link', { name: /Environment: default/ }).getAttribute('href')).toBe('/projects/ct-1/environments/env-1');
    expect(within(dialog).getByRole('link', { name: /^Deployment/ }).getAttribute('href'))
      .toBe('/projects/ct-1/environments/env-1?tab=deployments&inspect=deployment:00000000-0000-4000-8000-0000000000d1');
    // Sanitized details sit under the collapsed Technical details.
    const technical = within(dialog).getByTestId('inspector-technical');
    expect(technical.hasAttribute('open')).toBe(false);
    expect(within(technical).getByText(/"deploymentId": "00000000-0000-4000-8000-0000000000d1"/)).toBeTruthy();

    // Closing steps back off the entry the inspector pushed.
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(window.location.search).toBe('?raw=1'));
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: /Show details/ })[1]); });
    const legacyDialog = screen.getByRole('dialog');
    expect(within(legacyDialog).getByRole('link', { name: /Environment: staging/ }).getAttribute('href')).toBe('/environments/env-legacy');
    expect(within(legacyDialog).getByRole('link', { name: /^Deployment/ }).getAttribute('href'))
      .toBe('/environments/env-legacy?tab=deployments&inspect=deployment:00000000-0000-4000-8000-0000000000d2');
  });

  it('opens a Deployment row in the inspector with its cause of failure and a next step', async () => {
    const failed = {
      id: DEP1, organizationId: 'org-1', environmentId: 'env-1', managedResourceId: '00000000-0000-4000-8000-0000000000e1',
      sourceType: 'github', commitSha: 'abcdef1234567', actor: 'dev@example.com', status: 'failed', revisionName: null, active: false,
      buildLogs: 'Step 1/3 FROM node', migrationLogs: '', rolloutLogs: '', buildSubmitted: true,
      errorMessage: "Permission 'run.services.update' denied on resource (or it may not exist).",
      createdAt: '2026-12-03T10:00:00.000Z', completedAt: '2026-12-03T10:05:00.000Z',
    };
    const deploymentEntry = { ...entryWithLinks, id: '40', action: 'deployment_failed', outcome: 'failed', details: { deploymentId: DEP1, resourceName: 'web' } };
    const { urls } = stubFetch(url => (url.endsWith(`/api/deployments/${DEP1}`) ? failed : page([deploymentEntry])));
    render(<OrgActivity filterOptions={filterOptions} initialPage={page([deploymentEntry])} />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Show details/ })); });
    expect(window.location.search).toBe(`?inspect=deployment:${DEP1}`);
    const dialog = screen.getByRole('dialog');
    await within(dialog).findByRole('heading', { name: 'Deploy web from commit abcdef1' });
    expect(urls).toContain(`/api/deployments/${DEP1}`);
    expect(within(dialog).getByText('Failed').closest('[data-status-state]')?.getAttribute('data-status-state')).toBe('failed');
    const failure = within(dialog).getByRole('region', { name: 'What went wrong' });
    expect(within(failure).getByText(/missing a permission/)).toBeTruthy();
    expect(within(failure).getByRole('link', { name: /Open Access & setup/ }).getAttribute('href')).toBe('/projects/ct-1?tab=access&env=env-1');
    // The raw provider message stays under Technical details.
    expect(within(failure).queryByText(/run\.services\.update/)).toBeNull();
    expect(within(within(dialog).getByTestId('inspector-technical')).getByText('Step 1/3 FROM node')).toBeTruthy();
  });

  it('shows "not found" for a malformed or unknown id without crashing, and never fetches a malformed one', async () => {
    window.history.replaceState(null, '', '/activity?inspect=operation:not-a-uuid&category=operations');
    const { urls } = stubFetch(url => (url.startsWith('/api/operations/') ? new Response(JSON.stringify({ error: 'Operation not found.' }), { status: 404 }) : page([])));
    render(<OrgActivity filterOptions={filterOptions} initialFilters={{ category: 'operations' }} initialPage={page([])} />);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByTestId('inspector-not-found').textContent).toMatch(/This operation was not found/);
    expect(urls.some(url => url.startsWith('/api/operations/'))).toBe(false);
    // Filters stay next to the inspector parameter.
    expect(new URLSearchParams(window.location.search).get('category')).toBe('operations');

    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    window.history.replaceState(null, '', `/activity?inspect=operation:${OP1}`);
    await act(async () => { window.dispatchEvent(new PopStateEvent('popstate')); });
    const unknown = await screen.findByRole('dialog');
    await within(unknown).findByTestId('inspector-not-found');
    expect(urls).toContain(`/api/operations/${OP1}`);
  });

  it('opens the Operation for a legacy operationId link, rewrites it to inspect, and for Operation rows', async () => {
    window.history.replaceState(null, '', `/activity?projectId=ct-1&operationId=${OP1}`);
    const { urls } = stubFetch(url => {
      if (url.endsWith(`/api/operations/${OP1}`)) return operation;
      return page([operationEntry]);
    });
    render(
      <OrgActivity
        filterOptions={filterOptions}
        initialFilters={{ operationId: OP1, cloudTargetId: 'ct-1' }}
        initialPage={page([operationEntry])}
      />,
    );
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Restore backup b-1 over orders-db');
    expect(urls).toContain(`/api/operations/${OP1}`);
    expect(within(dialog).getByRole('heading', { name: 'Restore Database orders-db' })).toBeTruthy();
    expect(within(dialog).getByText('Awaiting approval').closest('[data-status-state]')?.getAttribute('data-status-state')).toBe('needs_attention');
    expect(within(dialog).getByText(/still removing the temporary Cloud Storage access/)).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Confirm Protected Operation' })).toBeTruthy();
    expect(window.location.search).toBe(`?projectId=ct-1&inspect=operation:${OP1}`);

    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.search).toBe('?projectId=ct-1');

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Restore Database orders-db.*Open Operation/ })); });
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(window.location.search).toBe(`?projectId=ct-1&inspect=operation:${OP1}`);
  });

  it('labels deleted environments without linking to their dead environment URL, and hides legacy application actions', () => {
    const deletedEnvEntry: AuditLogEntry = {
      ...entryWithLinks,
      id: '30',
      environmentId: 'env-deleted-1',
      environmentName: null,
      action: 'iam_binding_grant',
      outcome: 'succeeded',
      details: {},
    };
    const optionsWithLegacy: AuditLogFilterOptions = {
      ...filterOptions,
      actions: [...filterOptions.actions, 'application_created', 'application_renamed', 'application_deleted'],
    };
    render(<OrgActivity filterOptions={optionsWithLegacy} initialPage={page([deletedEnvEntry])} />);

    // Links to the project root, never to the deleted environment URL.
    expect(screen.getByRole('link', { name: 'alpha-prod' }).getAttribute('href')).toBe('/projects/ct-1');
    expect(screen.getByText(/Deleted environment/)).toBeTruthy();
    expect(screen.queryByRole('link', { name: /env-deleted-1/ })).toBeNull();

    // Legacy "Environment group" actions are omitted from the Action filter dropdown.
    const actionSelect = screen.getByLabelText('Action') as HTMLSelectElement;
    const actionValues = [...actionSelect.options].map(o => o.value);
    expect(actionValues).not.toContain('application_created');
    expect(actionValues).not.toContain('application_renamed');
    expect(actionValues).not.toContain('application_deleted');
  });

  it('labels disconnected projects with their disconnect time', () => {
    expect(projectOptionLabel({ id: 'x', projectId: 'p', displayName: 'p', disconnectedAt: '2026-01-02T03:04:00.000Z' }))
      .toBe('p · disconnected 2026-01-02 03:04 UTC');
    expect(projectOptionLabel({ id: 'x', projectId: 'p', displayName: 'Nice', disconnectedAt: null })).toBe('p (Nice)');
  });
});

describe('InspectorSheet: Operation', () => {
  it('shows status, preview, logs, and sanitized parameters and result, and confirms a protected Operation', async () => {
    const confirmed: Operation = { ...operation, status: 'queued', confirmedAt: '2026-12-03T11:01:00.000Z', transferIamCleanup: undefined };
    const withSecret: Operation = { ...operation, parameters: { ...operation.parameters, password: 'hunter2' } };
    const { urls, fetchMock } = stubFetch((url, init) => {
      if (url.endsWith('/confirm') && init?.method === 'POST') return confirmed;
      return urls.filter(item => item === `/api/operations/${OP1}`).length > 1 ? confirmed : withSecret;
    });
    const onChanged = vi.fn();
    render(<InspectorSheet request={{ kind: 'operation', id: OP1, valid: true }} onClose={vi.fn()} onChanged={onChanged} />);

    await screen.findByText('Restore backup b-1 over orders-db');
    expect(screen.getByRole('heading', { name: 'Restore Database orders-db' })).toBeTruthy();
    expect(screen.getByText('Awaiting approval')).toBeTruthy();
    const technical = screen.getByTestId('inspector-technical');
    expect(within(technical).getByText('restore requested')).toBeTruthy();
    expect(within(technical).getByText(/"backupId": "b-1"/)).toBeTruthy();
    // Parameters are sanitized like audit details.
    expect(within(technical).queryByText(/hunter2/)).toBeNull();
    expect(within(technical).getByText(/"password": "\[REDACTED\]"/)).toBeTruthy();
    // The resource link points at its detail page.
    expect(screen.getByRole('link', { name: /Open orders-db/ }).getAttribute('href')).toBe('/databases/managed/db-1');

    fireEvent.change(screen.getByLabelText('Environment name'), { target: { value: 'production' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Confirm Protected Operation' })); });
    const confirmCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith(`/api/operations/${OP1}/confirm`));
    expect(JSON.parse(String(confirmCall?.[1]?.body))).toEqual({ confirmationText: 'production' });
    expect(onChanged).toHaveBeenCalled();
    await screen.findByText('Queued');
  });
});

describe('Project Activity tab', () => {
  const target = { id: 'ct-1', projectId: 'alpha-prod', displayName: 'Alpha Prod' };
  const environment = { id: 'env-1', name: 'production', protectionTier: 'protected' };

  function workspace(overrides: Record<string, unknown> = {}) {
    return {
      target, environment, liveItems: [], activeItems: [], auditEntries: [], activityFocus: null,
      refresh: vi.fn(async () => undefined), openActivity: vi.fn(), changes: [],
      confirmLiveItem: vi.fn(), deployments: [], deploymentProtectionNames: {}, protectedEnvironment: true, managed: [],
      resourceName: () => undefined, ...overrides,
    };
  }

  it('merges live work with audit history, keeps approvals actionable, and links to the org page', async () => {
    window.history.replaceState(null, '', '/projects/ct-1/environments/env-1?tab=activity');
    const settled = liveItemFromOperation({ ...operation, id: '00000000-0000-4000-8000-0000000000a2', status: 'succeeded', resourceName: 'cache', completedAt: '2026-12-03T12:00:00.000Z' } as Operation, 'production');
    const waiting = liveItemFromOperation(operation, 'production');
    const otherEnvEntry = { ...entryWithLinks, id: '20', environmentId: 'env-other', details: {} };
    const projectLevel = { ...entryWithLinks, id: '21', environmentId: null, environmentName: null, action: 'discovered', outcome: 'succeeded', details: {} };
    const billingProjectLevel = { ...entryWithLinks, id: '23', environmentId: null, environmentName: null, action: 'billing_refresh', outcome: 'succeeded', details: {} };
    const op2Entry = { ...operationEntry, id: '22', outcome: 'queued', details: { operationId: '00000000-0000-4000-8000-0000000000a2', operationType: 'db_restore' } };
    const { urls } = stubFetch(() => page([billingProjectLevel, op2Entry, projectLevel, otherEnvEntry]));
    useWorkspaceMock.mockReturnValue(workspace({ liveItems: [waiting, settled], activeItems: [waiting] }));

    render(<ActivityTab />);
    await screen.findByText('Sync project');
    expect(urls[0]).toContain('cloudTargetId=ct-1');

    // Project-scoped billing row keeps the current environment in its Open link (L4).
    expect(screen.getByRole('link', { name: 'Open' }).getAttribute('href'))
      .toBe('/projects/ct-1?tab=billing&env=env-1');

    // The settled live Operation replaces its audit row and keeps its fresher status.
    expect(screen.getByRole('button', { name: /Restore Database cache, Succeeded/ })).toBeTruthy();
    // Entries from other environments of the project stay out.
    expect(screen.queryByText('Run cost scan')).toBeNull();
    // Work waiting for approval stays actionable in "In progress", through LiveItemCard.
    const inProgress = screen.getByRole('region', { name: 'In progress' });
    expect(within(inProgress).getByText('Restore Database orders-db')).toBeTruthy();
    expect(within(inProgress).getByRole('button', { name: 'Confirm Operation' })).toBeTruthy();

    expect(screen.getByRole('link', { name: /View all activity/ }).getAttribute('href'))
      .toBe('/activity?projectId=ct-1&environmentId=env-1');
    expect(screen.queryByText(/Audit Log/)).toBeNull();

    // Category chips narrow both live work and history.
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Sync' })); });
    expect(urls[urls.length - 1]).toContain('category=sync');
    expect(screen.queryByRole('region', { name: 'In progress' })).toBeNull();
  });

  it('approvals are never gated by a Soldeck role: Confirm stays enabled in a protected environment', async () => {
    window.history.replaceState(null, '', '/projects/ct-1/environments/env-1?tab=activity');
    const waiting = liveItemFromOperation(operation, 'production');
    stubFetch(() => page([]));
    useWorkspaceMock.mockReturnValue(workspace({ liveItems: [waiting], activeItems: [waiting], protectedEnvironment: true }));
    render(<ActivityTab />);
    const inProgress = await screen.findByRole('region', { name: 'In progress' });
    const button = within(inProgress).getByRole('button', { name: 'Confirm Operation' });
    expect(button.getAttribute('aria-disabled')).not.toBe('true');
    expect(button.closest('[data-gated]')).toBeNull();
    expect(inProgress.textContent).not.toMatch(/administrator/i);
  });

  it('accepts category and the legacy operationId on the workspace URL', async () => {
    window.history.replaceState(null, '', `/projects/ct-1/environments/env-1?tab=activity&category=operations&operationId=${OP1}`);
    const { urls } = stubFetch(url => (url.endsWith(`/api/operations/${OP1}`) ? operation : page([operationEntry])));
    useWorkspaceMock.mockReturnValue(workspace());
    render(<><ActivityTab /><WorkspaceInspector /></>);
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Restore backup b-1 over orders-db');
    expect(urls.find(url => url.startsWith('/api/activity'))).toContain('category=operations');
    expect(screen.getByRole('button', { name: 'Operations', hidden: true }).getAttribute('aria-pressed')).toBe('true');

    // Closing drops the legacy parameter and keeps the rest.
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.search).toBe('?tab=activity&category=operations');
  });

  it('opens rows through ?inspect=, keeps the other parameters, and reopens from the URL after a reload', async () => {
    window.history.replaceState(null, '', '/projects/ct-1/environments/env-1?tab=activity&category=operations');
    stubFetch(url => (url.endsWith(`/api/operations/${OP1}`) ? operation : page([operationEntry])));
    useWorkspaceMock.mockReturnValue(workspace());
    const first = render(<><ActivityTab /><WorkspaceInspector /></>);
    const row = await screen.findByRole('button', { name: /Restore Database orders-db.*Open Operation/ });
    await act(async () => { fireEvent.click(row); });
    expect(window.location.search).toBe(`?tab=activity&category=operations&inspect=operation:${OP1}`);
    await within(await screen.findByRole('dialog')).findByText('Restore backup b-1 over orders-db');
    expect(screen.getByRole('button', { name: /Restore Database orders-db.*Open Operation/, hidden: true }).getAttribute('aria-current')).toBe('true');

    // "Reload": a fresh render reads the same URL.
    first.unmount();
    resetInspectorForTests();
    render(<><ActivityTab /><WorkspaceInspector /></>);
    await within(await screen.findByRole('dialog')).findByText('Restore backup b-1 over orders-db');
  });

  it('acts on openActivity requests from elsewhere in the workspace', async () => {
    stubFetch(url => (url.endsWith('/api/operations/00000000-0000-4000-8000-0000000000a1') ? operation : page([])));
    const value = workspace();
    useWorkspaceMock.mockReturnValue(value);
    const { rerender } = render(<><ActivityTab /><WorkspaceInspector /></>);
    useWorkspaceMock.mockReturnValue({ ...value, activityFocus: { operationId: OP1, category: 'operations', nonce: 1 } });
    rerender(<><ActivityTab /><WorkspaceInspector /></>);
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(new URLSearchParams(window.location.search).get('inspect')).toBe(`operation:${OP1}`);
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
  });
});

describe('LiveActivityBar', () => {
  it('switches to the Activity tab instead of opening a drawer', () => {
    const running: LiveItem = liveItemFromOperation({ ...operation, status: 'running' } as Operation, 'production');
    const openActivity = vi.fn();
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
    useWorkspaceMock.mockReturnValue({
      liveItems: [running], activeItems: [running], openActivity, changes: [], environment: { name: 'production', protectionTier: 'standard' },
      refresh: vi.fn(),
    });
    render(<LiveActivityBar />);
    fireEvent.click(screen.getByRole('button', { name: /View all activity/ }));
    expect(openActivity).toHaveBeenCalledWith(undefined);
  });

  it('offers "Edit and try again" on a failed resource change and opens its edit form', () => {
    const nowIso = new Date().toISOString();
    const failedChange = {
      id: 'chg-fail-1',
      organizationId: 'org-1',
      environmentId: 'env-1',
      resourceId: 'svc-1',
      action: 'plan_apply' as const,
      status: 'failed' as const,
      diffSummary: null,
      planOutput: null,
      confirmedAt: null,
      errorMessage: 'Image could not be pulled.',
      createdAt: nowIso,
      completedAt: nowIso,
    };
    const serviceResource = {
      key: 'managed:svc-1',
      id: 'svc-1',
      origin: 'managed' as const,
      kind: 'service' as const,
      name: 'web',
      region: 'us-central1',
      status: 'failed',
      tone: 'danger' as const,
      statusLabel: 'Failed',
      consoleUrl: null,
      updatedAt: nowIso,
      provisioned: false,
      busy: false,
      lastError: 'Image could not be pulled.',
    };
    const failedItem: LiveItem = {
      id: `change:${failedChange.id}`,
      source: 'change',
      recordId: failedChange.id,
      title: 'Update Service web',
      subject: 'web',
      status: 'failed',
      statusLabel: 'Failed',
      phase: 'failed',
      tone: 'danger',
      steps: [],
      startedAt: nowIso,
      completedAt: nowIso,
      errorMessage: 'Image could not be pulled.',
      diff: null,
      detail: null,
      detailLabel: null,
      confirmation: null,
    };
    const openForm = vi.fn();
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
    useWorkspaceMock.mockReturnValue({
      scope: 'environment',
      liveItems: [failedItem],
      activeItems: [],
      openActivity: vi.fn(),
      changes: [failedChange],
      resources: [serviceResource],
      openForm,
      locked: false,
      lockReason: null,
      environment: { name: 'production', protectionTier: 'standard' },
      refresh: vi.fn(),
    });
    render(<LiveActivityBar />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit and try again' }));
    expect(openForm).toHaveBeenCalledWith('service', serviceResource);

    // A failed destroy change does not offer "Edit and try again".
    cleanup();
    const destroyChange = { ...failedChange, id: 'chg-fail-2', action: 'destroy' as const };
    const destroyItem: LiveItem = { ...failedItem, id: `change:${destroyChange.id}`, recordId: destroyChange.id };
    useWorkspaceMock.mockReturnValue({
      scope: 'environment',
      liveItems: [destroyItem],
      activeItems: [],
      openActivity: vi.fn(),
      changes: [destroyChange],
      resources: [serviceResource],
      openForm,
      locked: false,
      lockReason: null,
      environment: { name: 'production', protectionTier: 'standard' },
      refresh: vi.fn(),
    });
    render(<LiveActivityBar />);
    expect(screen.queryByRole('button', { name: 'Edit and try again' })).toBeNull();
  });
});

describe('links to removed pages & Activity filters', () => {
  const SERVICE = '00000000-0000-4000-8000-00000000c0de';
  const removedBase: AuditLogEntry = {
    id: '40',
    organizationId: 'org-1',
    applicationId: 'app-1',
    applicationName: 'Alpha',
    environmentId: 'env-1',
    environmentName: 'default',
    cloudTargetId: 'ct-1',
    cloudTargetName: 'Alpha Prod',
    cloudTargetProjectId: 'alpha-prod',
    actor: 'admin@example.com',
    action: 'managed_service_upsert',
    outcome: 'succeeded',
    details: { resourceType: 'service', managedResourceId: SERVICE, resourceName: 'web', origin: 'managed' },
    occurredAt: '2026-12-03T10:00:00.000Z',
  };
  const gone: ActivityMissingTargetLists = {
    projects: { 'ct-gone': 'disconnected' }, environments: [], deployments: [], operations: [],
    resources: [`service:managed:${SERVICE}`, `*:managed:${SERVICE}`],
  };
  const removedEvent = (entry: AuditLogEntry): ActivityEvent =>
    activityEventFromEntries([entry], { missing: activityMissingTargets(gone) });
  const minimalFilterOptions: AuditLogFilterOptions = {
    actions: ['managed_service_upsert'], outcomes: ['succeeded'], applications: [], environments: [], cloudTargets: [],
  };

  it('shows a removed resource as plain text on an org row and in the inspector', async () => {
    const removed = removedEvent(removedBase);
    expect(removed).toMatchObject({ resourceHref: null, resourceRemoved: true });
    const initialPage: ActivityPage = { events: [removed], nextCursor: null };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(String(url).includes('/api/audit-log/') ? removedBase : initialPage)));
    render(<OrgActivity filterOptions={minimalFilterOptions} initialPage={initialPage} />);

    const row = document.querySelector(`[data-event-id="${removed.id}"]`) as HTMLElement;
    expect(within(row).getByText('web (removed)')).toBeTruthy();
    expect(within(row).queryByRole('link', { name: /Open/ })).toBeNull();
    expect(within(row).getByRole('link', { name: 'alpha-prod / default' }).getAttribute('href')).toBe('/projects/ct-1/environments/env-1');

    await act(async () => { fireEvent.click(within(row).getByRole('button')); });
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('web (removed)')).toBeTruthy();
    expect(within(dialog).getByText('Resource: web (removed)')).toBeTruthy();
    for (const link of within(dialog).queryAllByRole('link')) {
      expect(link.getAttribute('href')).not.toContain(SERVICE);
    }
  });

  it('shows a disconnected project with nothing left as text, with no <a>', () => {
    const lonely = removedEvent({
      ...removedBase, id: '41', environmentId: null, environmentName: null, cloudTargetId: 'ct-gone', cloudTargetProjectId: 'gone-project',
      action: 'gcp_api_enable', details: { serviceName: 'run.googleapis.com' },
    });
    expect(lonely).toMatchObject({ href: null, hrefRemoved: 'disconnected', resourceHref: null });
    render(<OrgActivity filterOptions={minimalFilterOptions} initialPage={{ events: [lonely], nextCursor: null }} />);
    const row = document.querySelector(`[data-event-id="${lonely.id}"]`) as HTMLElement;
    expect(within(row).getByText('gone-project (disconnected)')).toBeTruthy();
    expect(row.querySelector('a')).toBeNull();
  });

  it('renders no <a> for a removed resource in the timeline the environment Activity tab uses', () => {
    const removed = removedEvent(removedBase);
    render(
      <ActivityTimeline
        scope="project" events={[removed]} category="all" onCategoryChange={() => {}}
        raw={false} onRawChange={() => {}} onSelect={() => {}}
      />,
    );
    const row = document.querySelector(`[data-event-id="${removed.id}"]`) as HTMLElement;
    expect(row.querySelector('a')).toBeNull();
    expect(within(row).getByText('web (removed)')).toBeTruthy();
  });

  it('marks removed resources in the Operation and Deployment inspector views', () => {
    const op = operationView({
      id: 'op-1', organizationId: 'org-1', operationType: 'db_restore', ownership: 'managed', resourceId: 'db-1',
      resourceName: 'orders-db', cloudTargetId: 'ct-1', applicationId: 'app-1', environmentId: 'env-1', targetEnvironmentName: 'prod',
      status: 'succeeded', previewSummary: null, parameters: {}, logs: [], exitCode: 0, result: null, errorMessage: null,
      confirmedAt: null, createdAt: '2026-12-03T10:00:00.000Z', completedAt: null,
    } as never, { removedTargets: ['resource:database:managed:db-1'] });
    expect(op.links[0]).toEqual({ label: 'orders-db', href: '', removed: 'removed' });

    const dep = deploymentView({
      id: 'dep-1', environmentId: 'env-1', managedResourceId: SERVICE, status: 'succeeded', commitSha: 'fe0822bcafe',
    } as never, { resource: { name: 'web', kind: 'service' }, removedTargets: [`resource:*:managed:${SERVICE}`] });
    expect(dep.links[0]).toEqual({ label: 'web', href: '', removed: 'removed' });
  });

  it('lists a request and its result as one Action option and has one intro', () => {
    const options: AuditLogFilterOptions = {
      ...minimalFilterOptions,
      actions: ['discovery_requested', 'discovered', 'cloud_audit_requested', 'cloud_audit_completed', 'gcp_api_disable', 'gcp_api_disable_requested'],
    };
    render(<OrgActivity filterOptions={options} initialPage={{ events: [], nextCursor: null }} />);
    const select = screen.getByLabelText('Action') as HTMLSelectElement;
    const labels = [...select.options].map(option => option.textContent);
    expect(labels.filter(label => label === 'Sync project')).toHaveLength(1);
    expect(labels).not.toContain('Request project sync');
    expect(labels).not.toContain('Request cost scan');
    expect(labels).not.toContain('GCP API disable requested');
    expect(labels).toEqual(expect.arrayContaining(['Run cost scan', 'Disable API']));
    expect(screen.queryByText(/across every project/)).toBeNull();
  });
});

