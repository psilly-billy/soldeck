// @vitest-environment jsdom
import type { ReactElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AppRouterContext, type AppRouterInstance,
} from '../apps/web/node_modules/next/dist/shared/lib/app-router-context.shared-runtime';
import type { CloudTargetIam, DiscoverySchedule, EnvironmentTeardownRun } from '../packages/core/src';
import { DiscoveryScheduleControls } from '../apps/web/src/components/workspace/discovery-schedule-controls';
import { IamProvider } from '../apps/web/src/components/workspace/iam-context';
import { ProjectNameEditor, projectNameProblem } from '../apps/web/src/components/workspace/project-name-editor';
import { SettingsTab } from '../apps/web/src/components/workspace/settings-tab';
import { resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { ALL_CHECKED_PERMISSIONS, summarizeProjectAccess } from '../packages/core/src/gcp-permissions';
import { API_OFF_NOTES } from '../packages/core/src/verification-notes';
import type { SettingsFocus } from '../apps/web/src/components/workspace/workspace-context';

const { refreshMock, notifyMock, openSettingsMock } = vi.hoisted(() => ({
  refreshMock: vi.fn(),
  notifyMock: vi.fn(),
  openSettingsMock: vi.fn(),
}));

const mockRouter: AppRouterInstance = {
  back: vi.fn(),
  forward: vi.fn(),
  refresh: refreshMock,
  push: vi.fn(),
  replace: vi.fn(),
  prefetch: vi.fn(),
  bfcacheId: 'test-bfcache',
};

const mockWorkspace = {
  target: {
    id: 'target-1',
    organizationId: 'org-1',
    projectId: 'example-project',
    displayName: 'Sandbox',
    defaultRegion: 'us-central1',
    status: 'healthy' as 'healthy' | 'verifying' | 'failed',
    diagnostics: [] as string[],
  },
  environment: {
    id: 'env-1',
    organizationId: 'org-1',
    applicationId: 'app-1',
    cloudTargetId: 'target-1',
    name: 'prod',
    protectionTier: 'protected' as 'standard' | 'protected',
  },
  protectedEnvironment: true,
  notify: notifyMock,
  locked: false,
  lockReason: null as string | null,
  managed: [],
  teardowns: [] as EnvironmentTeardownRun[],
  liveItems: [] as Array<{ id: string }>,
  requestTeardown: vi.fn(),
  settingsFocus: null as SettingsFocus | null,
  openSettings: openSettingsMock,
  setTab: vi.fn(),
};

function focusSection(section: SettingsFocus['section']) {
  mockWorkspace.settingsFocus = { section, nonce: Date.now() };
}

function subNav(name: string) {
  return within(screen.getByRole('navigation', { name }));
}

vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({
  useWorkspace: () => mockWorkspace,
}));

const sampleIam: CloudTargetIam = {
  cloudTargetId: 'target-1',
  projectId: 'example-project',
  onboardingRequired: false,
  apis: { status: 'available', stale: false, observedAt: '2026-12-02T12:00:00.000Z', data: {} },
  policy: {
    status: 'available',
    stale: false,
    observedAt: '2026-12-02T12:00:00.000Z',
    data: {
      version: 3,
      etag: 'etag-1',
      bindings: [
        {
          role: 'roles/editor',
          members: [
            'serviceAccount:123456789012@cloudservices.gserviceaccount.com',
            'user:admin@example.com',
          ],
        },
      ],
    },
  },
  serviceAccounts: {
    status: 'available',
    stale: false,
    observedAt: '2026-12-02T12:00:00.000Z',
    data: [{ email: 'app@example-project.iam.gserviceaccount.com', uniqueId: '1', displayName: 'App', disabled: false }],
  },
  viewer: { directBindings: [], caveat: 'Direct project bindings only.' },
  protectedEnvironments: [{ id: 'env-1', name: 'prod' }],
  warnings: [],
  observedAt: '2026-12-02T12:00:00.000Z',
  attemptedAt: '2026-12-02T12:00:00.000Z',
  nextCheckAt: null,
};

function stubSettingsFetch(onPost?: (url: string) => void) {
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method === 'POST') onPost?.(url);
    if (url.endsWith('/iam')) return Response.json(sampleIam);
    if (url.endsWith('/apis')) {
      return Response.json({
        cloudTargetId: 'target-1',
        projectId: 'example-project',
        services: [
          { serviceName: 'serviceusage.googleapis.com', title: 'Service Usage API', state: 'ENABLED' },
          { serviceName: 'run.googleapis.com', title: 'Cloud Run Admin API', state: 'ENABLED' },
        ],
        complete: true,
        protectedEnvironments: [{ id: 'env-1', name: 'prod' }],
      });
    }
    if (url.endsWith('/environments')) return Response.json({ environments: [] });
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
    if (url === '/api/cloud-targets/target-1' && method === 'POST') {
      return new Response(null, { status: 202 });
    }
    return Response.json({});
  }));
}

/**
 * Soldeck's project as the server gives it on router.refresh(): the connection check makes it
 * `verifying` with no notes at once, and the second refresh after that shows it healthy with
 * `after` notes. Each refresh renders the tab again with what the server has.
 */
function serverTarget(after: string[]) {
  let verifyingReads = 0;
  let view: ReturnType<typeof renderWithProviders> | null = null;
  refreshMock.mockImplementation(() => {
    if (mockWorkspace.target.status === 'verifying' && ++verifyingReads > 1) {
      mockWorkspace.target = { ...mockWorkspace.target, status: 'healthy', diagnostics: after };
    }
    view?.rerender(
      <AppRouterContext.Provider value={mockRouter}><IamProvider targetId="target-1"><SettingsTab scope="project" /></IamProvider></AppRouterContext.Provider>,
    );
  });
  return {
    /** The check's POST reached Soldeck. */
    checkStarted() {
      mockWorkspace.target = { ...mockWorkspace.target, status: 'verifying', diagnostics: [] };
      verifyingReads = 0;
    },
    render() {
      view = renderWithProviders(<SettingsTab scope="project" />);
      return view;
    },
  };
}

function renderWithProviders(ui: ReactElement) {
  return render(
    <AppRouterContext.Provider value={mockRouter}>
      <IamProvider targetId="target-1">
        {ui}
      </IamProvider>
    </AppRouterContext.Provider>,
  );
}

beforeEach(() => {
  refreshMock.mockReset();
  notifyMock.mockReset();
  openSettingsMock.mockReset();
  mockWorkspace.settingsFocus = null;
  mockWorkspace.teardowns = [];
  mockWorkspace.target.diagnostics = [];
  mockWorkspace.target.status = 'healthy';
  resetProjectAccessCache();
  window.history.replaceState(null, '', '/projects/target-1/environments/env-1?tab=settings');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('SettingsTab scope split and sub-navigation', () => {
  it('Environment settings: a sub-nav of General, Change protection, Image cleanup and Danger zone, one section at a time', async () => {
    stubSettingsFetch();
    const { container, rerender } = renderWithProviders(<SettingsTab scope="environment" />);

    const nav = subNav('Environment settings sections');
    const links = nav.getAllByRole('link');
    expect(links.map(link => link.textContent)).toEqual(['General', 'Change protection', 'Image cleanup', 'Danger zone']);
    expect(links.map(link => link.getAttribute('href'))).toEqual([
      '/projects/target-1/environments/env-1?tab=settings&section=environment',
      '/projects/target-1/environments/env-1?tab=settings&section=protection',
      '/projects/target-1/environments/env-1?tab=settings&section=images',
      '/projects/target-1/environments/env-1?tab=settings&section=danger',
    ]);
    // No section asked for: the first one, and only it, is shown.
    expect(nav.getByRole('link', { name: 'General' }).getAttribute('aria-current')).toBe('page');
    expect([...container.querySelectorAll('section[id]')].map(el => el.id)).toEqual(['environment']);
    expect(screen.getByRole('heading', { level: 2, name: /General/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Rename/i })).toBeTruthy();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Tear down all resources' })).toBeNull();

    // A click asks the workspace for the section (which writes ?section=).
    fireEvent.click(nav.getByRole('link', { name: 'Danger zone' }));
    expect(openSettingsMock).toHaveBeenCalledWith('danger');

    focusSection('danger');
    rerender(<AppRouterContext.Provider value={mockRouter}><IamProvider targetId="target-1"><SettingsTab scope="environment" /></IamProvider></AppRouterContext.Provider>);
    expect(subNav('Environment settings sections').getByRole('link', { name: 'Danger zone' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('heading', { level: 2, name: 'Danger zone' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Tear down all resources' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Delete environment' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Rename/i })).toBeNull();

    // Project-only controls never appear here, and the old pointer row to Project settings is gone.
    expect(screen.queryByRole('button', { name: 'Check connection' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Disconnect project' })).toBeNull();
    expect(screen.queryByText('Soldeck execution permissions')).toBeNull();
    expect(screen.queryByText(/live in/)).toBeNull();
  });

  it('Project settings: Connection, Sync schedule, Environments and Danger zone; Check connection still works', async () => {
    const posts: string[] = [];
    stubSettingsFetch(url => posts.push(url));
    const { container } = renderWithProviders(<SettingsTab scope="project" />);

    const nav = subNav('Project settings sections');
    expect(nav.getAllByRole('link').map(link => link.textContent)).toEqual(['Connection', 'Sync schedule', 'Environments', 'Danger zone']);
    expect(nav.getByRole('link', { name: 'Sync schedule' }).getAttribute('href'))
      .toBe('/projects/target-1?tab=settings&section=sync&env=env-1');
    expect([...container.querySelectorAll('section[id]')].map(el => el.id)).toEqual(['project']);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Check connection' }));
    });
    expect(posts).toContain('/api/cloud-targets/target-1');
    expect(notifyMock).toHaveBeenCalledWith(expect.objectContaining({ title: 'Connection check started' }));

    // Nothing Soldeck needs is off: no button to turn APIs on.
    expect(screen.queryByRole('button', { name: 'Turn on the APIs Soldeck needs' })).toBeNull();

    // Pointer rows that only link elsewhere are removed.
    expect(screen.queryByRole('link', { name: 'Open Cost & Billing tab' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Go to Danger zone' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Disconnect in Danger zone' })).toBeNull();
  });

  it('Connection: needed APIs off offers "Turn on the APIs Soldeck needs"; only the click turns them on, then the new check\'s result is shown', async () => {
    const SUMMARY = 'Your Google account has full control in example-project.';
    mockWorkspace.target.diagnostics = [SUMMARY, API_OFF_NOTES['secretmanager.googleapis.com']];
    const server = serverTarget([SUMMARY]);
    const enables: string[] = [];
    const posts: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (method === 'POST') posts.push(url);
      if (url.endsWith('/access')) {
        return Response.json({ project: { cloudTargetId: 'target-1', projectId: 'example-project', name: 'Sandbox' },
          access: summarizeProjectAccess('example-project', ALL_CHECKED_PERMISSIONS, 'you@example.com') });
      }
      if (url === '/api/cloud-targets/target-1/apis/enable') {
        enables.push(JSON.parse(String(init?.body)).serviceName);
        return Response.json({ status: 'enabled' });
      }
      if (url === '/api/cloud-targets/target-1/apis') {
        return Response.json({ cloudTargetId: 'target-1', projectId: 'example-project', complete: true, services: [
          'serviceusage.googleapis.com', 'cloudresourcemanager.googleapis.com', 'storage.googleapis.com', 'run.googleapis.com', 'sqladmin.googleapis.com',
        ].map(serviceName => ({ serviceName, title: serviceName, state: 'ENABLED' })) });
      }
      if (url === '/api/cloud-targets/target-1' && method === 'POST') {
        server.checkStarted();
        return new Response(null, { status: 202 });
      }
      return Response.json({});
    }));
    server.render();
    const button = await screen.findByRole('button', { name: 'Turn on the APIs Soldeck needs' });
    expect(screen.getByTestId('needed-apis-line').textContent).toBe('This turns on Secret Manager in this project.');
    expect(posts).toEqual([]);
    await act(async () => { fireEvent.click(button); });
    // The page is read again only once Soldeck started the check: it shows the check running, the run's lines stay.
    await waitFor(() => expect(refreshMock).toHaveBeenCalled());
    expect(posts.filter(url => url === '/api/cloud-targets/target-1')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Checking connection…' })).toBeTruthy();
    expect(screen.getByTestId('setup-apis').textContent).toContain('Secret Manager turned on');
    // The tab reads the project again while it is checked, and shows the new result.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check connection' })).toBeTruthy(), { timeout: 5000 });
    expect(screen.queryByTestId('connection-problems')).toBeNull();
    expect(screen.getByText(SUMMARY)).toBeTruthy();
    expect(screen.queryByTestId('turn-on-needed-apis')).toBeNull();
    expect(enables).toEqual(['secretmanager.googleapis.com']);
    expect(posts.filter(url => url === '/api/cloud-targets/target-1')).toHaveLength(1);
  });

  it('Connection: "Check connection" shows "Checking…" until the check ends, then its result (no reload needed)', async () => {
    mockWorkspace.target.diagnostics = ['Your Google account has full control in example-project.', API_OFF_NOTES['run.googleapis.com']];
    const server = serverTarget(['Your Google account has full control in example-project.']);
    const posts: string[] = [];
    stubSettingsFetch(url => {
      posts.push(url);
      if (url === '/api/cloud-targets/target-1') server.checkStarted();
    });
    server.render();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check connection' })); });
    expect(posts).toContain('/api/cloud-targets/target-1');
    expect(screen.getByRole('button', { name: 'Checking connection…' })).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check connection' })).toBeTruthy(), { timeout: 5000 });
    expect(screen.queryByTestId('connection-problems')).toBeNull();
  });

  it('Connection: billing refused: no check runs, the billing outcome stays and the button stays', async () => {
    mockWorkspace.target.diagnostics = ['Your Google account has full control in example-project.', API_OFF_NOTES['run.googleapis.com']];
    serverTarget([]);
    const posts: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if ((init?.method ?? 'GET') === 'POST') posts.push(url);
      if (url.endsWith('/access')) {
        return Response.json({ project: { cloudTargetId: 'target-1', projectId: 'example-project', name: 'Sandbox' },
          access: summarizeProjectAccess('example-project', ALL_CHECKED_PERMISSIONS, 'you@example.com') });
      }
      if (url === '/api/cloud-targets/target-1/apis/enable') {
        return Response.json({ error: 'Needs billing.', code: 'billing_required' }, { status: 400 });
      }
      if (url === '/api/cloud-targets/target-1/apis') {
        return Response.json({ cloudTargetId: 'target-1', projectId: 'example-project', complete: true,
          services: [{ serviceName: 'serviceusage.googleapis.com', title: 'x', state: 'ENABLED' }] });
      }
      return Response.json({});
    }));
    renderWithProviders(<SettingsTab scope="project" />);
    const button = await screen.findByRole('button', { name: 'Turn on the APIs Soldeck needs' });
    await act(async () => { fireEvent.click(button); });
    expect((await screen.findByTestId('setup-billing-wait')).textContent).toContain('Cloud Run turns on once the project has billing.');
    expect(posts).toEqual(['/api/cloud-targets/target-1/apis/enable']);
    expect(refreshMock).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Turn on the APIs Soldeck needs' })).toBeTruthy();
  });

  it.each([
    ['sync', /Sync schedule/],
    ['environments', /Environments/],
    ['danger', /Danger zone/],
  ] as const)('Project settings opens the %s section with its heading', async (section, heading) => {
    stubSettingsFetch();
    focusSection(section);
    const { container } = renderWithProviders(<SettingsTab scope="project" />);
    expect([...container.querySelectorAll('section[id]')].map(el => el.id)).toEqual([section]);
    expect(screen.getByRole('heading', { level: 2, name: heading })).toBeTruthy();
    expect(subNav('Project settings sections').getByRole('link', { current: 'page' }).textContent)
      .toBe({ sync: 'Sync schedule', environments: 'Environments', danger: 'Danger zone' }[section]);
    if (section === 'danger') {
      // Project Danger zone has Disconnect project and NOT environment teardown/delete.
      expect(screen.getByRole('button', { name: 'Disconnect project' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Tear down all resources' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Delete environment' })).toBeNull();
    }
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Check connection' })).toBeNull());
  });

  it('falls back to the first section for one the scope does not have', () => {
    stubSettingsFetch();
    focusSection('protection');
    const { container } = renderWithProviders(<SettingsTab scope="project" />);
    expect([...container.querySelectorAll('section[id]')].map(el => el.id)).toEqual(['project']);
  });

  it('disables protection radios and Tear down all resources with visible reasons while disconnected, and keeps Delete environment', async () => {
    stubSettingsFetch();
    focusSection('protection');
    renderWithProviders(<SettingsTab scope="environment" disconnected />);

    const radios = screen.getAllByRole<HTMLButtonElement>('radio');
    expect(radios).toHaveLength(2);
    for (const radio of radios) {
      expect(radio.disabled).toBe(true);
    }
    expect(screen.getAllByText('Reconnect this GCP project from Projects to change protection settings.').length).toBeGreaterThanOrEqual(1);

    cleanup();
    focusSection('danger');
    renderWithProviders(<SettingsTab scope="environment" disconnected />);
    const teardownBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'Tear down all resources' });
    expect(teardownBtn.getAttribute('aria-disabled')).toBe('true');
    expect(screen.getAllByText('Reconnect this GCP project from Projects to tear down this environment.').length).toBeGreaterThanOrEqual(1);

    // Deleting the environment only changes Soldeck's own records, so it stays available.
    const deleteBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'Delete environment' });
    expect(deleteBtn.getAttribute('aria-disabled')).not.toBe('true');
    expect(deleteBtn.disabled).toBe(false);
    expect(screen.queryByText('Reconnect this GCP project from Projects to delete this environment.')).toBeNull();
  });

  it.each([
    ['access', '/projects/target-1?tab=access&env=env-1'],
    ['apis', '/projects/target-1?tab=apis&env=env-1'],
    ['project', '/projects/target-1?tab=settings&section=project&env=env-1'],
  ] as const)('sends the Project-area section %s asked for on Environment settings to %s', async (section, expected) => {
    stubSettingsFetch();
    (mockRouter.replace as ReturnType<typeof vi.fn>).mockReset();
    focusSection(section);

    renderWithProviders(<SettingsTab scope="environment" />);

    await waitFor(() => {
      expect(mockRouter.replace).toHaveBeenCalledWith(expected);
    });
  });

  it('opens the Access or APIs tab when Project settings is asked for those sections', () => {
    stubSettingsFetch();
    mockWorkspace.setTab.mockReset();
    focusSection('apis');
    renderWithProviders(<SettingsTab scope="project" />);
    expect(mockWorkspace.setTab).toHaveBeenCalledWith('apis');
  });

  it('keeps danger and environment on Environment settings without redirecting', async () => {
    stubSettingsFetch();
    (mockRouter.replace as ReturnType<typeof vi.fn>).mockReset();
    focusSection('danger');

    renderWithProviders(<SettingsTab scope="environment" />);
    expect(mockRouter.replace).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Tear down all resources' })).toBeTruthy();
  });
});

describe('DangerZone post-teardown leftovers display', () => {
  it('shows retained shared images instead of "No billable resources remaining" and displays failure reasons', async () => {
    stubSettingsFetch();
    const sharedDigest = 'us-central1-docker.pkg.dev/example-project/soldeck/api@sha256:' + 'a'.repeat(64);
    const failedArchive = 'gs://shared-source/soldeck-github-app/example-project/org-1/dep-1/src.tar.gz#99';

    mockWorkspace.teardowns = [
      {
        id: 'td-kept',
        organizationId: 'org-1',
        environmentId: 'env-1',
        status: 'destroyed',
        destroyPreview: 'Destroy preview text',
        postAuditItems: [{
          resourceType: 'service',
          nativeName: sharedDigest,
          region: 'us-central1',
          ownership: 'managed',
          billable: false,
          driftOrOrphan: false,
          environmentId: 'env-1',
          notes: 'Kept: Artifact Registry image digest is still referenced by another Environment deployment.',
        }],
        remainingBillableCount: 0,
        errorMessage: null,
        createdAt: '2026-12-03T10:00:00.000Z',
        completedAt: '2026-12-03T10:01:00.000Z',
      },
      {
        id: 'td-failed',
        organizationId: 'org-1',
        environmentId: 'env-1',
        status: 'failed',
        destroyPreview: 'Destroy preview text',
        postAuditItems: [{
          resourceType: 'bucket',
          nativeName: failedArchive,
          region: 'us-central1',
          ownership: 'managed',
          billable: true,
          driftOrOrphan: true,
          environmentId: 'env-1',
          notes: 'Could not delete staged GitHub source archive during teardown: Permission denied (storage.objects.delete).',
        }],
        remainingBillableCount: 1,
        errorMessage: 'Post-teardown audit detected 1 remaining billable resource(s) in Environment "prod".',
        createdAt: '2026-12-03T09:00:00.000Z',
        completedAt: '2026-12-03T09:01:00.000Z',
      },
    ];

    focusSection('danger');
    renderWithProviders(<SettingsTab googleEmail="admin@example.com" />);
    await screen.findByText('Teardown history');

    // Kept shared image shows "1 item retained", NOT "No billable resources remaining".
    expect(screen.queryByText('No billable resources remaining')).toBeNull();
    const keptRowButton = screen.getByRole('button', { name: /1 item retained/i });
    const failedRowButton = screen.getByRole('button', { name: /1 billable resource remaining/i });

    fireEvent.click(keptRowButton);
    expect(screen.getByText(sharedDigest)).toBeTruthy();
    expect(screen.getByText(/Kept: Artifact Registry image digest is still referenced/i)).toBeTruthy();

    fireEvent.click(failedRowButton);
    expect(screen.getByText(failedArchive)).toBeTruthy();
    expect(screen.getByText(/Permission denied \(storage\.objects\.delete\)/i)).toBeTruthy();
    // Legacy rows without artifactKind still fall back to RESOURCE_KINDS labels.
    expect(screen.getByText(sharedDigest).closest('li')?.textContent).toContain('Service');
    expect(screen.getByText(failedArchive).closest('li')?.textContent).toContain('Bucket');
  });

  it('never calls a discarded teardown or one without a scan a clean cost scan', async () => {
    stubSettingsFetch();
    const base = {
      organizationId: 'org-1', environmentId: 'env-1', destroyPreview: 'Destroy preview text', postAuditItems: [],
      errorMessage: null, createdAt: '2026-12-03T10:00:00.000Z', completedAt: '2026-12-03T10:01:00.000Z',
    };
    mockWorkspace.teardowns = [
      { ...base, id: 'td-discarded', status: 'discarded', remainingBillableCount: null },
      { ...base, id: 'td-unverified', status: 'destroyed', remainingBillableCount: null, createdAt: '2026-12-03T09:00:00.000Z' },
    ];
    focusSection('danger');
    renderWithProviders(<SettingsTab googleEmail="admin@example.com" />);
    await screen.findByText('Teardown history');

    fireEvent.click(screen.getByRole('button', { name: /Discarded: nothing was destroyed/ }));
    const results = () => screen.getAllByTestId('teardown-scan-result').map(node => node.textContent);
    expect(results()).toEqual(['No scan ran. Discarding changed nothing.']);
    fireEvent.click(screen.getByRole('button', { name: /Remaining resources not verified/ }));
    expect(results()).toEqual([
      'No scan ran. Discarding changed nothing.',
      'The cost scan did not run, so what is left is not known. Run a cost scan from Cost & Billing to check.',
    ]);
    expect(screen.queryByText('The cost scan found nothing left behind.')).toBeNull();
  });

  it('labels post-teardown artifact leftovers as Image, Package, Source archive, and State object when artifactKind is set', async () => {
    stubSettingsFetch();
    const imgRef = 'us-central1-docker.pkg.dev/example-project/soldeck/api@sha256:' + 'b'.repeat(64);
    const pkgRef = 'us-central1-docker.pkg.dev/example-project/soldeck/api';
    const archiveRef = 'gs://shared-source/soldeck-github-app/example-project/org-1/dep-2/src.tar.gz#101';
    const stateRef = 'gs://soldeck-tfstate/soldeck/org-1/env-1/default.tfstate';

    mockWorkspace.teardowns = [
      {
        id: 'td-kinds',
        organizationId: 'org-1',
        environmentId: 'env-1',
        status: 'failed',
        destroyPreview: 'Destroy preview text',
        postAuditItems: [
          {
            resourceType: 'service',
            artifactKind: 'image',
            nativeName: imgRef,
            region: 'us-central1',
            ownership: 'managed',
            billable: false,
            driftOrOrphan: false,
            environmentId: 'env-1',
            notes: 'Kept: Artifact Registry image digest is still referenced by another Environment deployment.',
          },
          {
            resourceType: 'service',
            artifactKind: 'image_package',
            nativeName: pkgRef,
            region: 'us-central1',
            ownership: 'managed',
            billable: false,
            driftOrOrphan: false,
            environmentId: 'env-1',
            notes: 'Kept: Artifact Registry package still has other versions.',
          },
          {
            resourceType: 'bucket',
            artifactKind: 'source_archive',
            nativeName: archiveRef,
            region: 'us-central1',
            ownership: 'managed',
            billable: true,
            driftOrOrphan: true,
            environmentId: 'env-1',
            notes: 'Could not delete staged GitHub source archive during teardown.',
          },
          {
            resourceType: 'bucket',
            artifactKind: 'state_object',
            nativeName: stateRef,
            region: 'us-central1',
            ownership: 'managed',
            billable: true,
            driftOrOrphan: true,
            environmentId: 'env-1',
            notes: 'Could not delete OpenTofu state object during teardown.',
          },
        ],
        remainingBillableCount: 2,
        errorMessage: 'Post-teardown audit detected 2 remaining billable resource(s) in Environment "prod".',
        createdAt: '2026-12-03T11:00:00.000Z',
        completedAt: '2026-12-03T11:01:00.000Z',
      },
    ];

    focusSection('danger');
    renderWithProviders(<SettingsTab googleEmail="admin@example.com" />);
    await screen.findByText('Teardown history');
    fireEvent.click(screen.getByRole('button', { name: /2 billable resources remaining/i }));

    const imgRow = screen.getByText(imgRef).closest('li')!;
    expect(imgRow.textContent).toContain('Image');
    expect(imgRow.textContent).not.toContain('Service');

    const pkgRow = screen.getByText(pkgRef).closest('li')!;
    expect(pkgRow.textContent).toContain('Package');
    expect(pkgRow.textContent).not.toContain('Service');

    const archiveRow = screen.getByText(archiveRef).closest('li')!;
    expect(archiveRow.textContent).toContain('Source archive');
    expect(archiveRow.textContent).not.toContain('Bucket');

    const stateRow = screen.getByText(stateRef).closest('li')!;
    expect(stateRow.textContent).toContain('Soldeck record file');
    expect(stateRow.textContent).not.toContain('Bucket');
  });
});

describe('Project name in Soldeck (L9)', () => {
  it('validates like the server', () => {
    expect(projectNameProblem('')).toBe('Enter a name.');
    expect(projectNameProblem('x'.repeat(81))).toMatch(/at most 80/);
    expect(projectNameProblem('-bad')).toMatch(/Start with a letter/);
    expect(projectNameProblem(' Shop (prod) ')).toBeNull();
  });

  it('renames through PATCH /api/cloud-targets/{id} and refreshes the page', async () => {
    const fetchMock = vi.fn(async () => Response.json({ id: 'x', displayName: 'Shop prod' }));
    vi.stubGlobal('fetch', fetchMock);
    render(<AppRouterContext.Provider value={mockRouter}><ProjectNameEditor /></AppRouterContext.Provider>);
    expect(screen.getByText('Sandbox')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Rename/ }));
    const input = screen.getByLabelText('New name');
    fireEvent.change(input, { target: { value: '' } });
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('Enter a name.')).toBeTruthy();
    fireEvent.change(input, { target: { value: '  Shop prod ' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/cloud-targets/target-1');
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(String(init.body))).toEqual({ displayName: 'Shop prod' });
    expect(refreshMock).toHaveBeenCalled();
    expect(screen.getByText('Shop prod')).toBeTruthy();
  });

  it('never gates Rename (it changes only Soldeck records), except while the project is disconnected', () => {
    render(<AppRouterContext.Provider value={mockRouter}><ProjectNameEditor /></AppRouterContext.Provider>);
    expect(document.querySelector('[data-gated]')).toBeNull();
    cleanup();
    render(<AppRouterContext.Provider value={mockRouter}><ProjectNameEditor disconnected /></AppRouterContext.Provider>);
    expect(document.querySelector('[data-gated]')?.getAttribute('title')).toBe('Reconnect this GCP project from Projects to rename it.');
  });
});

describe('DiscoveryScheduleControls', () => {
  function makeSchedule(overrides: Partial<DiscoverySchedule> = {}): DiscoverySchedule {
    return {
      cloudTargetId: 'target-1',
      enabled: false,
      intervalMinutes: 1440,
      nextRunAt: null,
      lastEnqueuedAt: null,
      lastDiscoveryId: null,
      updatedAt: '2026-12-02T15:00:00.000Z',
      ...overrides,
    };
  }

  it('loads schedule, enables it, and updates scan interval', async () => {
    const patches: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input, init) => {
      if (init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body));
        patches.push(body);
        return Response.json(makeSchedule({
          enabled: body.enabled ?? true,
          intervalMinutes: body.intervalMinutes ?? 1440,
          nextRunAt: '2026-12-02T16:00:00.000Z',
        }));
      }
      return Response.json(makeSchedule());
    }));

    render(<DiscoveryScheduleControls />);
    expect(await screen.findByText('Paused')).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Enable schedule' }));
    });
    expect(patches[0]).toEqual({ enabled: true });
    expect(screen.getByText('Enabled')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Sync interval'), { target: { value: '60' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save interval' }));
    });
    expect(patches[1]).toEqual({ intervalMinutes: 60 });
  });

  it('is never gated by a role (it only changes Soldeck records), only by a disconnected project', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(makeSchedule({ enabled: true, nextRunAt: '2026-12-02T16:00:00.000Z' }))));

    const { rerender } = render(<DiscoveryScheduleControls />);
    const pauseBtn = await screen.findByRole<HTMLButtonElement>('button', { name: 'Pause schedule' });
    expect(pauseBtn.disabled).toBe(false);
    expect(screen.queryByText(/Operators and administrators/)).toBeNull();

    rerender(<DiscoveryScheduleControls disconnected />);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Pause schedule' }).disabled).toBe(true);
    expect(screen.getByText(/Reconnect this project/)).toBeTruthy();
  });

  it('says since when and by whom it was paused, and names the last scheduled sync', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(makeSchedule({
      pausedAt: '2026-12-02T15:00:00.000Z', pausedBy: 'ada@example.com', lastEnqueuedAt: '2026-12-01T10:00:00.000Z',
    }))));
    render(<DiscoveryScheduleControls />);
    expect(await screen.findByText('Paused')).toBeTruthy();
    const pausedAt = screen.getByTestId('schedule-paused-at');
    expect(pausedAt.textContent).toMatch(/^since .+\(/);
    // The account that paused it is blurred like every other email address.
    expect(pausedAt.querySelector('[data-sensitive-state="hidden"]')?.textContent).toContain('ada@example.com');
    expect(screen.getByText(/Last scheduled sync/)).toBeTruthy();
  });

  it('says when no scheduled sync has run', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(makeSchedule())));
    render(<DiscoveryScheduleControls />);
    expect(await screen.findByText(/No scheduled sync has run yet/)).toBeTruthy();
    expect(screen.queryByTestId('schedule-paused-at')).toBeNull();
  });
});
