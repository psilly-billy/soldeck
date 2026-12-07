// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://soldeck.example"}

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CloudTarget, DiscoveryRun, Environment } from '../packages/core/src';
import { WorkspaceProvider, useWorkspace } from '../apps/web/src/components/workspace/workspace-context';

const target: CloudTarget = {
  id: '11111111-1111-4111-8111-111111111111',
  organizationId: '00000000-0000-4000-8000-000000000001',
  displayName: 'Sandbox',
  projectId: 'soldeck-sandbox',
  defaultRegion: 'us-central1',
  status: 'healthy',
  diagnostics: [],
};

const environment: Environment = {
  id: '22222222-2222-4222-8222-222222222222',
  organizationId: target.organizationId,
  applicationId: '44444444-4444-4444-8444-444444444444',
  cloudTargetId: target.id,
  name: 'sandbox',
  protectionTier: 'standard',
};

const discoveryId = '33333333-3333-4333-8333-333333333333';
const discoverPath = `/api/cloud-targets/${target.id}/discover`;
const statusPath = `${discoverPath}/${discoveryId}`;

function makeRun(
  inventory: Partial<DiscoveryRun['inventory']>,
  architecture: Partial<DiscoveryRun['architecture']>,
  id = discoveryId,
): DiscoveryRun {
  return {
    discoveryId: id,
    cloudTargetId: target.id,
    requestedAt: '2026-12-02T10:00:00.000Z',
    inventory: {
      status: 'queued',
      startedAt: null,
      completedAt: null,
      errorMessage: null,
      coverage: [],
      ...inventory,
    },
    architecture: {
      status: 'queued',
      startedAt: null,
      completedAt: null,
      errorMessage: null,
      ...architecture,
    },
  };
}

function Harness() {
  const { syncing, sync, toasts } = useWorkspace();
  return (
    <div>
      <button type="button" disabled={syncing} onClick={() => void sync()}>
        {syncing ? 'Syncing' : 'Sync'}
      </button>
      <ul aria-label="Toasts">
        {toasts.map(toast => (
          <li key={toast.id} data-tone={toast.tone}>
            <strong>{toast.title}</strong>
            {toast.description && <span>{toast.description}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

function setupWorkspaceFetch(options: {
  onStatus: (call: number) => Response;
  onInventory?: (call: number) => Response;
  postResponse?: () => Response;
}) {
  let statusCalls = 0;
  let inventoryCalls = 0;
  const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url === discoverPath && method === 'POST') {
      return options.postResponse
        ? options.postResponse()
        : Response.json({ discoveryId, cloudTargetId: target.id, status: 'queued' }, { status: 202 });
    }
    if (url === statusPath && method === 'GET') {
      return options.onStatus(++statusCalls);
    }
    if (url.startsWith('/api/external-resources')) {
      inventoryCalls++;
      return options.onInventory
        ? options.onInventory(inventoryCalls)
        : Response.json({
          resources: [],
          architecture: { projectId: target.projectId, discoveredAt: '2026-12-02T09:00:00.000Z', nodes: [], edges: [], coverage: [] },
          cloudTargets: [{ ...target, lastDiscoveredAt: '2026-12-02T09:00:00.000Z' }],
        });
    }
    if (url === '/api/auth/session') return Response.json({ actor: { role: 'admin' } });
    if (url.includes('/resources')) return Response.json({ resources: [] });
    if (url.includes('/changes')) return Response.json({ changes: [] });
    if (url.includes('/deployments')) return Response.json({ deployments: [], sources: [], protectionNames: {} });
    if (url.includes('/teardowns')) return Response.json({ teardowns: [] });
    if (url.includes('/operations')) return Response.json({ operations: [] });
    if (url.includes('/audits')) return Response.json({ reports: [] });
    if (url.includes('/audit')) return Response.json({ entries: [] });
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, getStatusCalls: () => statusCalls };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('WorkspaceProvider discoveryId-based sync', () => {
  it('waits for inventory when architecture succeeds first, and ignores unrelated timestamp changes', async () => {
    vi.useFakeTimers();
    const { getStatusCalls } = setupWorkspaceFetch({
      onInventory: call => Response.json({
        resources: [],
        // Unrelated concurrent discovery mutates timestamps while our run is still active.
        architecture: {
          projectId: target.projectId,
          discoveredAt: `2026-12-02T10:0${call}:00.000Z`,
          nodes: [],
          edges: [],
          coverage: [],
        },
        cloudTargets: [{ ...target, lastDiscoveredAt: `2026-12-02T10:0${call}:00.000Z` }],
      }),
      onStatus: call => {
        if (call === 1) return Response.json(makeRun({ status: 'running' }, { status: 'succeeded' }));
        return Response.json(makeRun({ status: 'succeeded' }, { status: 'succeeded' }));
      },
    });

    render(
      <WorkspaceProvider target={target} environment={environment} initialExternalResources={[]} initialAuditEntries={[]}>
        <Harness />
      </WorkspaceProvider>,
    );
    await act(async () => { await Promise.resolve(); });

    fireEvent.click(screen.getByRole('button', { name: 'Sync' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(getStatusCalls()).toBe(1);
    expect(screen.queryByText('Sync complete')).toBeNull();
    expect(screen.getByRole('button', { name: 'Syncing' })).toBeTruthy();

    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(getStatusCalls()).toBe(2);
    const toast = screen.getByText('Sync complete').closest('li');
    expect(toast?.getAttribute('data-tone')).toBe('success');
  });

  it('waits for architecture when inventory finishes first, and succeeds when architecture is skipped', async () => {
    vi.useFakeTimers();
    setupWorkspaceFetch({
      onStatus: call => {
        if (call === 1) return Response.json(makeRun({ status: 'succeeded' }, { status: 'running' }));
        return Response.json(makeRun({ status: 'succeeded' }, { status: 'skipped' }));
      },
    });

    render(
      <WorkspaceProvider target={target} environment={environment} initialExternalResources={[]} initialAuditEntries={[]}>
        <Harness />
      </WorkspaceProvider>,
    );
    await act(async () => { await Promise.resolve(); });

    fireEvent.click(screen.getByRole('button', { name: 'Sync' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(screen.queryByText('Sync complete')).toBeNull();

    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(screen.getByText('Sync complete').closest('li')?.getAttribute('data-tone')).toBe('success');
  });

  it('reports inventory failure even when architecture succeeded', async () => {
    vi.useFakeTimers();
    setupWorkspaceFetch({
      onStatus: () => Response.json(makeRun(
        { status: 'failed', errorMessage: 'Could not read GCP inventory.' },
        { status: 'succeeded' },
      )),
    });

    render(
      <WorkspaceProvider target={target} environment={environment} initialExternalResources={[]} initialAuditEntries={[]}>
        <Harness />
      </WorkspaceProvider>,
    );
    await act(async () => { await Promise.resolve(); });

    fireEvent.click(screen.getByRole('button', { name: 'Sync' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });

    expect(screen.queryByText('Sync complete')).toBeNull();
    const toast = screen.getByText('Resource sync failed').closest('li');
    expect(toast?.getAttribute('data-tone')).toBe('danger');
    expect(toast?.textContent).toContain('Could not read GCP inventory.');
    expect(toast?.textContent).toContain('Architecture map updated.');
  });

  it('identifies partial inventory coverage separately from architecture partial coverage', async () => {
    vi.useFakeTimers();
    setupWorkspaceFetch({
      onStatus: () => Response.json(makeRun({ status: 'partial' }, { status: 'succeeded' })),
    });

    render(
      <WorkspaceProvider target={target} environment={environment} initialExternalResources={[]} initialAuditEntries={[]}>
        <Harness />
      </WorkspaceProvider>,
    );
    await act(async () => { await Promise.resolve(); });

    fireEvent.click(screen.getByRole('button', { name: 'Sync' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });

    const toast = screen.getByText('Resource sync completed with partial coverage').closest('li');
    expect(toast?.getAttribute('data-tone')).toBe('info');
    expect(toast?.textContent).toContain('preserved');
  });

  it('surfaces an error when discovery status is missing (404)', async () => {
    vi.useFakeTimers();
    setupWorkspaceFetch({
      onStatus: () => Response.json({ error: 'Discovery run not found.' }, { status: 404 }),
    });

    render(
      <WorkspaceProvider target={target} environment={environment} initialExternalResources={[]} initialAuditEntries={[]}>
        <Harness />
      </WorkspaceProvider>,
    );
    await act(async () => { await Promise.resolve(); });

    fireEvent.click(screen.getByRole('button', { name: 'Sync' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });

    const toast = screen.getByText('Sync failed').closest('li');
    expect(toast?.getAttribute('data-tone')).toBe('danger');
    expect(toast?.textContent).toContain('Discovery run not found.');
  });

  it('reports that discovery may still be running on timeout without claiming backend failure', async () => {
    vi.useFakeTimers();
    setupWorkspaceFetch({
      onStatus: () => Response.json(makeRun({ status: 'running' }, { status: 'running' })),
    });

    render(
      <WorkspaceProvider target={target} environment={environment} initialExternalResources={[]} initialAuditEntries={[]}>
        <Harness />
      </WorkspaceProvider>,
    );
    await act(async () => { await Promise.resolve(); });

    fireEvent.click(screen.getByRole('button', { name: 'Sync' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(91 * 2000); });

    expect(screen.queryByText('Sync failed')).toBeNull();
    const toast = screen.getByText('Sync is still running').closest('li');
    expect(toast?.getAttribute('data-tone')).toBe('info');
    expect(toast?.textContent).toContain('may still be running');
  });
});
