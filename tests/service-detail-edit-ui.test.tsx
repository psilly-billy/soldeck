// @vitest-environment jsdom
/**
 * Editing a Managed Service in place on its detail page (Item C): "Edit configuration"
 * in the header "⋯" menu and on Settings opens the same workspace resource form (`openForm`), Delete
 * opens the same removal dialog (`askRemove`), both behind the same gates, and `?action=edit` (the
 * old workspace edit link, now also a detail page link) opens the form once on arrival.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { WorkspaceValue } from '../apps/web/src/components/workspace/workspace-context';
import type { WorkspaceResource } from '../apps/web/src/components/workspace/model';
import { ENV_ID, PROJECT, makeWorkspace, stubBrowserApis } from './detail-workspace-fixtures';

const workspaceState: { current: WorkspaceValue } = { current: null as unknown as WorkspaceValue };

vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({
  useWorkspace: () => workspaceState.current,
}));
vi.mock('../apps/web/node_modules/next/navigation.js', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), back: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/services/managed/svc-1',
  useSearchParams: () => new URLSearchParams(),
}));

import { ServiceDetail } from '../apps/web/src/components/services/service-detail';

function makeServiceResource(overrides: Partial<WorkspaceResource> = {}): WorkspaceResource {
  return {
    key: 'managed:svc-1',
    id: 'svc-1',
    origin: 'managed',
    kind: 'service',
    name: 'checkout-api',
    region: 'europe-west1',
    status: 'healthy',
    statusLabel: 'Live',
    tone: 'success',
    provisioned: true,
    busy: false,
    lastError: null,
    consoleUrl: 'https://console.cloud.google.com/run/detail/europe-west1/checkout-api',
    managed: {
      id: 'svc-1',
      organizationId: 'org-1',
      environmentId: ENV_ID,
      resourceType: 'service',
      name: 'checkout-api',
      computeDriver: 'cloud_run',
      consoleUrl: null,
      status: 'healthy',
      spec: { name: 'checkout-api', image: 'us-docker.pkg.dev/demo/app:1' },
      createdAt: '2026-11-27T00:00:00.000Z',
      updatedAt: '2026-11-27T01:00:00.000Z',
    } as WorkspaceResource['managed'],
    updatedAt: '2026-11-27T01:00:00.000Z',
    ...overrides,
  };
}

function stubFetch() {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/deployments')) return Response.json({ deployments: [], sources: [] });
    if (url.includes('/copy-plan')) {
      return Response.json({
        source: { environmentId: ENV_ID, environmentName: 'prod', cloudTargetId: PROJECT.id, serviceId: 'svc-1', serviceName: 'checkout-api', image: 'img@sha256:1' },
        candidates: [], target: null,
      });
    }
    if (url.includes('/traffic-controls')) return Response.json({ activeOperations: [] });
    if (url.includes('/observability')) return Response.json({ requestStatus: 'no_data', latencyStatus: 'no_data', revisions: [], entries: [] });
    return Response.json({
      resourceId: 'svc-1', resourceType: 'service', ownership: 'managed', nativeName: 'checkout-api',
      region: 'europe-west1', liveStatus: 'ready', observedAt: '2026-11-28T10:01:00Z', logs: [], revisionsOrExecutions: [],
    });
  }));
}

function renderService(options: {
  workspace?: Partial<WorkspaceValue>; resource?: WorkspaceResource; initialAction?: string | null; disconnected?: boolean;
  copy?: { hasImage: boolean; otherEnvironments: number };
} = {}) {
  const resource = options.resource ?? makeServiceResource();
  workspaceState.current = makeWorkspace({ resources: [resource], ...options.workspace });
  render(
    <ServiceDetail
      origin="managed"
      resourceId="svc-1"
      serviceName="checkout-api"
      region="europe-west1"
      lastKnownStatus="healthy"
      consoleUrl="https://console.cloud.google.com/run/detail/europe-west1/checkout-api"
      provisioned
      disconnected={options.disconnected ?? false}
      observeBaseUrl="/api/observe"
      target={{ id: PROJECT.id, projectId: PROJECT.projectId, displayName: 'Demo' }}
      environment={{ id: ENV_ID, name: 'prod', protectionTier: 'protected', applicationName: 'Checkout' }}
      workspaceSeed={{ origin: 'managed', id: 'svc-1', managed: resource.managed, external: null }}
      initialAction={options.initialAction ?? null}
      copy={options.copy}
    />,
  );
  return resource;
}

async function openMenu() {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'More actions for checkout-api' }));
  });
  return within(await screen.findByRole('menu'));
}

beforeEach(() => {
  stubBrowserApis();
  stubFetch();
  window.history.replaceState(null, '', '/services/managed/svc-1');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('Managed Service edited in place', () => {
  test('"Edit configuration" in the ⋯ menu and on Settings opens the workspace form on this page', async () => {
    const resource = renderService();
    const openForm = workspaceState.current.openForm as ReturnType<typeof vi.fn>;

    const menu = await openMenu();
    const edit = menu.getByRole('menuitem', { name: /Edit configuration/ });
    // A button on this page, not a link to the workspace.
    expect(edit.getAttribute('href')).toBeNull();
    fireEvent.click(edit);
    expect(openForm).toHaveBeenCalledWith('service', resource);

    openForm.mockClear();
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    fireEvent.click(screen.getByRole('button', { name: /Edit configuration/ }));
    expect(openForm).toHaveBeenCalledWith('service', resource);
  });

  test('Delete opens the same removal dialog, last in the menu after a separator', async () => {
    const resource = renderService();
    const menu = await openMenu();
    const items = menu.getAllByRole('menuitem').map(item => item.textContent);
    expect(items.at(-1)).toMatch(/^Delete service/);
    expect(items).toContain('GCP Console (opens in a new tab)');
    fireEvent.click(menu.getByRole('menuitem', { name: /Delete service/ }));
    expect(workspaceState.current.askRemove).toHaveBeenCalledWith(resource);
  });

  test('?action=edit opens the form once on arrival and is spent', () => {
    window.history.replaceState(null, '', '/services/managed/svc-1?action=edit');
    const resource = renderService({ initialAction: 'edit' });
    expect(workspaceState.current.openForm).toHaveBeenCalledTimes(1);
    expect(workspaceState.current.openForm).toHaveBeenCalledWith('service', resource);
    expect(window.location.search).toBe('');
  });

  test('keeps the gates: locked, busy and disconnected disable Edit and Delete and ignore ?action=edit', async () => {
    for (const scenario of ['locked', 'busy', 'disconnected'] as const) {
      cleanup();
      vi.clearAllMocks();
      renderService({
        initialAction: 'edit',
        workspace: scenario === 'locked' ? { locked: true, lockReason: 'A structural change is waiting for confirmation.' } : {},
        resource: scenario === 'busy' ? makeServiceResource({ busy: true }) : undefined,
        disconnected: scenario === 'disconnected',
      });
      expect(workspaceState.current.openForm).not.toHaveBeenCalled();
      const menu = await openMenu();
      for (const name of [/Edit configuration/, /Delete service/]) {
        const item = menu.getByRole('menuitem', { name });
        expect(item.getAttribute('aria-disabled') ?? item.getAttribute('data-disabled')).not.toBeNull();
        fireEvent.click(item);
      }
      expect(workspaceState.current.openForm).not.toHaveBeenCalled();
      expect(workspaceState.current.askRemove).not.toHaveBeenCalled();
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
      fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
      expect(screen.getByRole<HTMLButtonElement>('button', { name: /Edit configuration/ }).disabled).toBe(true);
    }
  });
});

describe('"Copy to another environment" in the menu of a Managed Service', () => {
  test('sits between Edit and Delete and opens the copy dialog, which changes nothing by itself', async () => {
    renderService({ copy: { hasImage: true, otherEnvironments: 1 } });
    const menu = await openMenu();
    const items = menu.getAllByRole('menuitem').map(item => item.textContent);
    const at = (label: RegExp) => items.findIndex(item => label.test(item ?? ''));
    expect(at(/^Edit configuration/)).toBeLessThan(at(/^Copy to another environment/));
    expect(at(/^Copy to another environment/)).toBeLessThan(at(/^Delete service/));
    const copy = menu.getByRole('menuitem', { name: 'Copy to another environment' });
    expect(copy.getAttribute('aria-disabled') ?? copy.getAttribute('data-disabled')).toBeNull();
    await act(async () => { fireEvent.click(copy); });
    expect(await screen.findByRole('heading', { name: 'Copy checkout-api to another environment' })).toBeTruthy();
    expect(workspaceState.current.openForm).not.toHaveBeenCalled();
    expect(workspaceState.current.saveResource).not.toHaveBeenCalled();
  });

  test('is disabled with the reason when nothing runs yet, when there is no other environment, and when the project is disconnected', async () => {
    const cases = [
      { copy: { hasImage: false, otherEnvironments: 2 }, reason: 'This service has no image running yet. Deploy an image first.' },
      { copy: { hasImage: true, otherEnvironments: 0 }, reason: 'This application has no other environment. Create one first.' },
      { copy: { hasImage: true, otherEnvironments: 2 }, disconnected: true, reason: 'Reconnect this project to change its resources.' },
    ];
    for (const scenario of cases) {
      cleanup();
      renderService({ copy: scenario.copy, disconnected: scenario.disconnected });
      const menu = await openMenu();
      const copy = menu.getByRole('menuitem', { name: /Copy to another environment/ });
      expect(copy.getAttribute('aria-disabled') ?? copy.getAttribute('data-disabled')).not.toBeNull();
      expect(copy.textContent).toContain(scenario.reason);
      fireEvent.click(copy);
      expect(screen.queryByRole('heading', { name: /to another environment/ })).toBeNull();
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    }
  });

  test('is left out when the page could not read what a copy needs', async () => {
    renderService();
    const menu = await openMenu();
    expect(menu.queryByRole('menuitem', { name: /Copy to another environment/ })).toBeNull();
  });
});
