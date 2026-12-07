// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://soldeck.example/projects/11111111-1111-4111-8111-111111111111/environments/22222222-2222-4222-8222-222222222222"}

/**
 * Live Cloud SQL state is polled on Overview, Map and Cost & Billing so a database's status there is
 * current, not the last sync's snapshot. Runs the real WorkspaceProvider with only `fetch` stubbed.
 */
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudTarget, Environment, ExternalResource, ManagedResource } from '../packages/core/src';
import { resourceDisplayStatus } from '../apps/web/src/components/workspace/resource-status';
import { WorkspaceProvider, useWorkspace, type WorkspaceTab } from '../apps/web/src/components/workspace/workspace-context';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), back: vi.fn(), forward: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));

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
  name: 'staging',
  protectionTier: 'standard',
};

// The last sync saw the instance as healthy; Cloud SQL now reports it stopped (activation policy NEVER).
const legacyDb = {
  id: 'legacy-db', organizationId: target.organizationId, cloudTargetId: target.id, projectId: target.projectId,
  cloudTargetDisplayName: target.displayName, ownership: 'external', consoleUrl: 'https://console.cloud.google.com/',
  lastSyncedAt: '2026-12-02T09:00:00.000Z', resourceType: 'database', nativeName: 'legacy-db', region: 'us-central1',
  status: 'RUNNABLE', metadata: {},
} as unknown as ExternalResource;

const managedWeb = {
  id: 'svc-web', organizationId: target.organizationId, environmentId: environment.id, resourceType: 'service', name: 'web',
  computeDriver: 'cloud_run', status: 'healthy', spec: { externalDatabaseIds: ['legacy-db'] }, consoleUrl: null,
  createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
} as unknown as ManagedResource;

// One project-wide request for every database's live state, not one per database.
const DETAILS_URL = `/api/cloud-targets/${target.id}/database-states?ids=legacy-db`;

function stubFetch() {
  const fetchMock = vi.fn(async (input: string | URL) => {
    const url = String(input);
    if (url === DETAILS_URL) return Response.json({ states: { 'legacy-db': { state: 'RUNNABLE', activationPolicy: 'NEVER', diskSizeGb: 10 } } });
    if (url.startsWith('/api/external-resources')) {
      return Response.json({
        resources: [legacyDb],
        architecture: { projectId: target.projectId, discoveredAt: '2026-12-02T09:00:00.000Z', nodes: [], edges: [], coverage: [] },
        cloudTargets: [{ ...target, lastDiscoveredAt: '2026-12-02T09:00:00.000Z' }],
      });
    }
    if (url === '/api/auth/session') return Response.json({ actor: { role: 'admin' } });
    if (url.startsWith('/api/audit-log')) return Response.json({ entries: [], nextCursor: null });
    if (url.startsWith('/api/operations')) return Response.json({ operations: [] });
    if (url.endsWith('/services')) return Response.json([managedWeb]);
    if (/\/(jobs|databases|secrets|buckets|changes|teardown|audit)$/.test(url)) return Response.json([]);
    if (url.endsWith('/ownership-changes')) return Response.json({ changes: [] });
    if (url.endsWith('/deployments')) return Response.json({ deployments: [], nextCursor: null, sources: [], protectionNames: {} });
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function DatabaseStatus() {
  const { allResources, operations, liveDatabaseStates } = useWorkspace();
  const db = (allResources ?? []).find(resource => resource.id === 'legacy-db');
  return <output aria-label="legacy-db status">{db ? resourceDisplayStatus(db, operations, liveDatabaseStates).label : 'missing'}</output>;
}

async function settle() {
  for (let i = 0; i < 5; i += 1) await act(async () => { await Promise.resolve(); });
}

beforeEach(() => {
  window.history.replaceState(null, '', window.location.pathname);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('live Cloud SQL state', () => {
  it.each<[WorkspaceTab, 'environment' | 'project']>([
    ['overview', 'environment'],
    ['map', 'project'],
    ['billing', 'project'],
  ])('is polled on %s so the database status is current', async (tab, scope) => {
    const fetchMock = stubFetch();
    render(
      <WorkspaceProvider
        scope={scope} contextEnvParam={scope === 'project' ? environment.id : undefined}
        target={target} environment={environment} initialExternalResources={[legacyDb]} initialAuditEntries={[]} initialTab={tab}
      >
        <DatabaseStatus />
      </WorkspaceProvider>,
    );
    await settle();
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url) === DETAILS_URL)).toBe(true));
    await vi.waitFor(() => expect(screen.getByLabelText('legacy-db status').textContent).toBe('Stopped'));
  });

  it('is not polled on tabs that show no database status', async () => {
    const fetchMock = stubFetch();
    render(
      <WorkspaceProvider target={target} environment={environment} initialExternalResources={[legacyDb]} initialAuditEntries={[]} initialTab="activity">
        <DatabaseStatus />
      </WorkspaceProvider>,
    );
    await settle();
    expect(fetchMock.mock.calls.some(([url]) => String(url) === DETAILS_URL)).toBe(false);
    expect(screen.getByLabelText('legacy-db status').textContent).toBe('Healthy');
  });
});
