// @vitest-environment jsdom
/**
 * `WorkspaceProvider` in standalone mode (resource detail pages): workspace tab navigation never
 * touches the page URL and `openActivity` only records the focus. The workspace itself keeps its
 * behavior: tabs mirror to `?tab=` and `openActivity` switches to the Activity tab.
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { WorkspaceProvider, useWorkspace } from '../apps/web/src/components/workspace/workspace-context';
import type { WorkspaceResource } from '../apps/web/src/components/workspace/model';

const target = {
  id: 'target-1', organizationId: 'org-1', projectId: 'proj-1', displayName: 'Primary', defaultRegion: 'us-central1', status: 'healthy', diagnostics: [],
};
const environment = { id: 'env-1', organizationId: 'org-1', applicationId: 'app-1', cloudTargetId: 'target-1', name: 'prod', protectionTier: 'standard' };

function stubWorkspaceFetch() {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === '/api/auth/session') return Response.json({ authenticated: true, role: 'operator' });
    if (init?.method === 'DELETE') return Response.json({ deleted: false });
    if (url.endsWith('/services') || url.endsWith('/jobs') || url.endsWith('/databases') || url.endsWith('/secrets') || url.endsWith('/buckets')) {
      return Response.json([]);
    }
    if (url.endsWith('/changes') || url.endsWith('/teardown') || url.endsWith('/audit')) return Response.json([]);
    if (url.endsWith('/ownership-changes')) return Response.json({ changes: [] });
    if (url.endsWith('/deployments')) return Response.json({ deployments: [], sources: [] });
    if (url.includes('/api/operations')) return Response.json({ operations: [] });
    if (url.includes('/api/external-resources')) return Response.json({ resources: [], cloudTargets: [] });
    if (url.includes('/api/audit-log')) return Response.json({ entries: [], nextCursor: null });
    return Response.json({});
  });
}

const secret: WorkspaceResource = {
  key: 'managed:sec-1', id: 'sec-1', origin: 'managed', kind: 'secret', name: 'api-key', region: '', status: 'healthy',
  tone: 'success', statusLabel: 'Live', consoleUrl: null, updatedAt: '2026-11-27T00:00:00.000Z', provisioned: true, busy: false, lastError: null,
};

function Probe() {
  const { tab, setTab, openActivity, activityFocus, removeResource } = useWorkspace();
  return (
    <div>
      <span data-testid="tab">{tab}</span>
      <span data-testid="focus">{activityFocus?.itemId ?? ''}</span>
      <button type="button" onClick={() => setTab('deployments')}>Deployments</button>
      <button type="button" onClick={() => openActivity({ itemId: 'operation:op-1' })}>Focus</button>
      <button type="button" onClick={() => void removeResource(secret)}>Remove</button>
    </div>
  );
}

beforeEach(() => {
  stubWorkspaceFetch();
  window.history.replaceState(null, '', '/secrets/managed/sec-1?tab=versions');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test('standalone: tab changes and openActivity leave the page URL alone; removal reports back', async () => {
  const onResourceRemoved = vi.fn();
  render(
    <WorkspaceProvider
      target={target as never}
      environment={environment as never}
      initialExternalResources={[]}
      initialAuditEntries={[]}
      standalone
      onResourceRemoved={onResourceRemoved}
    >
      <Probe />
    </WorkspaceProvider>,
  );
  await act(async () => {});
  expect(window.location.search).toBe('?tab=versions');

  fireEvent.click(screen.getByRole('button', { name: 'Deployments' }));
  expect(window.location.search).toBe('?tab=versions');

  fireEvent.click(screen.getByRole('button', { name: 'Focus' }));
  expect(screen.getByTestId('focus').textContent).toBe('operation:op-1');
  expect(screen.getByTestId('tab').textContent).toBe('deployments');
  expect(window.location.search).toBe('?tab=versions');

  fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
  await waitFor(() => expect(onResourceRemoved).toHaveBeenCalledWith(secret));
});

test('workspace (default): tabs still mirror to ?tab= and openActivity switches to Activity', async () => {
  window.history.replaceState(null, '', '/projects/target-1/environments/env-1');
  render(
    <WorkspaceProvider target={target as never} environment={environment as never} initialExternalResources={[]} initialAuditEntries={[]}>
      <Probe />
    </WorkspaceProvider>,
  );
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: 'Deployments' }));
  expect(window.location.search).toBe('?tab=deployments');
  fireEvent.click(screen.getByRole('button', { name: 'Focus' }));
  expect(screen.getByTestId('tab').textContent).toBe('activity');
  expect(window.location.search).toBe('?tab=activity');
  expect(screen.getByTestId('focus').textContent).toBe('operation:op-1');
});
