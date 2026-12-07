// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://soldeck.example/projects/11111111-1111-4111-8111-111111111111/environments/22222222-2222-4222-8222-222222222222"}

/**
 * Scope round: unassigned External Resources (A5) and client tab titles (A6), against the real
 * WorkspaceProvider with only `fetch` stubbed.
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudTarget, Environment, ExternalResource, ManagedResource } from '../packages/core/src';
import { useDetailResource } from '../apps/web/src/components/resource-detail/resource-workspace';
import { MapTab } from '../apps/web/src/components/workspace/map-tab';
import { ResourcesTab } from '../apps/web/src/components/workspace/resources-tab';
import { WorkspaceKpis } from '../apps/web/src/components/workspace/workspace-kpis';
import { WorkspaceProvider, useWorkspace, type WorkspaceTab } from '../apps/web/src/components/workspace/workspace-context';
import { formatDocumentTitle, formatProjectTitle, formatWorkspaceTitle } from '../apps/web/src/lib/page-titles';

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

function external(id: string, resourceType: ExternalResource['resourceType'], metadata: Record<string, unknown> = {}): ExternalResource {
  return {
    id, organizationId: target.organizationId, cloudTargetId: target.id, projectId: target.projectId,
    cloudTargetDisplayName: target.displayName, ownership: 'external', consoleUrl: 'https://console.cloud.google.com/',
    lastSyncedAt: '2026-12-02T09:00:00.000Z', resourceType, nativeName: id, region: 'us-central1', status: 'healthy', metadata,
  } as unknown as ExternalResource;
}

const managedWeb = {
  id: 'svc-web', organizationId: target.organizationId, environmentId: environment.id, resourceType: 'service', name: 'web',
  computeDriver: 'cloud_run', status: 'healthy', spec: { externalDatabaseIds: ['legacy-db'] }, consoleUrl: null,
  createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
} as unknown as ManagedResource;

const EXTERNAL = [
  external('legacy-db', 'database'), // bound by `web` → this environment
  external('tagged-bucket', 'bucket', { labels: { 'soldeck-env': environment.id } }), // labelled → this environment
  external('loose-svc', 'service'), // no link → not in any environment
  external('loose-bucket', 'bucket', { labels: { 'soldeck-env': 'some-other-env' } }), // another environment's label
];

function stubFetch(resources: ExternalResource[] = EXTERNAL) {
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
    const url = String(input);
    if (url.startsWith('/api/external-resources')) {
      return Response.json({
        resources,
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
  }));
}

function TabSwitcher({ tabs }: { tabs: WorkspaceTab[] }) {
  const { setTab, tab } = useWorkspace();
  return (
    <div>
      <output aria-label="Current tab">{tab}</output>
      {tabs.map(next => <button key={next} type="button" onClick={() => setTab(next)}>{`Go ${next}`}</button>)}
    </div>
  );
}

function Membership() {
  const { resources, unassignedResources, allResources } = useWorkspace();
  return (
    <dl>
      <dt>environment</dt><dd data-testid="env-ids">{resources.map(row => row.id).sort().join(',')}</dd>
      <dt>unassigned</dt><dd data-testid="unassigned-ids">{(unassignedResources ?? []).map(row => row.id).sort().join(',')}</dd>
      <dt>all</dt><dd data-testid="all-count">{allResources?.length}</dd>
    </dl>
  );
}

async function settle() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
}

beforeEach(() => {
  stubFetch();
  // The provider reads the URL on mount; start every test from a clean query string.
  window.history.replaceState(null, '', window.location.pathname);
  document.title = 'Soldeck';
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('A5: External Resources that belong to no environment', () => {
  it('keeps them out of the environment list, the Resources count and the KPIs, and links to the project view', async () => {
    render(
      <WorkspaceProvider target={target} environment={environment} initialExternalResources={EXTERNAL} initialAuditEntries={[]} initialTab="resources">
        <Membership />
        <WorkspaceKpis />
        <ResourcesTab />
      </WorkspaceProvider>,
    );
    await settle();
    await screen.findByText('web');

    expect(screen.getByTestId('env-ids').textContent).toBe('legacy-db,svc-web,tagged-bucket');
    expect(screen.getByTestId('unassigned-ids').textContent).toBe('loose-bucket,loose-svc');
    expect(screen.getByTestId('all-count').textContent).toBe('5');

    // The environment list shows only its own rows.
    expect(screen.queryByText('loose-svc')).toBeNull();
    expect(screen.queryByText('loose-bucket')).toBeNull();
    expect(screen.getByText('legacy-db')).toBeTruthy();
    expect(screen.getByText('tagged-bucket')).toBeTruthy();

    // KPIs count only this environment: 1 service (web), 2 data (legacy-db + tagged-bucket).
    const kpis = within(screen.getByLabelText('Project summary'));
    expect(kpis.getByText('Services').closest('button, div')?.textContent).toMatch(/Services\s*1/);
    expect(kpis.getByText('1 database · 1 bucket')).toBeTruthy();

    const link = screen.getByRole('link', { name: /2 project resources not in any environment/ });
    expect(link.getAttribute('href')).toBe(`/projects/${target.id}?tab=map&view=unassigned&env=${environment.id}`);
  });

  it('leaves Soldeck system resources out of the link count, as the Map does (round 14)', async () => {
    const stateBucket = {
      ...external('soldeck-sandbox-soldeck-state', 'bucket'),
      system: { role: 'state_bucket', label: 'Soldeck system', reason: 'State.' },
    } as ExternalResource;
    const resources = [...EXTERNAL, stateBucket];
    stubFetch(resources);
    render(
      <WorkspaceProvider target={target} environment={environment} initialExternalResources={resources} initialAuditEntries={[]} initialTab="resources">
        <ResourcesTab />
      </WorkspaceProvider>,
    );
    await settle();
    await screen.findByText('web');
    expect(screen.getByRole('link', { name: /2 project resources not in any environment/ })).toBeTruthy();
    expect(screen.queryByText(/3 project resources not in any environment/)).toBeNull();
  });

  it('lists them on the project Map in the URL-addressable "Not in any environment" view, with row links that keep the environment', async () => {
    render(
      <WorkspaceProvider
        scope="project"
        contextEnvParam={environment.id}
        target={target}
        environment={environment}
        initialExternalResources={EXTERNAL}
        initialAuditEntries={[]}
        initialLocation={{ tab: 'map', view: 'unassigned' }}
      >
        <MapTab />
      </WorkspaceProvider>,
    );
    await settle();

    const view = await screen.findByRole('region', { name: 'Not in any environment' });
    const toggle = screen.getByRole('group');
    expect(within(toggle).getByRole('button', { name: /Not in any environment/ }).getAttribute('aria-pressed')).toBe('true');
    expect(within(view).getByText('loose-svc')).toBeTruthy();
    expect(within(view).getByText('loose-bucket')).toBeTruthy();
    expect(within(view).queryByText('legacy-db')).toBeNull();
    expect(within(view).queryByText('web')).toBeNull();
    expect(within(view).getByRole('link', { name: 'loose-bucket' }).getAttribute('href'))
      .toBe(`/buckets/external/loose-bucket?env=${environment.id}`);
    // Switching views writes the view into the URL, so the list is linkable.
    fireEvent.click(within(toggle).getByRole('button', { name: /^List/ }));
    await settle();
    expect(new URLSearchParams(window.location.search).get('view')).toBe('list');
    fireEvent.click(within(toggle).getByRole('button', { name: /Not in any environment/ }));
    await settle();
    const params = new URLSearchParams(window.location.search);
    expect([params.get('tab'), params.get('view'), params.get('env')]).toEqual(['map', 'unassigned', environment.id]);
  });

  it('still resolves an unassigned resource on its detail page', async () => {
    function Detail() {
      const resource = useDetailResource({ origin: 'external', id: 'loose-svc', external: null });
      return <p>{resource ? `found ${resource.name}` : 'missing'}</p>;
    }
    render(
      <WorkspaceProvider target={target} environment={environment} initialExternalResources={EXTERNAL} initialAuditEntries={[]} standalone>
        <Detail />
      </WorkspaceProvider>,
    );
    await settle();
    expect(await screen.findByText('found loose-svc')).toBeTruthy();
  });
});

describe('A6: document.title follows client-side tab switches with the server formatters', () => {
  it('on environment tabs', async () => {
    render(
      <WorkspaceProvider target={target} environment={environment} initialExternalResources={[]} initialAuditEntries={[]} initialTab="overview">
        <TabSwitcher tabs={['resources', 'deployments', 'activity', 'settings']} />
      </WorkspaceProvider>,
    );
    await settle();
    const expected = (tab: WorkspaceTab) => formatDocumentTitle(formatWorkspaceTitle({
      tab: tab as never, environmentName: environment.name, projectId: target.projectId,
    }));
    expect(document.title).toBe(expected('overview'));
    expect(document.title).toBe('Overview · staging · soldeck-sandbox — Soldeck');
    for (const tab of ['resources', 'deployments', 'activity', 'settings'] as const) {
      fireEvent.click(screen.getByRole('button', { name: `Go ${tab}` }));
      await settle();
      expect(screen.getByLabelText('Current tab').textContent).toBe(tab);
      expect(document.title).toBe(expected(tab));
    }
  });

  it('on project tabs', async () => {
    render(
      <WorkspaceProvider
        scope="project"
        target={target}
        environment={environment}
        initialExternalResources={[]}
        initialAuditEntries={[]}
        initialTab="map"
      >
        <TabSwitcher tabs={['billing', 'access', 'apis', 'settings']} />
      </WorkspaceProvider>,
    );
    await settle();
    const expected = (tab: string) => formatDocumentTitle(formatProjectTitle({ tab: tab as never, projectId: target.projectId }));
    expect(document.title).toBe(expected('map'));
    expect(document.title).toBe('Map · soldeck-sandbox — Soldeck');
    for (const tab of ['billing', 'access', 'apis', 'settings'] as const) {
      fireEvent.click(screen.getByRole('button', { name: `Go ${tab}` }));
      await settle();
      expect(document.title).toBe(expected(tab));
    }
    expect(document.title).toBe('Settings · soldeck-sandbox — Soldeck');
  });

  it('leaves the title alone on standalone (detail) pages', async () => {
    document.title = 'orders · staging · soldeck-sandbox — Soldeck';
    render(
      <WorkspaceProvider target={target} environment={environment} initialExternalResources={[]} initialAuditEntries={[]} standalone>
        <TabSwitcher tabs={['resources']} />
      </WorkspaceProvider>,
    );
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Go resources' }));
    await settle();
    expect(document.title).toBe('orders · staging · soldeck-sandbox — Soldeck');
  });
});
