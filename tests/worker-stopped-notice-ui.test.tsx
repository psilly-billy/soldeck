// @vitest-environment jsdom
/**
 * While the background worker is not running (GET /api/health reports it `stale` or `missing`),
 * every page says so and how to start it again, and in-progress items say they wait for the worker
 * instead of spinning. All of it comes from the app shell's one health read.
 */
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { liveItemFromOperation } from '../apps/web/src/components/workspace/model';

const { useWorkspaceMock } = vi.hoisted(() => ({ useWorkspaceMock: vi.fn() }));
vi.mock('@/components/workspace/workspace-context', () => ({ useWorkspace: useWorkspaceMock }));
vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({ useWorkspace: useWorkspaceMock }));
vi.mock('next/navigation', () => ({ usePathname: () => '/' }));

import { AppShell } from '../apps/web/src/components/app-shell';
import { HealthStatus } from '../apps/web/src/components/health-status';
import { LiveActivityBar } from '../apps/web/src/components/workspace/live-activity';
import { HEALTH_POLL_INTERVAL_MS, useReportWorkerStatus, WorkerProgress, type WorkerStatus } from '../apps/web/src/components/worker-status';
import { InspectorBody } from '../apps/web/src/components/activity/inspector';
import { useWorkspaceData } from '../apps/web/src/components/workspace/use-workspace-data';
import type { CloudTarget } from '../packages/core/src/index';
import { makeStatus } from '../apps/web/src/lib/status';
import type { InspectorView } from '../apps/web/src/lib/inspector-model';

/** A page that polls anyway (the workspace) and hands on the worker's status from its poll. */
function PollingPage({ worker }: { worker: WorkerStatus | undefined }) {
  useReportWorkerStatus(worker);
  return <main>Workspace</main>;
}

type Operation = import('../packages/core/src/operations').OperationRecord;
type WorkerState = 'fresh' | 'stale' | 'missing' | 'unknown';

/** The body GET /api/health answers (apps/web/src/health-api.ts): 503 unless everything is ready. */
function health(worker: WorkerState): Response {
  return Response.json({
    status: worker === 'fresh' ? 'ready' : 'not_ready',
    database: { status: 'up' },
    schema: { status: 'current', expectedVersion: 62, actualVersion: 62 },
    worker: { status: worker, freshnessThresholdSeconds: 60 },
    authentication: { status: 'configured' },
    provisioning: { status: 'configured' },
  }, { status: worker === 'fresh' ? 200 : 503 });
}

function stubFetch(worker: () => WorkerState) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url === '/api/health') return health(worker());
    if (url === '/api/auth/session') return Response.json({ signedIn: true, actor: 'ada@example.com' });
    return Response.json({});
  }));
  return { healthCalls: () => calls.filter(url => url === '/api/health').length };
}

const running = liveItemFromOperation({
  id: '00000000-0000-4000-8000-0000000000a1', organizationId: 'org-1', operationType: 'db_restore', ownership: 'managed',
  resourceId: 'db-1', resourceName: 'orders-db', cloudTargetId: 'ct-1', applicationId: 'app-1', environmentId: 'env-1',
  targetEnvironmentName: 'production', status: 'running', previewSummary: 'Restore backup b-1 over orders-db',
  parameters: {}, logs: [], exitCode: null, result: null, errorMessage: null, confirmedAt: null,
  createdAt: '2026-12-03T11:00:00.000Z', completedAt: null,
} as unknown as Operation, 'production');

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  useWorkspaceMock.mockReturnValue({
    liveItems: [running], activeItems: [running], openActivity: vi.fn(), changes: [], scope: 'environment',
    target: { id: 'ct-1' }, environment: { id: 'env-1', name: 'production', protectionTier: 'standard' }, refresh: vi.fn(),
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('the worker is not running', () => {
  it.each(['stale', 'missing'] as const)('every page shows a notice that says what it means and how to start it (%s)', async worker => {
    stubFetch(() => worker);
    render(<AppShell><main>Body</main></AppShell>);
    const notice = await screen.findByRole('alert', { name: /background worker/i });
    expect(notice.textContent).toMatch(/nothing moves until it runs again/);
    expect(notice.textContent).toContain('pnpm start');
    expect(notice.querySelector('a[href="/status"]')).toBeTruthy();
    // A worker left open from before an update counts as stale (its heartbeats carry the old schema version).
    if (worker === 'stale') expect(notice.textContent).toMatch(/from before an update of Soldeck.*stop it with Ctrl\+C first/);
    else expect(notice.textContent).not.toMatch(/before an update/);
  });

  it('shows no notice while the worker runs, or while its state is not known', async () => {
    for (const worker of ['fresh', 'unknown'] as const) {
      const { healthCalls } = stubFetch(() => worker);
      const { unmount } = render(<AppShell><main>Body</main></AppShell>);
      await waitFor(() => expect(healthCalls()).toBe(1));
      await act(async () => {});
      expect(screen.queryByRole('alert', { name: /background worker/i })).toBeNull();
      unmount();
    }
  });

  it('an in-progress item says it waits for the worker and stops spinning', async () => {
    stubFetch(() => 'stale');
    const { container } = render(<AppShell><LiveActivityBar /></AppShell>);
    expect(await screen.findByText(/Running: waiting for the worker/)).toBeTruthy();
    expect(screen.getByText(/this stays here until you start it again with pnpm start/)).toBeTruthy();
    expect(container.querySelector('section[aria-label="Live activity"] .animate-spin')).toBeNull();
  });

  it('the same item spins and says nothing about the worker while it runs', async () => {
    const { healthCalls } = stubFetch(() => 'fresh');
    const { container } = render(<AppShell><LiveActivityBar /></AppShell>);
    await waitFor(() => expect(healthCalls()).toBe(1));
    await act(async () => {});
    expect(screen.queryByText(/waiting for the worker/)).toBeNull();
    expect(container.querySelector('section[aria-label="Live activity"] .animate-spin')).toBeTruthy();
  });

  it('the notice goes away by itself once the worker reports in, from the one shared read', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let worker: WorkerState = 'stale';
    const { healthCalls } = stubFetch(() => worker);
    // The System health page inside the shell uses the shell's read: one request, not two.
    render(<AppShell><HealthStatus /></AppShell>);
    expect(await screen.findByRole('alert', { name: /background worker/i })).toBeTruthy();
    expect(healthCalls()).toBe(1);
    worker = 'fresh';
    await act(async () => { await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS); });
    await waitFor(() => expect(screen.queryByRole('alert', { name: /background worker/i })).toBeNull());
    expect(healthCalls()).toBe(2);
  });

  it('a page that polls anyway brings the status with its poll: no 30-second health read while it is open', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { healthCalls } = stubFetch(() => 'fresh');
    const { rerender } = render(<AppShell><PollingPage worker="fresh" /></AppShell>);
    await waitFor(() => expect(healthCalls()).toBe(1));
    await act(async () => { await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS * 3); });
    expect(healthCalls()).toBe(1);
    // The workspace poll sees the worker stop: the notice shows at once, still with no health read.
    rerender(<AppShell><PollingPage worker="stale" /></AppShell>);
    expect(await screen.findByRole('alert', { name: /background worker/i })).toBeTruthy();
    expect(healthCalls()).toBe(1);
    // Leaving that page hands the read back to the shell, which reads at once (no 30-second wait).
    rerender(<AppShell><main>Elsewhere</main></AppShell>);
    await waitFor(() => expect(healthCalls()).toBe(2));
    await waitFor(() => expect(screen.queryByRole('alert', { name: /background worker/i })).toBeNull());
    await act(async () => { await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS); });
    expect(healthCalls()).toBe(3);
  });

  it("leaving a polling page never shows the shell's old read: no false alarm once the worker runs again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let now: WorkerState = 'stale'; // the shell's first read lands before the worker's first heartbeat
    const { healthCalls } = stubFetch(() => now);
    const { rerender } = render(<AppShell><PollingPage worker={undefined} /></AppShell>);
    await waitFor(() => expect(healthCalls()).toBe(1));
    now = 'fresh';
    rerender(<AppShell><PollingPage worker="fresh" /></AppShell>);
    await waitFor(() => expect(screen.queryByRole('alert', { name: /background worker/i })).toBeNull());
    // An hour on the workspace: the shell makes no read of its own.
    await act(async () => { await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS * 120); });
    expect(healthCalls()).toBe(1);
    rerender(<AppShell><main>Elsewhere</main></AppShell>);
    await act(async () => {});
    expect(screen.queryByRole('alert', { name: /background worker/i })).toBeNull();
    await waitFor(() => expect(healthCalls()).toBe(2));
    await act(async () => {});
    expect(screen.queryByRole('alert', { name: /background worker/i })).toBeNull();
  });

  it('leaving a polling page keeps the notice while the worker is still stopped', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let now: WorkerState = 'fresh';
    const { healthCalls } = stubFetch(() => now);
    const { rerender } = render(<AppShell><PollingPage worker="fresh" /></AppShell>);
    await waitFor(() => expect(healthCalls()).toBe(1));
    now = 'stale';
    rerender(<AppShell><PollingPage worker="stale" /></AppShell>);
    expect(await screen.findByRole('alert', { name: /background worker/i })).toBeTruthy();
    rerender(<AppShell><main>Elsewhere</main></AppShell>);
    await act(async () => {});
    expect(screen.queryByRole('alert', { name: /background worker/i })).not.toBeNull();
    await waitFor(() => expect(healthCalls()).toBe(2));
    await act(async () => {});
    expect(screen.queryByRole('alert', { name: /background worker/i })).not.toBeNull();
  });

  it('a workspace whose poll fails stops reporting the status it read before', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let pollWorks = true;
    const calls: string[] = [];
    // The workspace answer as apps/web/src/workspace-snapshot-api.ts sends it (every section), then a 500.
    const wire = {
      managed: [], changes: [], changesInFlight: [], ownershipChanges: [], teardowns: [],
      deployments: { deployments: [], nextCursor: null, sources: {} }, deploymentsInFlight: [],
      operations: [], operationsInFlight: [], worker: { status: 'fresh' }, digests: {},
    };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url === '/api/health') return health('stale');
      if (url.endsWith('/workspace')) {
        return pollWorks ? Response.json(wire) : Response.json({ error: 'A section failed.' }, { status: 500 });
      }
      if (url === '/api/auth/session') return Response.json({ signedIn: true, actor: 'ada@example.com' });
      return Response.json({});
    }));
    const healthCalls = () => calls.filter(url => url === '/api/health').length;
    function Workspace() {
      useWorkspaceData({ target: { id: 'ct-1' } as CloudTarget, base: '/api/environments/env-1', targetPath: '/projects/ct-1',
        initialExternalResources: [], initialAuditEntries: [], wantsArchitecture: false });
      return <main>Workspace</main>;
    }
    render(<AppShell><Workspace /></AppShell>);
    // The poll's "fresh" outranks the shell's first read.
    await waitFor(() => expect(calls.some(url => url.endsWith('/workspace'))).toBe(true));
    await waitFor(() => expect(screen.queryByRole('alert', { name: /background worker/i })).toBeNull());
    const before = healthCalls();
    pollWorks = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS); });
    // The failed poll hands the read back to the shell, which now sees the stopped worker.
    await waitFor(() => expect(healthCalls()).toBeGreaterThan(before));
    expect(await screen.findByRole('alert', { name: /background worker/i })).toBeTruthy();
  });

  it('a page whose poll stops bringing a status hands the read back to the shell at once', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let now: WorkerState = 'fresh';
    const { healthCalls } = stubFetch(() => now);
    const { rerender } = render(<AppShell><PollingPage worker="fresh" /></AppShell>);
    await waitFor(() => expect(healthCalls()).toBe(1));
    now = 'stale';
    // The workspace poll fails from now on (use-workspace-data reports no status then).
    rerender(<AppShell><PollingPage worker={undefined} /></AppShell>);
    await waitFor(() => expect(healthCalls()).toBe(2));
    expect(await screen.findByRole('alert', { name: /background worker/i })).toBeTruthy();
  });

  describe('the other steps the worker carries out say they wait for it too', () => {
    /** An Operation the inspector shows while it runs. */
    const inspected = {
      kind: 'operation', title: 'Restore orders-db', actor: null, startedBy: null, occurredAt: null, completedAt: null,
      status: makeStatus('updating', 'Restoring the backup.'), summary: null, failure: null, nextAction: null, links: [],
      technical: { facts: [], data: [], logs: [] },
    } as unknown as InspectorView;

    it.each(['stale', 'fresh'] as const)('a preview or import step (claim, adoption) and the inspector (worker %s)', async worker => {
      const { healthCalls } = stubFetch(() => worker);
      const { container } = render(<AppShell>
        <div data-testid="step"><WorkerProgress label="Importing the approved service…" /></div>
        <InspectorBody view={inspected} />
      </AppShell>);
      await waitFor(() => expect(healthCalls()).toBe(1));
      await act(async () => {});
      const step = screen.getByTestId('step');
      if (worker === 'stale') {
        expect(step.textContent).toBe('Importing the approved service: waiting for the worker');
        expect(step.querySelector('.animate-spin')).toBeNull();
        expect(screen.getByText('Updating: waiting for the worker')).toBeTruthy();
        expect(container.querySelector('[data-status-state="updating"]')?.getAttribute('class')).toMatch(/warning/);
      } else {
        expect(step.textContent).toBe('Importing the approved service…');
        expect(step.querySelector('.animate-spin')).toBeTruthy();
        expect(screen.queryByText(/waiting for the worker/)).toBeNull();
      }
    });
  });
});
