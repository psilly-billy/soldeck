// @vitest-environment jsdom
import type { ReactElement } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AppRouterContext, type AppRouterInstance,
} from '../apps/web/node_modules/next/dist/shared/lib/app-router-context.shared-runtime';
import { EnvironmentManagement, type ProjectEnvironmentItem } from '../apps/web/src/components/workspace/environment-management';
import { DangerZone } from '../apps/web/src/components/workspace/danger-zone';
import { setOverrideConfirmHandler } from '../apps/web/src/lib/override-confirmation';
import { IamProvider } from '../apps/web/src/components/workspace/iam-context';
import { SettingsTab } from '../apps/web/src/components/workspace/settings-tab';

const { pushMock, refreshMock, notifyMock } = vi.hoisted(() => ({
  pushMock: vi.fn(),
  refreshMock: vi.fn(),
  notifyMock: vi.fn(),
}));

const mockRouter: AppRouterInstance = {
  back: vi.fn(),
  forward: vi.fn(),
  refresh: refreshMock,
  push: pushMock,
  replace: vi.fn(),
  prefetch: vi.fn(),
  bfcacheId: 'test-bfcache',
};

function renderWithRouter(ui: ReactElement) {
  return render(
    <AppRouterContext.Provider value={mockRouter}>
      {ui}
    </AppRouterContext.Provider>,
  );
}

let mockWorkspace = {
  target: {
    id: 'target-1',
    organizationId: 'org-1',
    projectId: 'soldeck-sandbox',
    displayName: 'Sandbox',
    defaultRegion: 'us-central1',
    status: 'healthy' as const,
    diagnostics: [],
  },
  environment: {
    id: 'env-1',
    organizationId: 'org-1',
    applicationId: 'app-1',
    cloudTargetId: 'target-1',
    name: 'default',
    protectionTier: 'standard' as 'standard' | 'protected',
  },
  protectedEnvironment: false,
  notify: notifyMock,
  locked: false,
  lockReason: null as string | null,
  managed: [],
  teardowns: [],
  requestTeardown: vi.fn(),
};

vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({
  useWorkspace: () => mockWorkspace,
}));

const defaultEnv: ProjectEnvironmentItem = {
  id: 'env-1',
  organizationId: 'org-1',
  applicationId: 'app-1',
  cloudTargetId: 'target-1',
  name: 'default',
  protectionTier: 'standard',
  applicationName: 'soldeck-sandbox',
  isDefault: true,
};

const prodEnv: ProjectEnvironmentItem = {
  id: 'env-2',
  organizationId: 'org-1',
  applicationId: 'app-1',
  cloudTargetId: 'target-1',
  name: 'production',
  protectionTier: 'protected',
  applicationName: 'soldeck-sandbox',
  isDefault: false,
};

const stagingEnv: ProjectEnvironmentItem = {
  id: 'env-3',
  organizationId: 'org-1',
  applicationId: 'app-1',
  cloudTargetId: 'target-1',
  name: 'staging',
  protectionTier: 'standard',
  applicationName: 'soldeck-sandbox',
  isDefault: false,
};

beforeEach(() => {
  pushMock.mockReset();
  refreshMock.mockReset();
  notifyMock.mockReset();
  mockWorkspace = {
    ...mockWorkspace,
    environment: {
      id: 'env-1',
      organizationId: 'org-1',
      applicationId: 'app-1',
      cloudTargetId: 'target-1',
      name: 'default',
      protectionTier: 'standard',
    },
    protectedEnvironment: false,
    locked: false,
    lockReason: null,
    managed: [],
  };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** The reason a GatedButton is blocked, or null when it is usable. */
function blocked(button: HTMLElement): string | null {
  if (button.getAttribute('aria-disabled') !== 'true' && !(button as HTMLButtonElement).disabled) return null;
  return button.closest('[data-gated]')?.getAttribute('title') ?? '';
}

describe('EnvironmentManagement', () => {
  it('lists environments with markers, Open and Settings links, and renames an environment via PATCH', async () => {
    let list = [defaultEnv, prodEnv];
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });
      if (url === '/api/cloud-targets/target-1/environments' && method === 'GET') {
        return Response.json({ environments: list });
      }
      if (url === '/api/environments/env-2' && method === 'PATCH') {
        const renamed = { ...prodEnv, name: body.name };
        list = [defaultEnv, renamed];
        return Response.json(renamed);
      }
      return Response.json({ error: 'Unexpected call' }, { status: 500 });
    }));

    renderWithRouter(<EnvironmentManagement />);
    expect(await screen.findByText('production')).toBeTruthy();

    // Markers, an Open link for the non-current environment, and a Settings link on every row.
    expect(screen.getByText('Current')).toBeTruthy();
    expect(screen.getByText('Default')).toBeTruthy();
    expect(screen.getByText('Protected')).toBeTruthy();
    const openLinks = screen.getAllByRole('link', { name: /^Open/ });
    expect(openLinks).toHaveLength(1);
    expect(openLinks[0].getAttribute('href')).toBe('/projects/target-1/environments/env-2');
    expect(screen.getByRole('link', { name: 'Settings for production' }).getAttribute('href'))
      .toBe('/projects/target-1/environments/env-2?tab=settings&section=environment');
    expect(screen.getByRole('link', { name: 'Settings for default' }).getAttribute('href'))
      .toBe('/projects/target-1/environments/env-1?tab=settings&section=environment');

    // Rename production -> prod-eu
    fireEvent.click(screen.getByRole('button', { name: 'Rename production' }));
    const dialog = screen.getByRole('dialog');
    const nameInput = within(dialog).getByLabelText('Environment name') as HTMLInputElement;
    expect(nameInput.value).toBe('production');
    const saveBtn = within(dialog).getByRole('button', { name: 'Save name' }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true); // unchanged

    fireEvent.change(nameInput, { target: { value: 'prod-eu' } });
    expect(saveBtn.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(saveBtn);
    });

    expect(calls).toContainEqual({
      url: '/api/environments/env-2',
      method: 'PATCH',
      body: { name: 'prod-eu' },
    });
    expect(notifyMock).toHaveBeenCalledWith(expect.objectContaining({ tone: 'success', title: 'Environment renamed' }));
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('prod-eu')).toBeTruthy();
  });

  it('offers no Delete here: deleting lives only in each environment\'s own Settings danger zone', async () => {
    const methods: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      methods.push(init?.method ?? 'GET');
      return Response.json({ environments: [defaultEnv, stagingEnv] });
    }));

    {
      for (const scope of ['project', 'environment'] as const) {
        (mockWorkspace as Record<string, unknown>).scope = scope;
        renderWithRouter(<EnvironmentManagement />);
        expect(await screen.findByText('staging')).toBeTruthy();
        expect(screen.queryByRole('button', { name: /Delete/i })).toBeNull();
        expect(screen.queryByText(/to confirm/)).toBeNull();
        expect(screen.getByRole('link', { name: 'Settings for staging' }).getAttribute('href'))
          .toBe('/projects/target-1/environments/env-3?tab=settings&section=environment');
        cleanup();
      }
    }
    delete (mockWorkspace as Record<string, unknown>).scope;
    expect(methods.every(method => method === 'GET')).toBe(true);
  });

  it('offers New environment (never gated: Soldeck records only) and disables Rename and New environment while disconnected', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/cloud-targets/target-1/environments' && (!init?.method || init.method === 'GET')) {
        return Response.json({ environments: [defaultEnv, stagingEnv] });
      }
      if (url === '/api/cloud-targets/target-1/environments' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        return Response.json({ ...stagingEnv, id: 'env-new', name: body.name, protectionTier: body.protectionTier }, { status: 201 });
      }
      return Response.json({});
    }));

    // New environment opens from Settings > Environments
    renderWithRouter(<EnvironmentManagement />);
    expect(await screen.findByText('staging')).toBeTruthy();
    expect(screen.queryByText(/environment switcher in the header/i)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'New environment' }));
    const createDialog = screen.getByRole('dialog');
    fireEvent.change(within(createDialog).getByLabelText('Name'), { target: { value: 'qa' } });
    await act(async () => {
      fireEvent.click(within(createDialog).getByRole('button', { name: 'Create environment' }));
    });
    expect(pushMock).toHaveBeenCalledWith('/projects/target-1/environments/env-new?tab=settings');
    cleanup();

    // Disconnected: Rename and New environment are disabled with a visible reason; Settings stays reachable.
    renderWithRouter(<EnvironmentManagement disconnected />);
    expect(await screen.findByText('staging')).toBeTruthy();
    expect(blocked(screen.getByRole('button', { name: 'New environment' }))).toMatch(/Reconnect/);
    expect(blocked(screen.getByRole('button', { name: 'Rename default' }))).toMatch(/Reconnect/);
    expect(screen.queryByRole('button', { name: 'Delete default' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Settings for default' })).toBeTruthy();
    expect(screen.getAllByText('Reconnect this project first.').length).toBeGreaterThanOrEqual(1);
  });

  it('keeps Rename available on a Protected environment and blocks it only for the workspace lock', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ environments: [defaultEnv, prodEnv] })));

    mockWorkspace.locked = true;
    mockWorkspace.lockReason = 'A structural change is in progress.';
    renderWithRouter(<EnvironmentManagement />);
    expect(await screen.findByText('production')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Delete/i })).toBeNull();
    expect(blocked(screen.getByRole('button', { name: 'Rename production' }))).toBeNull();
    expect(screen.queryByText(/administrator/i)).toBeNull();

    expect(blocked(screen.getByRole('button', { name: 'Rename default' }))).toBe('A structural change is in progress.');
    expect(screen.getAllByText('A structural change is in progress.').length).toBeGreaterThanOrEqual(1);
  });

  it('shows Environments as its own Project settings section, without redundant pointer links', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/environments')) return Response.json({ environments: [defaultEnv, prodEnv] });
      if (url.endsWith('/discovery-schedule')) {
        return Response.json({
          cloudTargetId: 'target-1',
          enabled: false,
          intervalMinutes: 1440,
          nextRunAt: null,
          lastEnqueuedAt: null,
          lastDiscoveryId: null,
          updatedAt: '2026-12-03T10:00:00.000Z',
        });
      }
      return Response.json({});
    }));

    (mockWorkspace as Record<string, unknown>).settingsFocus = { section: 'environments', nonce: 1 };
    try {
      const { container } = renderWithRouter(
        <IamProvider targetId="target-1">
          <SettingsTab scope="project" />
        </IamProvider>,
      );
      expect(await screen.findByText('production')).toBeTruthy();

      // One section at a time: Environments, reached from the Project settings sub-navigation.
      const sectionIds = [...container.querySelectorAll('section[id]')].map(el => el.id);
      expect(sectionIds).toEqual(['environments']);
      const environmentsSection = container.querySelector('#environments')!;
      expect(within(environmentsSection as HTMLElement).getByText('production')).toBeTruthy();
      expect(within(screen.getByRole('navigation', { name: 'Project settings sections' }))
        .getByRole('link', { name: 'Environments' }).getAttribute('aria-current')).toBe('page');
      expect(screen.queryByRole('link', { name: 'Open Cost & Billing tab' })).toBeNull();
    } finally {
      delete (mockWorkspace as Record<string, unknown>).settingsFocus;
    }
  });
});

describe('Delete environment: only in the environment Settings danger zone, with every guard', () => {
  function useEnvironments(list: ProjectEnvironmentItem[]) {
    (mockWorkspace as Record<string, unknown>).environments = list;
    (mockWorkspace as Record<string, unknown>).liveItems = [];
  }
  afterEach(() => {
    delete (mockWorkspace as Record<string, unknown>).environments;
  });

  function deleteButton() {
    return screen.getByRole('button', { name: 'Delete environment' }) as HTMLButtonElement;
  }

  it('requires the typed environment name, shows server refusals inline, and returns to the project on success', async () => {
    useEnvironments([defaultEnv, stagingEnv]);
    const deletes: Array<{ url: string; body: unknown }> = [];
    let attempts = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        deletes.push({ url: String(input), body: JSON.parse(String(init.body)) });
        attempts += 1;
        return attempts === 1
          ? Response.json({ error: 'Tear down active Managed Resources before deleting this environment.' }, { status: 409 })
          : Response.json({ deleted: true });
      }
      return Response.json({});
    }));

    renderWithRouter(<DangerZone scope="environment" />);
    fireEvent.click(deleteButton());
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/Resources in GCP are not touched\./)).toBeTruthy();
    // Nothing is left to tear down here, so the dialog does not ask for it (round 14).
    expect(document.body.textContent).not.toMatch(/Tear down all resources first/);
    const confirm = within(dialog).getByRole('button', { name: 'Delete environment' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    const input = within(dialog).getByRole('textbox');
    fireEvent.change(input, { target: { value: 'defaul' } });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(input, { target: { value: 'default' } });
    expect(confirm.disabled).toBe(false);

    await act(async () => { fireEvent.click(confirm); });
    expect(within(dialog).getByRole('alert').textContent).toContain('Tear down active Managed Resources before deleting this environment.');
    expect(pushMock).not.toHaveBeenCalled();

    await act(async () => { fireEvent.click(confirm); });
    expect(deletes[0]).toEqual({ url: '/api/environments/env-1', body: { confirmationText: 'default' } });
    expect(notifyMock).toHaveBeenCalledWith(expect.objectContaining({ tone: 'success', title: 'Environment deleted' }));
    expect(pushMock).toHaveBeenCalledWith('/projects/target-1');
  });

  it('does not block an environment that still has resources: it says what happens and the server asks first', async () => {
    useEnvironments([defaultEnv, stagingEnv]);
    Object.assign(mockWorkspace, { managed: [{ id: 'svc-1', name: 'web', resourceType: 'service' }] });
    const unregister = setOverrideConfirmHandler(async () => true);
    try {
      const bodies: unknown[] = [];
      vi.stubGlobal('fetch', vi.fn(async (_input: string | URL, init?: RequestInit) => {
        if (init?.method !== 'DELETE') return Response.json({});
        bodies.push(JSON.parse(String(init.body)));
        return bodies.length === 1
          ? Response.json({ error: 'Confirm', code: 'confirmation_required',
            warnings: [{ code: 'in_use', message: 'The default environment still has resources.' }] }, { status: 409 })
          : Response.json({ deleted: true });
      }));
      renderWithRouter(<DangerZone scope="environment" />);
      const note = 'Soldeck still manages 1 resource here. They keep running in GCP, and Soldeck stops managing them.';
      expect(screen.getByText(note)).toBeTruthy();
      expect(deleteButton().disabled).toBe(false);
      fireEvent.click(deleteButton());
      const dialog = screen.getByRole('dialog');
      expect(within(dialog).getByText(note)).toBeTruthy();
      fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'default' } });
      await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Delete environment' })); });
      expect(bodies).toEqual([{ confirmationText: 'default' }, { confirmationText: 'default', confirmOverrides: ['in_use'] }]);
      expect(pushMock).toHaveBeenCalledWith('/projects/target-1');
    } finally {
      unregister();
      delete (mockWorkspace as Record<string, unknown>).managed;
    }
  });

  it.each([
    ['a locked workspace', { locked: true, lockReason: 'A structural change is in progress.' }, 'A structural change is in progress.'],
  ])('disables Delete environment for %s with a visible reason', (_label, overrides, reason) => {
    useEnvironments([defaultEnv, stagingEnv]);
    Object.assign(mockWorkspace, overrides);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
    renderWithRouter(<DangerZone scope="environment" />);
    expect(blocked(deleteButton())).toBe(reason);
    expect(screen.getAllByText(reason).length).toBeGreaterThanOrEqual(1);
    fireEvent.click(deleteButton());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('does not block the only environment of a project: it says what happens and the server asks first', async () => {
    useEnvironments([defaultEnv]);
    const unregister = setOverrideConfirmHandler(async () => true);
    try {
      const bodies: unknown[] = [];
      vi.stubGlobal('fetch', vi.fn(async (_input: string | URL, init?: RequestInit) => {
        if (init?.method !== 'DELETE') return Response.json({});
        bodies.push(JSON.parse(String(init.body)));
        return bodies.length === 1
          ? Response.json({ error: 'Confirm', code: 'confirmation_required',
            warnings: [{ code: 'only_environment', message: 'default is the only environment of this project.' }] }, { status: 409 })
          : Response.json({ deleted: true });
      }));
      renderWithRouter(<DangerZone scope="environment" />);
      const note = 'This is the only environment of this project. Soldeck makes a new empty one the next time you open the project.';
      expect(screen.getByText(note)).toBeTruthy();
      expect(blocked(deleteButton())).toBeNull();
      fireEvent.click(deleteButton());
      const dialog = screen.getByRole('dialog');
      expect(within(dialog).getByText(note)).toBeTruthy();
      fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'default' } });
      await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Delete environment' })); });
      expect(bodies).toEqual([{ confirmationText: 'default' }, { confirmationText: 'default', confirmOverrides: ['only_environment'] }]);
      expect(pushMock).toHaveBeenCalledWith('/projects/target-1');
    } finally {
      unregister();
    }
  });

  it('deletes an environment of a disconnected project too (only Soldeck\'s own records change)', async () => {
    useEnvironments([defaultEnv]);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ deleted: true })));
    renderWithRouter(<DangerZone scope="environment" disconnected />);
    expect(blocked(deleteButton())).toBeNull();
    expect(screen.getByText('This is the only environment of this project. Without it, Soldeck no longer lists the project.')).toBeTruthy();
    fireEvent.click(deleteButton());
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'default' } });
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Delete environment' })); });
    // Nothing is left to show for the project.
    expect(pushMock).toHaveBeenCalledWith('/');
  });

  it('lets you delete a Protected environment with the typed name (no Soldeck role)', () => {
    useEnvironments([defaultEnv, prodEnv]);
    Object.assign(mockWorkspace, { protectedEnvironment: true });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
    renderWithRouter(<DangerZone scope="environment" />);
    expect(deleteButton().disabled).toBe(false);
  });

  it('shows no Delete environment in the project-level danger zone', () => {
    useEnvironments([defaultEnv, stagingEnv]);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
    renderWithRouter(<DangerZone scope="project" />);
    expect(screen.queryByRole('button', { name: 'Delete environment' })).toBeNull();
  });
});
