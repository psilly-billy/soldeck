// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://soldeck.example"}
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, test, vi } from 'vitest';
import type { ManagedResource } from '../packages/core/src';
import type { MapNode } from '../apps/web/src/components/workspace/resource-map-model';
import type { WorkspaceResource } from '../apps/web/src/components/workspace/model';

const TARGET_ID = '11111111-1111-4111-8111-111111111111';
const CURRENT = { id: 'env-0', name: 'production' };
let mockEnvironments: Array<{ id: string; name: string }> = [CURRENT];

vi.mock('../apps/web/src/components/workspace/workspace-context', async importOriginal => ({
  ...await importOriginal<typeof import('../apps/web/src/components/workspace/workspace-context')>(),
  useWorkspace: () => ({
    target: { id: TARGET_ID, projectId: 'example-project', displayName: 'Sandbox', defaultRegion: 'us-central1' },
    environment: CURRENT, environments: mockEnvironments, contextEnvParam: CURRENT.id,
    managed: [], external: [], changes: [], ownershipChanges: [], operations: [], liveDatabaseStates: {},
    ready: true, lastSyncedAt: null, syncing: false, sync: vi.fn(),
  }),
}));

import { ResourceMap, ResourceMapTab } from '../apps/web/src/components/workspace/resource-map-tab';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  mockEnvironments = [CURRENT];
});

const database: WorkspaceResource = {
  key: 'external:orders', id: 'orders', name: 'orders', origin: 'external', kind: 'database', region: 'europe-west1',
  status: 'healthy', statusLabel: 'Healthy', tone: 'success', updatedAt: '2026-11-30T10:00:00Z',
  consoleUrl: null, provisioned: true, busy: false, lastError: null,
};
const api: MapNode = {
  key: 'managed:api', name: 'api', kind: 'service', origin: 'managed', region: 'europe-west1',
  status: 'Live', tone: 'success',
};
const orders: MapNode = {
  key: database.key, name: database.name, kind: database.kind, origin: database.origin, region: database.region,
  status: database.statusLabel, tone: database.tone, resource: database,
};

test('follows connected resources, moves focus, and filters links by scope', () => {
  render(<ResourceMap
    environment="production" environmentId="env-prod" ready lastSyncedAt={null} syncing={false}
    map={{
      nodes: [api, orders],
      connections: [{ from: api.key, to: orders.key, label: 'Database binding', evidence: 'Applied configuration' }],
    }}
  />);
  const details = screen.getByRole('complementary', { name: 'Selected resource' });
  expect(within(details).getByRole('heading', { name: 'api' })).toBeTruthy();

  fireEvent.click(within(details).getByRole('button', { name: /outgoing to orders/i }));
  const node = screen.getByRole('button', { name: /^orders, Database/i });
  expect(document.activeElement).toBe(node);
  expect(node.getAttribute('aria-pressed')).toBe('true');
  expect(within(details).getByRole('button', { name: /incoming from api/i })).toBeTruthy();

  expect(within(details).getByRole('link', { name: /Open resource/ }).getAttribute('href'))
    .toBe('/databases/external/orders?env=env-prod');

  fireEvent.click(screen.getByRole('button', { name: 'Existing in GCP' }));
  expect(screen.queryByRole('button', { name: /^api, Service/i })).toBeNull();
  expect(within(details).queryByRole('button', { name: /incoming from api/i })).toBeNull();
  expect(within(details).getByText('No known connections in this view.')).toBeTruthy();
});

test('offers inventory sync when a project has no mapped resources', () => {
  const sync = vi.fn();
  render(<ResourceMap
    environment="production" ready lastSyncedAt={null} syncing={false}
    onSync={sync} map={{ nodes: [], connections: [] }}
  />);
  expect(screen.getByText('No deployed resources found')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Sync' }));
  expect(sync).toHaveBeenCalledOnce();
});

function makeManagedResource(environmentId: string, resourceType: ManagedResource['resourceType'], name: string): ManagedResource {
  return {
    id: `${environmentId}-${name}`, organizationId: 'org', environmentId, resourceType, name,
    computeDriver: resourceType === 'service' || resourceType === 'job' ? 'cloud_run' : null,
    status: 'healthy', spec: { name }, consoleUrl: null,
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  } as unknown as ManagedResource;
}

describe('Map > List errors', () => {
  it('shows an error with Try again instead of a blank list when the request fails, and recovers', async () => {
    mockEnvironments = [CURRENT, { id: 'env-1', name: 'staging' }, { id: 'env-2', name: 'preview' }];
    let fail = true;
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url === `/api/cloud-targets/${TARGET_ID}/managed-resources`) {
        if (fail) return Response.json({ error: 'Project resources request failed. Try again.' }, { status: 500 });
        return Response.json({ resources: [makeManagedResource('env-1', 'service', 'env-1-web'), makeManagedResource('env-2', 'service', 'env-2-web')], failedEnvironments: [] });
      }
      return Response.json({ states: {} });
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<ResourceMapTab />);

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText("Couldn't load the resource list")).toBeTruthy();
    expect(within(alert).getByText('Project resources request failed. Try again.')).toBeTruthy();
    const button = within(alert).getByRole('button', { name: 'Try again' });
    button.focus();
    expect(document.activeElement).toBe(button);

    fail = false;
    await act(async () => { fireEvent.click(button); });
    expect(await screen.findByRole('button', { name: /^env-2-web,/ })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/managed-resources'))).toHaveLength(2);
  });

  it('renders the environments that loaded and marks a failed one inline with its own Retry', async () => {
    mockEnvironments = [CURRENT, { id: 'env-1', name: 'staging' }, { id: 'env-2', name: 'preview' }];
    let stagingFails = true;
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url === `/api/cloud-targets/${TARGET_ID}/managed-resources`) {
        return Response.json({
          resources: [makeManagedResource('env-2', 'service', 'env-2-web')],
          failedEnvironments: [{ environmentId: 'env-1', error: "Soldeck couldn't read this environment's resources. Try again." }],
        });
      }
      if (url === `/api/cloud-targets/${TARGET_ID}/managed-resources?environments=env-1`) {
        return Response.json(stagingFails
          ? { resources: [], failedEnvironments: [{ environmentId: 'env-1', error: 'Still unavailable.' }] }
          : { resources: [makeManagedResource('env-1', 'service', 'env-1-web')], failedEnvironments: [] });
      }
      return Response.json({ states: {} });
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<ResourceMapTab />);

    expect(await screen.findByRole('button', { name: /^env-2-web,/ })).toBeTruthy();
    const alert = screen.getByRole('alert');
    expect(within(alert).getByText("Couldn't load resources in staging")).toBeTruthy();
    expect(screen.getByRole('button', { name: 'staging (not loaded)' })).toBeTruthy();

    await act(async () => { fireEvent.click(within(alert).getByRole('button', { name: 'Retry staging' })); });
    expect(await screen.findByText(/Still unavailable\./)).toBeTruthy();

    stagingFails = false;
    await act(async () => { fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Retry staging' })); });
    expect(await screen.findByRole('button', { name: /^env-1-web,/ })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: 'staging' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^env-2-web,/ })).toBeTruthy();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/managed-resources'))).toHaveLength(1);
  });
});

describe('Map > List requests', () => {
  async function renderList(count: number) {
    mockEnvironments = [CURRENT, ...Array.from({ length: count }, (_, index) => ({ id: `env-${index + 1}`, name: `env-${index + 1}` }))];
    const others = mockEnvironments.slice(1);
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url === `/api/cloud-targets/${TARGET_ID}/managed-resources`) {
        return Response.json({
          failedEnvironments: [],
          resources: [CURRENT, ...others].flatMap(environment => (['service', 'job', 'database', 'secret', 'bucket'] as const)
            .map(kind => makeManagedResource(environment.id, kind, `${environment.id}-${kind}`))),
        });
      }
      if (url.startsWith(`/api/cloud-targets/${TARGET_ID}/database-states?ids=`)) {
        const ids = decodeURIComponent(url.split('ids=')[1]).split(',');
        return Response.json({ states: Object.fromEntries(ids.map(id => [id, { state: 'RUNNABLE', activationPolicy: 'NEVER' }])) });
      }
      return Response.json({ error: `Unexpected request ${url}` }, { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<ResourceMapTab />);
    expect(await screen.findByRole('button', { name: new RegExp(`^env-${count}-service,`) })).toBeTruthy();
    await vi.waitFor(() => expect(screen.getByRole('button', { name: new RegExp(`^env-${count}-database,.*Stopped`) })).toBeTruthy());
    return fetchMock.mock.calls.map(([url]) => String(url));
  }

  it('sends the same small number of requests for 1 or 8 other Environments', async () => {
    const few = await renderList(1);
    cleanup();
    const many = await renderList(8);

    for (const urls of [few, many]) {
      expect(urls.filter(url => url.endsWith('/managed-resources'))).toHaveLength(1);
      expect(urls.filter(url => url.includes('/database-states?'))).toHaveLength(1);
      expect(urls.some(url => url.startsWith('/api/environments/') || url.startsWith('/api/databases/'))).toBe(false);
    }
    expect(many.length).toBe(few.length);
    expect(many.length).toBeLessThanOrEqual(2);
    expect(decodeURIComponent(many.find(url => url.includes('/database-states?'))!).split('ids=')[1].split(',')).toHaveLength(8);
  });
});
