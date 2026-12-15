// @vitest-environment jsdom
/**
 * The Database detail page (`/databases/{origin}/{id}`): skeleton and tab order, the one merged
 * overview, every former Manage sheet panel and Inspector panel, and every safety gate that moved
 * with them (typed confirmations, protected-environment and role checks, busy/locked disabling).
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DatabaseMetricSeries, DatabaseMetricsResponse } from '../packages/core/src/database-metrics';
import type { WorkspaceValue } from '../apps/web/src/components/workspace/workspace-context';
import {
  ENV_ID, PROJECT, confirmationItem, makeDbResource, makeJobResource, makeWorkspace, stubBrowserApis,
} from './detail-workspace-fixtures';

const workspaceState: { current: WorkspaceValue } = { current: null as unknown as WorkspaceValue };
const routerPush = vi.fn();

vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({
  useWorkspace: () => workspaceState.current,
}));
// `next` is installed under apps/web only, so its module is mocked by path.
vi.mock('../apps/web/node_modules/next/navigation.js', () => ({
  useRouter: () => ({ push: routerPush, replace: vi.fn(), refresh: vi.fn(), back: vi.fn(), prefetch: vi.fn() }),
}));

import { DatabaseDetailView, resolveDatabaseTab } from '../apps/web/src/components/databases/database-detail';
import { resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { ALL_CHECKED_PERMISSIONS, summarizeProjectAccess } from '../packages/core/src/gcp-permissions';
import { DATABASE_TABS } from '../apps/web/src/components/workspace/database-manage-model';
import { DATABASE_METRIC_THRESHOLDS, databaseMetricLevel } from '../apps/web/src/components/workspace/database-metrics-model';
import { DatabaseMetricsPanel } from '../apps/web/src/components/workspace/database-metrics-panel';
import type { WorkspaceResource } from '../apps/web/src/components/workspace/model';

const OTHER_ENV = '44444444-4444-4444-8444-444444444444';

function tabLabels() {
  return within(screen.getByRole('tablist')).getAllByRole('tab').map(tab => tab.textContent);
}

function detailsBody(overrides: Record<string, unknown> = {}) {
  return {
    projectId: PROJECT.projectId,
    environmentName: 'prod',
    protectionTier: 'protected',
    state: 'RUNNABLE',
    activationPolicy: 'ALWAYS',
    databaseVersion: 'POSTGRES_16',
    availabilityType: 'REGIONAL',
    gceZone: 'us-central1-a',
    tier: 'db-custom-1-3840',
    diskSizeGb: 20,
    diskAutoresize: true,
    diskAutoresizeLimitGb: 0,
    privateIp: '10.8.0.5',
    publicIp: null,
    backupEnabled: true,
    backupRetentionCount: 7,
    pointInTimeRecovery: true,
    iamAuthEnabled: true,
    connectionName: `${PROJECT.projectId}:us-central1:orders-primary`,
    cloudSqlProxyCommand: `cloud-sql-proxy --private-ip ${PROJECT.projectId}:us-central1:orders-primary`,
    connectionUrlTemplate: 'postgresql://<user>:<password>@127.0.0.1:5432/<database>',
    directPrivateConnectionUrlTemplate: 'postgresql://<user>:<password>@10.8.0.5:5432/<database>?sslmode=require',
    readOnly: false,
    instanceType: 'CLOUD_SQL_INSTANCE',
    ...overrides,
  };
}

function observationBody(name: string) {
  return {
    ownership: 'managed',
    resourceType: 'database',
    nativeName: name,
    region: 'us-central1',
    liveStatus: 'RUNNABLE',
    observedAt: '2026-11-27T12:00:00.000Z',
    consoleUrl: `https://console.cloud.google.com/sql/instances/${name}`,
    revisionsOrExecutions: [],
    logs: [{ timestamp: '2026-11-27T11:59:00.000Z', severity: 'INFO', message: 'database system is ready' }],
    databaseOverview: {
      state: 'RUNNABLE',
      activationPolicy: 'ALWAYS',
      databaseVersion: 'POSTGRES_16',
      tier: 'db-custom-1-3840',
      diskSizeGb: 20,
      diskAutoresize: true,
      availabilityType: 'REGIONAL',
      backupEnabled: true,
      backupStartTime: '03:00',
      pointInTimeRecovery: true,
      iamAuthEnabled: true,
      deletionProtection: true,
      recentOperations: [
        { id: 'op-sql-1', operationType: 'BACKUP_VOLUME', status: 'done', startedAt: '2026-11-27T03:00:00.000Z', endedAt: '2026-11-27T03:01:30.000Z' },
      ],
    },
  };
}

function sampleMetrics(databaseId: string, window: '1h' | '6h' | '24h' | '7d', cpuCurrent: number, options: { partialError?: boolean } = {}): DatabaseMetricsResponse {
  const alignmentPeriodSeconds = window === '1h' ? 60 : window === '6h' ? 300 : window === '24h' ? 900 : 3600;
  const empty = { current: null, currentAt: null, min: null, avg: null, max: null, points: [] };
  return {
    databaseId,
    window,
    startTime: '2026-11-27T11:00:00.000Z',
    endTime: '2026-11-27T12:00:00.000Z',
    alignmentPeriodSeconds,
    fetchedAt: '2026-11-27T12:00:05.000Z',
    series: [
      {
        key: 'cpu', unit: 'ratio', status: 'ok', current: cpuCurrent, currentAt: '2026-11-27T11:59:00.000Z',
        min: cpuCurrent * 0.5, avg: cpuCurrent * 0.8, max: Math.min(0.99, cpuCurrent + 0.07),
        points: [
          { timestamp: '2026-11-27T10:00:00.000Z', value: cpuCurrent * 0.5 },
          { timestamp: new Date(Date.parse('2026-11-27T10:00:00.000Z') + alignmentPeriodSeconds * 1000).toISOString(), value: cpuCurrent * 0.7 },
          { timestamp: new Date(Date.parse('2026-11-27T10:00:00.000Z') + alignmentPeriodSeconds * 5000).toISOString(), value: cpuCurrent },
        ],
      },
      options.partialError
        ? { key: 'memory', unit: 'ratio', status: 'error', errorCode: 'RESULT_LIMIT', ...empty }
        : { key: 'memory', unit: 'ratio', status: 'ok', current: 0.42, currentAt: '2026-11-27T11:59:00.000Z', min: 0.4, avg: 0.41, max: 0.42, points: [{ timestamp: '2026-11-27T11:59:00.000Z', value: 0.42 }] },
      { key: 'disk', unit: 'ratio', status: 'empty', ...empty },
      { key: 'connections', unit: 'count', status: 'ok', current: 12, currentAt: '2026-11-27T11:59:00.000Z', min: 4, avg: 8, max: 12, points: [{ timestamp: '2026-11-27T11:58:00.000Z', value: 8 }, { timestamp: '2026-11-27T11:59:00.000Z', value: 12 }] },
      { key: 'replicationLag', unit: 'seconds', status: 'not_applicable', replicationInactive: true, ...empty },
    ],
  } as DatabaseMetricsResponse;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

/** Routes every Cloud SQL read; `extra` answers first when it returns a response. */
function stubFetch(options: {
  details?: Record<string, unknown>;
  mutations?: unknown[];
  extra?: (url: string, init?: RequestInit) => Promise<Response> | Response | undefined;
} = {}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const answered = options.extra?.(url, init);
    if (answered) return answered;
    if (url.includes('/details')) return Response.json(detailsBody(options.details));
    if (url.includes('/mutations')) return Response.json({ mutations: options.mutations ?? [] });
    if (url.includes('/observe')) return Response.json(observationBody('orders-primary'));
    if (url.includes('/replicas')) return Response.json({ primaryInstanceName: 'orders-primary', replicas: [] });
    if (url.includes('/backups')) return Response.json({ backups: [], liveBackups: [] });
    if (url.includes('/logical-databases')) return Response.json({ databases: [{ name: 'postgres', charset: 'UTF8', collation: 'en_US.UTF8' }] });
    if (url.includes('/users')) return Response.json({ users: [{ name: 'app_user', type: 'BUILT_IN' }] });
    if (url.includes('/metrics')) return Response.json(sampleMetrics('db-1', '1h', 0.31));
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderPage(resource: WorkspaceResource, options: {
  workspace?: Partial<WorkspaceValue>;
  environment?: { id: string; name: string } | null;
  contextEnvironmentId?: string | null;
  disconnected?: boolean;
  initialTab?: string | null;
} = {}) {
  workspaceState.current = makeWorkspace({ resources: [resource], ...options.workspace });
  return render(
    <DatabaseDetailView
      seed={{ origin: resource.origin, id: resource.id, managed: resource.managed, external: null }}
      project={PROJECT}
      environment={options.environment === undefined ? { id: ENV_ID, name: 'prod' } : options.environment}
      contextEnvironmentId={options.contextEnvironmentId ?? null}
      disconnected={options.disconnected ?? false}
      initialTab={options.initialTab ?? null}
    />,
  );
}

beforeEach(() => {
  stubBrowserApis();
  window.history.replaceState(null, '', '/databases/managed/db-1');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  resetProjectAccessCache();
});

/** The button once the Google account check has answered (it is disabled with "Checking…" until then). */
async function enabledButton(name: string | RegExp): Promise<HTMLButtonElement> {
  await waitFor(() => expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(false));
  return screen.getByRole('button', { name }) as HTMLButtonElement;
}

/** Answers GET /api/cloud-targets/{id}/access as if the Google account held `granted`. */
function accessAnswer(url: string, granted: readonly string[]): Response | undefined {
  if (!url.includes('/access')) return undefined;
  return Response.json({
    project: { cloudTargetId: PROJECT.id, projectId: PROJECT.projectId, name: 'Test Project' },
    access: summarizeProjectAccess(PROJECT.projectId, granted, 'you@example.com'),
  });
}

describe('Database detail page skeleton', () => {
  test('renders Overview, Connections, Backups & restore, Logs & Metrics and Settings, in order', async () => {
    stubFetch();
    renderPage(makeDbResource('db-1', 'orders-primary'));

    expect(tabLabels()).toEqual(['Overview', 'Connections', 'Backups & restore', 'Logs & Metrics', 'Settings']);
    // Back up is the one primary action; Refresh is the one Refresh.
    expect(screen.getByRole('button', { name: 'Back up orders-primary' }).hasAttribute('data-primary-action')).toBe(true);
    expect(screen.getAllByRole('button', { name: /^Refresh/ })).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 1, name: 'orders-primary' })).toBeTruthy();
    const crumbs = within(screen.getByRole('navigation', { name: 'Breadcrumb' }));
    expect(crumbs.getByRole('link', { name: 'prod' }).getAttribute('href'))
      .toBe(`/projects/${PROJECT.id}/environments/${ENV_ID}?tab=resources&kind=database`);
    expect(screen.getByRole('button', { name: 'Back up orders-primary' })).toBeTruthy();
    await screen.findByText('Regional HA');
  });

  test('shows the instance overview once: Overview holds the facts, Connect only the connection how-to', async () => {
    stubFetch();
    // web-api still exists, so it reads as a plain name rather than "web-api (removed)".
    renderPage(makeDbResource('db-1', 'orders-primary'), {
      workspace: { managed: [{ id: 'svc-web', name: 'web-api', resourceType: 'service' } as WorkspaceValue['managed'][number]] },
    });

    await waitFor(() => {
      expect(screen.getByText('Regional HA')).toBeTruthy();
      // Only the observation knows the backup window, deletion protection and Cloud SQL operations.
      expect(screen.getByText('Enabled (03:00 UTC)')).toBeTruthy();
      expect(screen.getByText('Deletion protection')).toBeTruthy();
      expect(screen.getByText('Recent Cloud SQL operations')).toBeTruthy();
    });
    expect(screen.getAllByText('Regional HA')).toHaveLength(1);
    expect(screen.getAllByRole('heading', { name: 'Instance' })).toHaveLength(1);
    expect(screen.getByText('web-api')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: 'Connections' }));
    await waitFor(() => expect(screen.getByText(/sslmode=require/)).toBeTruthy());
    const connect = screen.getByRole('tabpanel');
    expect(within(connect).queryByRole('heading', { name: 'Instance' })).toBeNull();
    expect(within(connect).queryByText('Regional HA')).toBeNull();
    expect(within(connect).queryByRole('button', { name: /^Stop$/ })).toBeNull();
    expect(screen.queryByText('Regional HA')).toBeNull();
  });

  test('?tab= opens that tab and loads it lazily; old Inspector and Manage ids still work', async () => {
    const fetchMock = stubFetch();
    renderPage(makeDbResource('db-1', 'orders-primary'), { initialTab: 'backups' });
    expect(screen.getByRole('tab', { name: 'Backups & restore' }).getAttribute('aria-selected')).toBe('true');
    expect(within(screen.getByRole('navigation', { name: 'Backups and restore sections' }))
      .getAllByRole('link').map(link => link.textContent)).toEqual(['Backups', 'Import / Export']);
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/backups'))).toBe(true));
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/users'))).toBe(false);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/metrics'))).toBe(false);

    expect(resolveDatabaseTab('metrics')).toBe('observability');
    expect(resolveDatabaseTab('logs')).toBe('observability');
    expect(resolveDatabaseTab('transfer')).toBe('backups');
    expect(resolveDatabaseTab('users')).toBe('connections');
    expect(resolveDatabaseTab('nope')).toBe('overview');
    expect(resolveDatabaseTab(null)).toBe('overview');
    // Every former Manage tab id still opens the tab that now holds it.
    for (const item of DATABASE_TABS) expect(['connections', 'backups']).toContain(resolveDatabaseTab(item.id));

    // An old id opens the new tab with its section marked as current.
    cleanup();
    stubFetch();
    renderPage(makeDbResource('db-1', 'orders-primary'), { initialTab: 'transfer' });
    expect(screen.getByRole('tab', { name: 'Backups & restore' }).getAttribute('aria-selected')).toBe('true');
    expect(within(screen.getByRole('navigation', { name: 'Backups and restore sections' }))
      .getByRole('link', { name: 'Import / Export' }).getAttribute('aria-current')).toBe('true');
    expect(screen.getByRole('heading', { level: 2, name: 'Import / Export' })).toBeTruthy();
  });

  test('a database that exists only in GCP has no environment crumb; the project crumb leads back to the visited workspace', async () => {
    stubFetch();
    renderPage(makeDbResource('db-ext', 'legacy-db', 'external'), { environment: null, contextEnvironmentId: OTHER_ENV });
    const crumbs = within(screen.getByRole('navigation', { name: 'Breadcrumb' }));
    expect(crumbs.getAllByRole('link').map(link => link.textContent)).toEqual(['Projects', PROJECT.projectId]);
    expect(crumbs.getByRole('link', { name: PROJECT.projectId }).getAttribute('href'))
      .toBe(`/projects/${PROJECT.id}/environments/${OTHER_ENV}?tab=resources&kind=database`);
    expect(crumbs.getByText('legacy-db').getAttribute('aria-current')).toBe('page');
    await screen.findByText('Regional HA');
    // External databases are configured in GCP: no edit. They can be deleted from Google Cloud.
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    expect(screen.queryByRole('button', { name: /Edit configuration/ })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Delete database from Google Cloud' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Delete database/ })).toBeTruthy();
  });

  test('a database that is not provisioned yet reads nothing from Cloud SQL and keeps Settings', () => {
    const fetchMock = stubFetch();
    renderPage(makeDbResource('db-new', 'orders-new', 'managed', { provisioned: false, status: 'pending', statusLabel: 'Pending' }));
    expect(screen.getByText('Not provisioned yet')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Back up orders-new' }) as HTMLButtonElement).disabled).toBe(true);
    // Only the Google account check (what it may do in the project); nothing from Cloud SQL.
    expect(fetchMock.mock.calls.map(([input]) => String(input)).filter(url => url !== `/api/cloud-targets/${PROJECT.id}/access`)).toEqual([]);
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    expect(screen.getByRole('button', { name: /Edit configuration/ })).toBeTruthy();
  });

  test('a disconnected project renders the page read-only with a notice and no Cloud SQL reads', () => {
    const fetchMock = stubFetch();
    renderPage(makeDbResource('db-1', 'orders-primary'), { disconnected: true });
    expect(screen.getByText('Project disconnected')).toBeTruthy();
    expect(screen.getByText('Live data is turned off')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Back up orders-primary' }) as HTMLButtonElement).disabled).toBe(true);
    // Only the Google account check (what it may do in the project); nothing from Cloud SQL.
    expect(fetchMock.mock.calls.map(([input]) => String(input)).filter(url => url !== `/api/cloud-targets/${PROJECT.id}/access`)).toEqual([]);
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    expect((screen.getByRole('button', { name: /Edit configuration/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: /Delete database/ }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('Database header and status', () => {
  test('Back up asks for confirmation; Cancel starts nothing', async () => {
    stubFetch();
    const runOperation = vi.fn(async () => ({ id: 'op-b', status: 'queued' } as never));
    renderPage(makeDbResource('db-1', 'orders-primary'), { workspace: { runOperation } });

    fireEvent.click(await enabledButton('Back up orders-primary'));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Back up orders-primary now?')).toBeTruthy();
    expect(within(dialog).getByText(/billed for the storage/)).toBeTruthy();
    expect(runOperation).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(runOperation).not.toHaveBeenCalled();
    await screen.findByText('Regional HA');
  });

  test('Backups tab "Back up now" confirms first and is disabled while the instance is stopped', async () => {
    stubFetch();
    const runOperation = vi.fn(async () => ({ id: 'op-b', status: 'queued' } as never));
    renderPage(makeDbResource('db-1', 'orders-primary'), { workspace: { runOperation }, initialTab: 'backups' });
    const backUpNow = await screen.findByRole<HTMLButtonElement>('button', { name: 'Back up now' });
    await waitFor(() => expect(backUpNow.disabled).toBe(false));
    fireEvent.click(backUpNow);
    const dialog = await screen.findByRole('dialog');
    expect(runOperation).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Back up now' }));
    await waitFor(() => expect(runOperation).toHaveBeenCalledWith({ operationType: 'db_backup', ownership: 'managed', resourceId: 'db-1' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    cleanup();
    stubFetch({ details: { activationPolicy: 'NEVER' } });
    renderPage(makeDbResource('db-1', 'orders-primary'), { initialTab: 'backups' });
    const stopped = await screen.findByRole<HTMLButtonElement>('button', { name: 'Back up now' });
    await waitFor(() => expect(stopped.disabled).toBe(true));
    expect(stopped.parentElement?.getAttribute('title')).toBe('This Database is stopped. Start it before backing it up.');
  });

  test('Back up is disabled with a reason while the Database is stopped', async () => {
    stubFetch();
    renderPage(makeDbResource('db-1', 'orders-primary'), {
      workspace: { liveDatabaseStates: { 'db-1': { state: 'RUNNABLE', activationPolicy: 'NEVER' } } },
    });
    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Back up orders-primary' });
    expect(button.disabled).toBe(true);
    expect(button.parentElement?.getAttribute('title')).toBe('This Database is stopped. Start it before backing it up.');
    const describedBy = button.getAttribute('aria-describedby');
    expect(describedBy && document.getElementById(describedBy)?.textContent).toBe('This Database is stopped. Start it before backing it up.');
    await screen.findByText('Regional HA');
  });

  test('Back up runs the db_backup Operation after confirmation, reports a failure, and is disabled while a backup is in flight', async () => {
    stubFetch();
    const runOperation = vi.fn(async () => { throw new Error('Cloud SQL quota exceeded'); });
    const notify = vi.fn();
    const db = makeDbResource('db-1', 'orders-primary');
    renderPage(db, { workspace: { runOperation, notify } });

    fireEvent.click(await enabledButton('Back up orders-primary'));
    expect(runOperation).not.toHaveBeenCalled();
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Back up now' }));
    await waitFor(() => expect(runOperation).toHaveBeenCalledWith({ operationType: 'db_backup', ownership: 'managed', resourceId: 'db-1' }));
    await waitFor(() => expect(notify).toHaveBeenCalledWith({
      tone: 'danger', title: 'Could not back up Database orders-primary', description: 'Cloud SQL quota exceeded',
    }));

    cleanup();
    renderPage(db, {
      workspace: {
        operations: [{ id: 'op-b', resourceId: 'db-1', operationType: 'db_backup', status: 'running' } as never],
      },
    });
    const button = screen.getByRole('button', { name: 'Back up orders-primary' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.parentElement?.getAttribute('title')).toMatch(/A backup of this Database is in progress/);
    await screen.findByText('Regional HA');
  });

  test('the status pill follows lifecycle Operations, then live Cloud SQL state', async () => {
    stubFetch();
    const db = makeDbResource('db-1', 'orders-primary');
    renderPage(db, {
      workspace: { operations: [{ id: 'op-s', resourceId: 'db-1', operationType: 'db_stop', status: 'awaiting_confirmation' } as never] },
    });
    const waiting = within(screen.getByRole('banner')).getByText('Needs attention');
    expect(waiting.getAttribute('title')).toMatch(/Waiting for confirmation/);
    cleanup();
    renderPage(db, { workspace: { liveDatabaseStates: { 'db-1': { state: 'RUNNABLE', activationPolicy: 'NEVER' } } } });
    expect(within(screen.getByRole('banner')).getByText('Stopped')).toBeTruthy();
    await screen.findByText('Regional HA');
  });
});

describe('Database lifecycle controls and confirmations', () => {
  test('Start / Stop / Restart / Fail over appear once, on the Overview, with the same enabling rules', async () => {
    stubFetch({ details: { activationPolicy: 'NEVER', availabilityType: 'ZONAL', privateIp: null, directPrivateConnectionUrlTemplate: null, readOnly: true, instanceType: 'READ_REPLICA_INSTANCE', masterInstanceName: 'orders-primary' } });
    renderPage(makeDbResource('db-ro', 'replica-ro', 'external'), { environment: null, contextEnvironmentId: ENV_ID });
    await waitFor(() => expect(screen.getByText(/Read-only replica/i)).toBeTruthy());
    expect(screen.getAllByRole('button', { name: /^Start$/ })).toHaveLength(1);
    expect((screen.getByRole('button', { name: /^Start$/ }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole('button', { name: /^Stop$/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: /^Fail over$/ }) as HTMLButtonElement).disabled).toBe(true);
    // Not in the header menu as well.
    fireEvent.click(screen.getByRole('button', { name: 'More actions for replica-ro' }));
    expect(screen.queryByRole('menuitem', { name: /Stop|Start|Restart|Fail over/ })).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: 'Connections' }));
    await waitFor(() => expect(screen.getByText(/no private IP address is currently assigned/i)).toBeTruthy());
  });

  test('Start asks for a confirmation naming the instance and the billing that resumes, with a non-destructive confirm', async () => {
    stubFetch({ details: { activationPolicy: 'NEVER' } });
    const runOperation = vi.fn(async () => ({ id: 'op-start', status: 'queued' } as never));
    renderPage(makeDbResource('db-1', 'orders-primary'), { workspace: { runOperation } });
    const start = await screen.findByRole('button', { name: /^Start$/ });
    await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(start);
    expect(runOperation).not.toHaveBeenCalled();
    expect(screen.getByText('Starting orders-primary resumes billing for the instance: compute charges resume while it runs.')).toBeTruthy();
    const confirm = screen.getByRole('button', { name: 'Start instance' });
    expect(confirm.className).toContain('bg-primary');
    expect(confirm.className).not.toContain('bg-destructive/10');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('button', { name: 'Start instance' })).toBeNull();
    expect(runOperation).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /^Start$/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Start instance' }));
    await waitFor(() => expect(runOperation).toHaveBeenCalledWith({ operationType: 'db_start', ownership: 'managed', resourceId: 'db-1' }));
  });

  test('Stop needs the warning confirmation; an Operation awaiting typed confirmation opens the same confirmation form on the page', async () => {
    stubFetch();
    const runOperation = vi.fn(async () => ({ id: 'op-stop', status: 'awaiting_confirmation' } as never));
    const openActivity = vi.fn();
    renderPage(makeDbResource('db-1', 'orders-primary'), { workspace: { runOperation, openActivity } });
    const stop = await screen.findByRole('button', { name: /^Stop$/ });
    await waitFor(() => expect((stop as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(stop);
    expect(runOperation).not.toHaveBeenCalled();
    expect(screen.getByText(/Stopping this instance disconnects clients/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Stop instance' }));
    await waitFor(() => expect(runOperation).toHaveBeenCalledWith({ operationType: 'db_stop', ownership: 'managed', resourceId: 'db-1' }));
    await waitFor(() => expect(openActivity).toHaveBeenCalledWith({ itemId: 'operation:op-stop' }));

    // The provider records the focus; the page shows that item with its typed confirmation.
    cleanup();
    const confirmLiveItem = vi.fn(async () => {});
    const item = confirmationItem('op-stop', 'prod');
    renderPage(makeDbResource('db-1', 'orders-primary'), {
      workspace: {
        liveItems: [item], activeItems: [item], confirmLiveItem,
        activityFocus: { itemId: 'operation:op-stop', nonce: 1 },
      },
    });
    const focus = screen.getByRole('region', { name: 'Activity for this resource' });
    const input = within(focus).getByLabelText(/Type\s+prod\s+to confirm/);
    const confirm = within(focus).getByRole('button', { name: 'Stop database' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(input, { target: { value: 'pro' } });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(input, { target: { value: 'prod' } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(confirmLiveItem).toHaveBeenCalledWith(item, 'prod'));
    expect(routerPush).not.toHaveBeenCalled();
  });

  test('"View all activity" (no item) leads to the workspace Activity tab', async () => {
    stubFetch();
    renderPage(makeDbResource('db-1', 'orders-primary'), { workspace: { activityFocus: { nonce: 3 } } });
    await waitFor(() => expect(routerPush).toHaveBeenCalledWith(`/projects/${PROJECT.id}/environments/${ENV_ID}?tab=activity`));
    await screen.findByText('Regional HA');
  });
});

describe('Database Logs & Metrics', () => {
  test('metrics load lazily, switch windows, drop stale responses, and abort when leaving the tab', async () => {
    const metricsRequests: Array<{ url: string; signal?: AbortSignal | null }> = [];
    const pending1h = deferred<Response>();
    const pending6h = deferred<Response>();
    const pending7d = deferred<Response>();
    stubFetch({
      extra: (url, init) => {
        if (url.includes('/metrics?window=1h')) {
          metricsRequests.push({ url, signal: init?.signal });
          return metricsRequests.length === 1 ? pending1h.promise : Response.json(sampleMetrics('db-1', '1h', 0.31));
        }
        if (url.includes('/metrics?window=6h')) { metricsRequests.push({ url, signal: init?.signal }); return pending6h.promise; }
        if (url.includes('/metrics?window=24h')) { metricsRequests.push({ url, signal: init?.signal }); return Response.json(sampleMetrics('db-1', '24h', 0.85, { partialError: true })); }
        if (url.includes('/metrics?window=7d')) { metricsRequests.push({ url, signal: init?.signal }); return pending7d.promise; }
        return undefined;
      },
    });
    renderPage(makeDbResource('db-1', 'orders-primary'));
    await screen.findByText('Regional HA');
    expect(metricsRequests).toHaveLength(0);

    fireEvent.click(screen.getByRole('tab', { name: 'Logs & Metrics' }));
    await waitFor(() => expect(metricsRequests).toHaveLength(1));
    expect(metricsRequests[0].url).toContain('/api/databases/db-1/metrics?window=1h');
    expect(await screen.findByText('database system is ready')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /^6h$/ }));
    await waitFor(() => expect(metricsRequests).toHaveLength(2));
    expect(metricsRequests[0].signal?.aborted).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: /^24h$/ }));
    await waitFor(() => expect(screen.getByText('85.0%')).toBeTruthy());
    expect(metricsRequests[1].signal?.aborted).toBe(true);
    pending1h.resolve(Response.json(sampleMetrics('db-1', '1h', 0.12)));
    pending6h.resolve(Response.json(sampleMetrics('db-1', '6h', 0.44)));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(screen.getByText('85.0%')).toBeTruthy();
    expect(screen.queryByText('12.0%')).toBeNull();
    expect(screen.queryByText('44.0%')).toBeNull();

    const cpuSvg = screen.getByRole('img', { name: /CPU utilization sparkline/i });
    expect(cpuSvg.querySelectorAll('polyline')).toHaveLength(1);
    expect(cpuSvg.querySelectorAll('circle')).toHaveLength(1);
    expect(screen.getByText(/Replication inactive/i)).toBeTruthy();

    const before = metricsRequests.length;
    // The header Refresh is the one Refresh; it re-reads the metrics too.
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(metricsRequests.length).toBeGreaterThan(before));

    fireEvent.click(screen.getByRole('button', { name: /^7d$/ }));
    await waitFor(() => expect(metricsRequests.at(-1)?.url).toContain('/metrics?window=7d'));
    const inFlight = metricsRequests.at(-1)!;
    expect(inFlight.signal?.aborted).toBe(false);
    fireEvent.click(screen.getByRole('tab', { name: 'Overview' }));
    await waitFor(() => expect(inFlight.signal?.aborted).toBe(true));
  });

  test('a Cloud Monitoring permission error is explained', async () => {
    stubFetch({
      extra: url => url.includes('/metrics')
        ? Response.json({ error: 'Grant roles/monitoring.viewer to view Cloud SQL metrics.', code: 'PERMISSION_DENIED' }, { status: 403 })
        : undefined,
    });
    renderPage(makeDbResource('db-1', 'orders-primary'), { initialTab: 'observability' });
    await waitFor(() => {
      expect(screen.getByText(/Cloud Monitoring permission required/i)).toBeTruthy();
      expect(screen.getByText(/roles\/monitoring\.viewer/i)).toBeTruthy();
    });
  });
});

describe('Database management tabs (former Manage sheet)', () => {
  test('admin recovery banner, Backups PITR, external replicas and logical database create keep working', async () => {
    const fetchMock = stubFetch({
      mutations: [{
        id: 'mut-12345678-0000-4000-8000-000000000001',
        action: 'update_user_password',
        targetName: 'app_user',
        status: 'recovery_required',
        stage: 'recovery_required',
        recoveryCode: 'PASSWORD_REENTRY_REQUIRED',
        cleanupState: 'pending',
        secretRollout: 'not_applicable',
        createdAt: '2026-11-27T12:00:00.000Z',
        updatedAt: '2026-11-27T12:01:00.000Z',
      }],
      extra: url => {
        if (url.includes('/backups')) {
          return Response.json({ backups: [], liveBackups: [{ id: 'bkp-1', status: 'SUCCESSFUL', type: 'AUTOMATED', startTime: '2026-11-27T03:00:00.000Z', endTime: '2026-11-27T03:02:00.000Z' }] });
        }
        if (url.includes('/replicas')) {
          return Response.json({ primaryInstanceName: 'orders-primary', replicas: [{ name: 'orders-ro-ext', region: 'us-west1', tier: 'db-custom-1-3840', state: 'RUNNABLE', management: 'external', connectionName: `${PROJECT.projectId}:us-west1:orders-ro-ext` }] });
        }
        return undefined;
      },
    });
    renderPage(makeDbResource('db-1', 'orders-primary'));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Stop this change and unblock the database' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Check again' })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('tab', { name: 'Backups & restore' }));
    await waitFor(() => expect(screen.getByText(/Point in time \(UTC\)/i)).toBeTruthy());

    fireEvent.click(screen.getByRole('tab', { name: 'Connections' }));
    await waitFor(() => {
      expect(screen.getByText('orders-ro-ext')).toBeTruthy();
      expect(screen.getByText(/us-west1 · Existing in GCP/i)).toBeTruthy();
    });

    let postAttempt = 0;
    const postedBodies: unknown[] = [];
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/logical-databases') && init?.method === 'POST') {
        postAttempt++;
        postedBodies.push(JSON.parse(String(init.body)));
        if (postAttempt === 1) return Response.json({ error: 'Collation unsupported by instance.' }, { status: 400 });
        return Response.json({ name: 'analytics_eu', secretRollout: 'not_applicable', mutation: { id: 'mut-db-1', databaseId: 'db-1', kind: 'create_database', name: 'analytics_eu', status: 'succeeded', stage: 'complete', secretRollout: 'not_applicable' } }, { status: 201 });
      }
      if (url.includes('/logical-databases')) return Response.json({ databases: [{ name: 'postgres', charset: 'UTF8', collation: 'en_US.UTF8' }] });
      if (url.includes('/mutations')) return Response.json({ mutations: [] });
      if (url.includes('/users')) return Response.json({ users: [{ name: 'app_user', type: 'BUILT_IN' }] });
      if (url.includes('/replicas')) return Response.json({ primaryInstanceName: 'orders-primary', replicas: [] });
      if (url.includes('/details')) return Response.json(detailsBody());
      if (url.includes('/observe')) return Response.json(observationBody('orders-primary'));
      return Response.json({});
    });

    // Re-read the Connections tab so the new fetch mock serves the database list.
    fireEvent.click(screen.getByRole('tab', { name: 'Overview' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Connections' }));
    const databasesSection = within(document.getElementById('detail-section-databases')!);
    const dbName = await databasesSection.findByLabelText(/New database name/i) as HTMLInputElement;
    const charset = databasesSection.getByLabelText(/^Charset/i) as HTMLSelectElement;
    const collation = databasesSection.getByLabelText(/^Collation/i) as HTMLInputElement;
    fireEvent.change(dbName, { target: { value: 'analytics_eu' } });
    fireEvent.change(charset, { target: { value: 'UTF8' } });
    fireEvent.change(collation, { target: { value: 'C' } });
    fireEvent.click(screen.getByRole('button', { name: /Create database/i }));
    await waitFor(() => expect(screen.getByText(/Collation unsupported by instance/i)).toBeTruthy());
    expect(dbName.value).toBe('analytics_eu');
    expect(charset.value).toBe('UTF8');
    expect(collation.value).toBe('C');

    fireEvent.click(screen.getByRole('button', { name: /Create database/i }));
    await waitFor(() => expect(dbName.value).toBe(''));
    expect(postedBodies[1]).toEqual({ name: 'analytics_eu', charset: 'UTF8', collation: 'C' });
  });

  test('logical database delete in a Protected Environment needs the environment name typed', async () => {
    stubFetch({
      extra: url => url.includes('/logical-databases')
        ? Response.json({ databases: [{ name: 'postgres' }, { name: 'orders' }] })
        : undefined,
    });
    renderPage(makeDbResource('db-1', 'orders-primary'), { initialTab: 'databases' });
    // The old `databases` tab id opens the Databases section of Connections.
    expect(screen.getByRole('tab', { name: 'Connections' }).getAttribute('aria-selected')).toBe('true');
    const section = within(document.getElementById('detail-section-databases')!);
    const deleteButton = await section.findByRole('button', { name: 'Delete' });
    fireEvent.click(deleteButton);
    const submit = section.getAllByRole('button', { name: 'Delete' }).at(-1) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(section.getByLabelText('Type prod to confirm'), { target: { value: 'prod' } });
    expect(submit.disabled).toBe(false);
  });

  test('promoting an external read replica needs an explicit confirmation', async () => {
    stubFetch({ details: { readOnly: true, instanceType: 'READ_REPLICA_INSTANCE', masterInstanceName: 'orders-primary' } });
    const runOperation = vi.fn(async () => ({ id: 'op-p', status: 'awaiting_confirmation' } as never));
    renderPage(makeDbResource('db-ro', 'replica-ro', 'external'), { environment: null, contextEnvironmentId: ENV_ID, workspace: { runOperation }, initialTab: 'replicas' });
    fireEvent.click(await screen.findByRole('button', { name: /Promote replica to standalone/i }));
    expect(runOperation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Confirm promotion/i }));
    await waitFor(() => expect(runOperation).toHaveBeenCalledWith({ operationType: 'db_promote_replica', ownership: 'external', resourceId: 'db-ro' }));
  });

  test('same-project restore targets, cross-environment clone targets, and the Migrations "Run job" link', async () => {
    const runOperation = vi.fn(async () => ({ id: 'op-1', status: 'queued' } as never));
    stubFetch({
      details: { availabilityType: 'ZONAL', iamAuthEnabled: false },
      extra: url => {
        if (url.includes('/backups')) {
          return Response.json({ backups: [], liveBackups: [{ sourceOwnership: 'managed', sourceDatabaseId: 'db-prod-1', externalBackupId: '9001', sourceProjectId: PROJECT.projectId, sourceNativeName: 'orders-prod', status: 'SUCCESSFUL', type: 'AUTOMATED', endTime: '2026-11-27T03:02:00.000Z' }] });
        }
        if (url.includes('/api/environments/env-staging/databases')) {
          return Response.json([{ id: 'db-staging-1', organizationId: 'org-1', environmentId: 'env-staging', resourceType: 'database', name: 'orders-staging', computeDriver: null, consoleUrl: null, spec: {}, appliedSpec: {}, status: 'healthy', createdAt: '2026-11-27T00:00:00.000Z', updatedAt: '2026-11-27T01:00:00.000Z' }]);
        }
        if (url === '/api/cloud-targets') {
          return Response.json([
            { id: PROJECT.id, projectId: PROJECT.projectId, defaultRegion: 'us-central1', disconnectedAt: null },
            { id: 'target-2', projectId: 'soldeck-other-proj', defaultRegion: 'us-central1', disconnectedAt: null },
          ]);
        }
        if (url === '/api/applications') return Response.json([{ id: 'app-1' }, { id: 'app-2' }]);
        if (url === '/api/applications/app-1/environments') {
          return Response.json([
            { id: ENV_ID, name: 'prod', cloudTargetId: PROJECT.id },
            { id: 'env-staging', name: 'staging', cloudTargetId: PROJECT.id },
          ]);
        }
        if (url === '/api/applications/app-2/environments') return Response.json([{ id: 'env-other', name: 'dev', cloudTargetId: 'target-2' }]);
        return undefined;
      },
    });
    const prodDb = makeDbResource('db-prod-1', 'orders-prod');
    renderPage(prodDb, {
      workspace: {
        resources: [prodDb, makeJobResource('job-1', 'db-migrate')],
        environments: [
          { id: ENV_ID, organizationId: 'org-1', applicationId: 'app-1', cloudTargetId: PROJECT.id, name: 'prod', protectionTier: 'protected', applicationName: 'app', isDefault: true },
          { id: 'env-staging', organizationId: 'org-1', applicationId: 'app-1', cloudTargetId: PROJECT.id, name: 'staging', protectionTier: 'standard', applicationName: 'app', isDefault: false },
        ],
        runOperation,
      },
      initialTab: 'backups',
    });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /^Restore$/i })).toBeTruthy();
      expect(screen.getByLabelText(/^Target environment$/i)).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: /^Restore$/i }));
    const restoreSelect = (await screen.findByLabelText(/Restore destination/i)) as HTMLSelectElement;
    await waitFor(() => expect(Array.from(restoreSelect.options).some(opt => opt.value === 'db-staging-1')).toBe(true));
    fireEvent.change(restoreSelect, { target: { value: 'db-staging-1' } });
    fireEvent.click(screen.getByRole('button', { name: /Restore backup/i }));
    await waitFor(() => expect(runOperation).toHaveBeenCalledWith(expect.objectContaining({
      operationType: 'db_restore', targetEnvironmentId: 'env-staging', targetDatabaseId: 'db-staging-1',
    })));

    runOperation.mockClear();
    const cloneEnvSelect = screen.getByLabelText(/^Target environment$/i) as HTMLSelectElement;
    await waitFor(() => expect(Array.from(cloneEnvSelect.options).some(opt => opt.value === 'env-other')).toBe(true));
    fireEvent.change(cloneEnvSelect, { target: { value: 'env-other' } });
    fireEvent.change(screen.getByLabelText(/New Cloud SQL instance name/i), { target: { value: 'orders-dev-clone' } });
    fireEvent.click(screen.getByRole('button', { name: /Clone instance/i }));
    await waitFor(() => expect(runOperation).toHaveBeenCalledWith(expect.objectContaining({
      operationType: 'db_clone', sourceOwnership: 'managed', sourceDatabaseId: 'db-prod-1', targetEnvironmentId: 'env-other', targetInstanceName: 'orders-dev-clone',
    })));

    fireEvent.click(screen.getByRole('tab', { name: 'Connections' }));
    const runJob = await screen.findByRole('link', { name: /Run job/i });
    expect(runJob.getAttribute('href')).toBe('/jobs/managed/job-1?action=run');
  });

  test('backups deleted in GCP, or unconfirmed while Cloud SQL is unreadable, never offer Restore', async () => {
    const recorded = {
      id: 'rec-gone', organizationId: 'org-1', ownership: 'managed', databaseId: 'db-prod-1', databaseName: 'orders-prod',
      sourceProjectId: PROJECT.projectId, cloudTargetId: PROJECT.id, environmentId: ENV_ID, operationId: 'op-b',
      externalBackupId: '8001', status: 'succeeded', sizeBytes: 1, createdAt: '2026-11-26T03:00:00.000Z', completedAt: '2026-11-26T03:01:00.000Z',
    };
    const live = { sourceOwnership: 'managed', sourceDatabaseId: 'db-prod-1', externalBackupId: '9001', sourceProjectId: PROJECT.projectId, sourceNativeName: 'orders-prod', status: 'SUCCESSFUL', type: 'AUTOMATED', endTime: '2026-11-27T03:02:00.000Z' };
    for (const scenario of ['loaded', 'unavailable'] as const) {
      cleanup();
      stubFetch({
        extra: url => url.includes('/backups')
          ? Response.json(scenario === 'loaded'
            ? { backups: [recorded], liveBackups: [live] }
            : { backups: [recorded], liveBackups: [], liveBackupsError: 'Live Cloud SQL backups could not be loaded right now, so this list may be out of date.' })
          : undefined,
      });
      const prodDb = makeDbResource('db-prod-1', 'orders-prod');
      renderPage(prodDb, { workspace: { resources: [prodDb] }, initialTab: 'backups' });
      const row = (await screen.findByText('8001')).closest('li')!;
      if (scenario === 'loaded') {
        expect(row.textContent).toContain('No longer in Cloud SQL');
        // Only the live backup can be restored.
        await waitFor(() => expect(screen.getAllByRole('button', { name: /^Restore$/i })).toHaveLength(1));
        expect(screen.getByText('9001').closest('li')!.textContent).toContain('Restore');
      } else {
        expect(row.textContent).toContain('Not confirmed in Cloud SQL');
        expect(screen.getByText(/may be out of date/i)).toBeTruthy();
        expect(screen.queryByRole('button', { name: /^Restore$/i })).toBeNull();
      }
      expect(row.textContent).not.toContain('Restore');
    }
  });

  test('Delete appears only on on-demand rows, needs the backup ID typed, and the list drops the deleted backup', async () => {
    const live = (externalBackupId: string, type: string, endTime: string) => ({
      sourceOwnership: 'managed', sourceDatabaseId: 'db-prod-1', externalBackupId, sourceProjectId: PROJECT.projectId,
      sourceNativeName: 'orders-prod', status: 'SUCCESSFUL', type, endTime,
    });
    const recordedGone = {
      id: 'rec-gone', organizationId: 'org-1', ownership: 'managed', databaseId: 'db-prod-1', databaseName: 'orders-prod',
      sourceProjectId: PROJECT.projectId, cloudTargetId: PROJECT.id, environmentId: ENV_ID, operationId: 'op-b',
      externalBackupId: '9103', status: 'succeeded', sizeBytes: 1, createdAt: '2026-11-26T03:00:00.000Z', completedAt: '2026-11-26T03:01:00.000Z',
    };
    let deleted = false;
    stubFetch({
      extra: url => url.includes('/backups')
        ? Response.json({
          backups: [recordedGone],
          liveBackups: [
            ...(deleted ? [] : [live('9101', 'ON_DEMAND', '2026-11-27T05:00:00.000Z')]),
            live('9102', 'AUTOMATED', '2026-11-27T03:00:00.000Z'),
            live('9104', 'UNKNOWN', '2026-11-27T02:00:00.000Z'),
            live('9105', '', '2026-11-27T01:00:00.000Z'),
          ],
        })
        : undefined,
    });
    const runOperation = vi.fn(async () => {
      deleted = true;
      return { id: 'op-del', status: 'queued' } as never;
    });
    const prodDb = makeDbResource('db-prod-1', 'orders-prod');
    renderPage(prodDb, { workspace: { resources: [prodDb], runOperation }, initialTab: 'backups' });

    await screen.findByText('9101');
    const deleteButtons = screen.getAllByRole('button', { name: /^Delete backup \d+$/ });
    expect(deleteButtons.map(button => button.getAttribute('aria-label'))).toEqual(['Delete backup 9101']);
    for (const id of ['9102', '9103', '9104', '9105']) {
      const buttons = Array.from(screen.getByText(id).closest('li')!.querySelectorAll('button'));
      expect(buttons.map(button => button.textContent)).not.toContain('Delete');
    }
    expect(screen.getByText('9101').closest('li')!.textContent).toContain('On-demand');
    expect(screen.getByText('9102').closest('li')!.textContent).toContain('Automated');
    for (const id of ['9104', '9105']) {
      const text = screen.getByText(id).closest('li')!.textContent ?? '';
      expect(text).toContain('Unknown type');
      expect(text).not.toContain('On-demand');
    }

    fireEvent.click(deleteButtons[0]);
    const submit = screen.getByRole('button', { name: /^Delete backup$/ }) as HTMLButtonElement;
    expect(screen.getByText(/permanently removes it from Cloud SQL/)).toBeTruthy();
    expect(submit.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Backup ID confirmation'), { target: { value: '9102' } });
    expect(submit.disabled).toBe(true);
    fireEvent.click(submit);
    expect(runOperation).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Backup ID confirmation'), { target: { value: '9101' } });
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(runOperation).toHaveBeenCalledWith(expect.objectContaining({
      operationType: 'db_backup_delete', ownership: 'managed', resourceId: 'db-prod-1',
      externalBackupId: '9101', confirmation: '9101',
    })));
    expect((runOperation.mock.calls[0] as unknown[])[0]).not.toHaveProperty('backupType');
    await waitFor(() => expect(screen.queryByText('9101')).toBeNull());
    expect(screen.queryByLabelText('Backup ID confirmation')).toBeNull();
    expect(screen.getByText('9102')).toBeTruthy();
  });

  test('a backup delete in a Protected Environment opens the typed Environment confirmation', async () => {
    stubFetch({
      extra: url => url.includes('/backups')
        ? Response.json({ backups: [], liveBackups: [{
          sourceOwnership: 'managed', sourceDatabaseId: 'db-prod-1', externalBackupId: '9201', sourceProjectId: PROJECT.projectId,
          sourceNativeName: 'orders-prod', status: 'SUCCESSFUL', type: 'ON_DEMAND', endTime: '2026-11-27T05:00:00.000Z',
        }] })
        : undefined,
    });
    const runOperation = vi.fn(async () => ({ id: 'op-del-p', status: 'awaiting_confirmation' } as never));
    const openActivity = vi.fn();
    const prodDb = makeDbResource('db-prod-1', 'orders-prod');
    renderPage(prodDb, { workspace: { resources: [prodDb], runOperation, openActivity }, initialTab: 'backups' });
    fireEvent.click(await screen.findByRole('button', { name: 'Delete backup 9201' }));
    fireEvent.change(screen.getByLabelText('Backup ID confirmation'), { target: { value: '9201' } });
    fireEvent.click(screen.getByRole('button', { name: /^Delete backup$/ }));
    await waitFor(() => expect(openActivity).toHaveBeenCalledWith({ itemId: 'operation:op-del-p' }));
  });
});

describe('Database roles and Settings', () => {
  test('recovery controls are offered to whoever opens the page (no Soldeck role)', async () => {
    const mutation = {
      id: 'mut-1', action: 'update_user_password', targetName: 'app_user', status: 'recovery_required', stage: 'recovery_required',
      recoveryCode: 'SQL_SUBMISSION_UNKNOWN', secretRollout: 'not_applicable', createdAt: '2026-11-27T12:00:00.000Z', updatedAt: '2026-11-27T12:01:00.000Z',
    };
    stubFetch({ mutations: [mutation] });
    renderPage(makeDbResource('db-1', 'orders-primary'));
    const check = await screen.findByRole('button', { name: 'Check again' });
    expect(check.getAttribute('aria-disabled')).not.toBe('true');
    expect((check as HTMLButtonElement).disabled).toBe(false);
  });

  test('Edit configuration and Delete keep the row menu rules: Managed only, disabled while busy or locked', async () => {
    stubFetch();
    const openForm = vi.fn();
    const askRemove = vi.fn();
    const db = makeDbResource('db-1', 'orders-primary');
    renderPage(db, { workspace: { openForm, askRemove } });
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    fireEvent.click(await enabledButton(/Edit configuration/));
    expect(openForm).toHaveBeenCalledWith('database', db);
    const panel = screen.getByRole('tabpanel');
    const heading = within(panel).getByRole('heading', { name: 'Danger zone' });
    expect(heading).toBeTruthy();
    fireEvent.click(within(panel).getByRole('button', { name: /Delete database/ }));
    expect(askRemove).toHaveBeenCalledWith(db);

    cleanup();
    renderPage(db, { workspace: { locked: true, lockReason: 'A change to your GCP resources is waiting for your approval.' }, initialTab: 'settings' });
    expect((screen.getByRole('button', { name: /Edit configuration/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: /Delete database/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getAllByText('A change to your GCP resources is waiting for your approval.').length).toBeGreaterThan(0);

    cleanup();
    const busy = makeDbResource('db-1', 'orders-primary', 'managed', { busy: true });
    renderPage(busy, { initialTab: 'settings' });
    expect((screen.getByRole('button', { name: /Delete database/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getAllByText('A change to this Database is in progress.').length).toBeGreaterThan(0);

    cleanup();
    renderPage(makeDbResource('db-1', 'orders-primary', 'managed', { adopted: true }), { initialTab: 'settings' });
    expect(screen.queryByRole('button', { name: /Edit configuration/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Delete database/ })).toBeNull();
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Settings' })).toBeTruthy());
  });

  test('without the GCP permissions, Back up, Edit configuration and Delete database are disabled with the exact reason', async () => {
    const missing = ['cloudsql.backupRuns.create', 'cloudsql.instances.update', 'cloudsql.instances.delete'];
    stubFetch({ extra: url => accessAnswer(url, ALL_CHECKED_PERMISSIONS.filter(permission => !missing.includes(permission))) });
    const openForm = vi.fn();
    const askRemove = vi.fn();
    const runOperation = vi.fn();
    renderPage(makeDbResource('db-1', 'orders-primary'), {
      workspace: { openForm, askRemove, runOperation }, initialTab: 'settings',
    });
    await waitFor(() => expect((screen.getByRole('button', { name: /Edit configuration/ }) as HTMLButtonElement).disabled).toBe(true));
    const edit = screen.getByRole('button', { name: /Edit configuration/ }) as HTMLButtonElement;
    const remove = screen.getByRole('button', { name: /Delete database/ }) as HTMLButtonElement;
    expect(remove.disabled).toBe(true);
    expect(screen.getAllByText("Your Google account doesn't have cloudsql.instances.update in Test Project.").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Your Google account doesn't have cloudsql.instances.delete in Test Project.").length).toBeGreaterThan(0);
    const backup = screen.getByRole('button', { name: 'Back up orders-primary' });
    expect(backup.closest('[title]')?.getAttribute('title'))
      .toBe("Your Google account doesn't have cloudsql.backupRuns.create in Test Project.");
    fireEvent.click(edit);
    fireEvent.click(remove);
    fireEvent.click(backup);
    expect(openForm).not.toHaveBeenCalled();
    expect(askRemove).not.toHaveBeenCalled();
    expect(screen.queryByText(/Back up orders-primary now\?/)).toBeNull();
    expect(runOperation).not.toHaveBeenCalled();
  });

  test('when Soldeck could not check the Google account, Back up, Edit configuration and Delete database stay enabled', async () => {
    stubFetch({ extra: url => url.includes('/access') ? Response.json({ error: 'Google Cloud could not be reached.' }, { status: 502 }) : undefined });
    renderPage(makeDbResource('db-1', 'orders-primary'), { initialTab: 'settings' });
    await waitFor(() => expect((screen.getByRole('button', { name: /Edit configuration/ }) as HTMLButtonElement).disabled).toBe(false));
    expect((screen.getByRole('button', { name: /Delete database/ }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByRole('button', { name: 'Back up orders-primary' }).getAttribute('aria-disabled')).not.toBe('true');
    expect(screen.queryByText(/Your Google account doesn't have/)).toBeNull();
  });
});

describe('databaseMetricLevel & metric tiles (L14)', () => {
  const metricSeries = (key: DatabaseMetricSeries['key'], current: number | null, extra: Partial<DatabaseMetricSeries> = {}): DatabaseMetricSeries => ({
    key, unit: key === 'connections' ? 'count' : key === 'replicationLag' ? 'seconds' : 'ratio', status: 'ok',
    points: current === null ? [] : [{ timestamp: '2026-12-05T10:00:00.000Z', value: current }],
    current, currentAt: '2026-12-05T10:00:00.000Z', min: current, avg: current, max: current, ...extra,
  });

  test('uses the named thresholds, inclusive at each limit', () => {
    for (const key of ['cpu', 'memory', 'disk'] as const) {
      const { warning, critical } = DATABASE_METRIC_THRESHOLDS[key];
      expect(warning).toBeLessThan(critical);
      expect(databaseMetricLevel(metricSeries(key, warning - 0.01)).level).toBe('normal');
      expect(databaseMetricLevel(metricSeries(key, warning))).toMatchObject({ level: 'warning', tone: 'warning', label: 'High' });
      expect(databaseMetricLevel(metricSeries(key, critical))).toMatchObject({ level: 'critical', tone: 'danger', label: 'Very high' });
    }
  });

  test('gives disk its own advice', () => {
    expect(databaseMetricLevel(metricSeries('disk', 0.97)).hint).toBe('97.0% in use. Add storage before the disk fills up.');
    expect(databaseMetricLevel(metricSeries('cpu', 0.97)).hint).toBe('97.0% in use. Consider a larger instance size.');
  });

  test('never flags other metrics or missing data', () => {
    expect(databaseMetricLevel(metricSeries('connections', 5000)).level).toBe('normal');
    expect(databaseMetricLevel(metricSeries('replicationLag', 999)).level).toBe('normal');
    expect(databaseMetricLevel(metricSeries('cpu', null)).level).toBe('normal');
    expect(databaseMetricLevel(metricSeries('cpu', 0.99, { status: 'error' })).level).toBe('normal');
  });

  test('shows High and Very high on the tiles that need it', async () => {
    const response: DatabaseMetricsResponse = {
      databaseId: 'db-1', window: '1h', startTime: '2026-12-05T09:00:00.000Z', endTime: '2026-12-05T10:00:00.000Z',
      alignmentPeriodSeconds: 60, fetchedAt: '2026-12-05T10:00:00.000Z',
      series: [metricSeries('cpu', 0.4), metricSeries('memory', 0.9), metricSeries('disk', 0.93), metricSeries('connections', 12)],
    };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(response)));
    render(<DatabaseMetricsPanel databaseId="db-1" />);
    await waitFor(() => expect(document.querySelector('[data-metric="disk"]')).toBeTruthy());
    const tile = (key: string) => document.querySelector(`[data-metric="${key}"]`) as HTMLElement;
    expect(tile('cpu').dataset.metricLevel).toBe('normal');
    expect(tile('memory').dataset.metricLevel).toBe('warning');
    expect(tile('disk').dataset.metricLevel).toBe('critical');
    expect(screen.getByText('High')).toBeTruthy();
    expect(screen.getByText('Very high')).toBeTruthy();
    expect(tile('cpu').textContent).not.toMatch(/High/);
  });
});
