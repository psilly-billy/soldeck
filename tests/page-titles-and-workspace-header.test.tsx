// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AppRouterContext, type AppRouterInstance,
} from '../apps/web/node_modules/next/dist/shared/lib/app-router-context.shared-runtime';
import type { CloudTarget, Environment } from '../packages/core/src';
import {
  formatDeployTitle, formatProjectTitle, formatResourceTitle, formatWorkspaceTitle, PLAIN_TITLE_METADATA,
} from '../apps/web/src/lib/page-titles';

const { resolvePageAuthMock, getApplicationsRuntimeMock, useWorkspaceMock } = vi.hoisted(() => ({
  resolvePageAuthMock: vi.fn(),
  getApplicationsRuntimeMock: vi.fn(),
  useWorkspaceMock: vi.fn(),
}));

vi.mock('@/server-auth', () => ({ resolvePageAuth: resolvePageAuthMock }));
vi.mock('../apps/web/src/server-auth', () => ({ resolvePageAuth: resolvePageAuthMock }));
vi.mock('@/runtime', () => ({ getApplicationsRuntime: getApplicationsRuntimeMock }));
vi.mock('../apps/web/src/runtime', () => ({ getApplicationsRuntime: getApplicationsRuntimeMock }));

vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({
  WorkspaceProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useWorkspace: useWorkspaceMock,
}));
vi.mock('../apps/web/src/components/workspace/iam-context', () => ({
  IamProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useIam: () => ({ iam: null, loading: false, loadError: '', checking: false, checkError: '', reload: vi.fn(), runCheck: vi.fn() }),
}));
vi.mock('../apps/web/src/components/workspace/open-drift-context', () => ({
  OpenDriftProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useOpenDrift: () => null,
  openDriftCount: () => null,
}));
vi.mock('../apps/web/src/components/workspace/live-activity', () => ({
  LiveActivityBar: () => null,
}));
vi.mock('../apps/web/src/components/workspace/overview-tab', () => ({
  OverviewTab: () => <div data-testid="overview-stub" />,
}));
vi.mock('../apps/web/src/components/workspace/resources-tab', () => ({ ResourcesTab: () => null }));
vi.mock('../apps/web/src/components/workspace/deployments-tab', () => ({ DeploymentsTab: () => null }));
vi.mock('../apps/web/src/components/workspace/map-tab', () => ({ MapTab: () => null, MapTabBadge: () => null }));
vi.mock('../apps/web/src/components/workspace/billing-tab', () => ({ BillingTab: () => null }));
vi.mock('../apps/web/src/components/workspace/iam-tab', () => ({ IamTab: () => null }));
vi.mock('../apps/web/src/components/workspace/apis-tab', () => ({ ApisTab: () => null }));
vi.mock('../apps/web/src/components/workspace/activity-tab', () => ({ ActivityTab: () => null }));
vi.mock('../apps/web/src/components/workspace/settings-tab', () => ({ SettingsTab: () => null }));
vi.mock('../apps/web/src/components/workspace/resource-form-sheet', () => ({ ResourceFormSheet: () => <div data-testid="resource-form-sheet" /> }));
vi.mock('../apps/web/src/components/workspace/rotate-secret-sheet', () => ({ RotateSecretSheet: () => null }));
vi.mock('../apps/web/src/components/workspace/remove-resource-dialog', () => ({ RemoveResourceDialog: () => <div data-testid="remove-resource-dialog" /> }));
vi.mock('../apps/web/src/components/services/ownership-change-sheet', () => ({ OwnershipChangeSheet: () => null }));
vi.mock('../apps/web/src/components/workspace/toaster', () => ({ Toaster: () => null }));
vi.mock('../apps/web/src/components/workspace/new-resource-menu', () => ({ NewResourceMenu: () => <button type="button">New resource</button> }));
vi.mock('../apps/web/src/components/workspace/deploy-button', () => ({ DeployButton: () => <button type="button">Deploy</button> }));
vi.mock('../apps/web/src/components/workspace/environment-switcher', () => ({
  EnvironmentSwitcher: ({ scope }: { scope?: string }) => (
    <button type="button">{scope === 'project' ? 'Open environment' : 'default'}</button>
  ),
}));

import {
  generateEnvironmentDeployMetadata,
  generateEnvironmentWorkspaceMetadata,
} from '../apps/web/src/app/projects/workspace-page';
import { generateMetadata as generateBlueprintsMetadata } from '../apps/web/src/app/blueprints/page';
import { Workspace } from '../apps/web/src/components/workspace/workspace';

const target: CloudTarget = {
  id: 'target-1',
  organizationId: 'org-1',
  projectId: 'example-sandbox-project',
  displayName: 'Sandbox',
  defaultRegion: 'europe-west1',
  status: 'healthy',
  diagnostics: [],
};

const environment: Environment = {
  id: 'env-1',
  organizationId: 'org-1',
  applicationId: 'app-1',
  cloudTargetId: 'target-1',
  name: 'default',
  protectionTier: 'standard',
};

beforeEach(() => {
  resolvePageAuthMock.mockReset();
  getApplicationsRuntimeMock.mockReset();
  useWorkspaceMock.mockReset();
});

afterEach(() => {
  cleanup();
});

describe('page title formatters and generateMetadata', () => {
  it('formats workspace, deploy, and resource titles consistently', () => {
    expect(formatWorkspaceTitle({ tab: 'resources', environmentName: 'default', projectId: 'example-sandbox-project' }))
      .toBe('Resources · default · example-sandbox-project');
    expect(formatWorkspaceTitle({ environmentName: 'default', projectId: 'example-sandbox-project' }))
      .toBe('Overview · default · example-sandbox-project');
    expect(formatProjectTitle({ tab: 'billing', projectId: 'example-sandbox-project' }))
      .toBe('Cost & Billing · example-sandbox-project');
    expect(formatProjectTitle({ tab: 'access', projectId: 'example-sandbox-project' }))
      .toBe('Access & setup · example-sandbox-project');
    expect(formatProjectTitle({ tab: 'apis', projectId: 'example-sandbox-project' }))
      .toBe('APIs · example-sandbox-project');
    expect(formatProjectTitle({ projectId: 'example-sandbox-project' }))
      .toBe('Map · example-sandbox-project');
    expect(formatDeployTitle({ environmentName: 'default', projectId: 'example-sandbox-project' }))
      .toBe('Deploy · default · example-sandbox-project');
    expect(formatResourceTitle({ name: 'demo-test-web', environmentName: 'default', projectId: 'example-sandbox-project' }))
      .toBe('demo-test-web · default · example-sandbox-project');
    expect(formatResourceTitle({ name: 'raw-bucket', environmentName: null, projectId: 'example-sandbox-project' }))
      .toBe('raw-bucket · example-sandbox-project');
  });

  it('returns plain Soldeck title when unauthenticated and never queries records', async () => {
    resolvePageAuthMock.mockResolvedValue({ status: 'unauthenticated', message: 'Sign in' });

    const wsMeta = await generateEnvironmentWorkspaceMetadata({
      params: Promise.resolve({ id: 'target-1', envId: 'env-1' }),
      searchParams: Promise.resolve({ tab: 'resources' }),
    });
    expect(wsMeta).toEqual(PLAIN_TITLE_METADATA);

    const deployMeta = await generateEnvironmentDeployMetadata({
      params: Promise.resolve({ id: 'target-1', envId: 'env-1' }),
    });
    expect(deployMeta).toEqual(PLAIN_TITLE_METADATA);

    const bpMeta = await generateBlueprintsMetadata();
    expect(bpMeta).toEqual(PLAIN_TITLE_METADATA);

    expect(getApplicationsRuntimeMock).not.toHaveBeenCalled();
  });

  it('returns dynamic titles when authenticated and falls back safely on mismatch or errors', async () => {
    resolvePageAuthMock.mockResolvedValue({
      status: 'authenticated',
      actor: { actor: 'ada', organizationId: 'org-1' },
    });
    getApplicationsRuntimeMock.mockResolvedValue({
      getEnvironmentOverview: vi.fn(async (envId: string) => {
        if (envId === 'env-boom') throw new Error('db unavailable');
        return { environment, cloudTarget: { ...target, disconnectedAt: null } };
      }),
    });

    expect(await generateEnvironmentWorkspaceMetadata({
      params: Promise.resolve({ id: 'target-1', envId: 'env-1' }),
      searchParams: Promise.resolve({ tab: 'resources' }),
    })).toEqual({ title: 'Resources · default · example-sandbox-project' });

    expect(await generateEnvironmentDeployMetadata({
      params: Promise.resolve({ id: 'target-1', envId: 'env-1' }),
    })).toEqual({ title: 'Deploy · default · example-sandbox-project' });

    expect(await generateBlueprintsMetadata()).toEqual({ title: 'Blueprints' });

    // Mismatched project id in URL never leaks the environment's real project name.
    expect(await generateEnvironmentWorkspaceMetadata({
      params: Promise.resolve({ id: 'wrong-target', envId: 'env-1' }),
    })).toEqual(PLAIN_TITLE_METADATA);

    // Underlying errors never throw from generateMetadata.
    expect(await generateEnvironmentWorkspaceMetadata({
      params: Promise.resolve({ id: 'target-1', envId: 'env-boom' }),
    })).toEqual(PLAIN_TITLE_METADATA);
  });
});

// The workspace reads the app router (Reconnect refreshes the page), so it renders inside one.
const mockRouter: AppRouterInstance = {
  back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(),
  bfcacheId: 'test-bfcache',
};
function inRouter(node: ReactNode) {
  return <AppRouterContext.Provider value={mockRouter}>{node}</AppRouterContext.Provider>;
}

describe('Workspace header running indicator and disconnected Reconnect banner', () => {
  function baseContext(overrides: Record<string, unknown> = {}) {
    return {
      target,
      environment,
      syncing: false,
      sync: vi.fn(),
      activeItems: [],
      openActivity: vi.fn(),
      tab: 'overview',
      setTab: vi.fn(),
      resources: [],
      deployments: [],
      loadError: '',
      ready: true,
      architecture: null,
      lastSyncedAt: null,
      adopting: null,
      openAdopt: vi.fn(),
      releasing: null,
      openRelease: vi.fn(),
      ownershipChanges: [],
      refresh: vi.fn(),
      refreshInventory: vi.fn(),
      ...overrides,
    };
  }

  it('omits the header Activity button when idle and shows a clickable N running indicator while active', () => {
    const openActivity = vi.fn();
    useWorkspaceMock.mockReturnValue(baseContext({ activeItems: [], openActivity }));

    const { rerender } = render(
      inRouter(<Workspace target={target} environment={environment} initialExternalResources={[]} initialAuditEntries={[]} />),
    );
    expect(screen.queryByRole('button', { name: /Activity/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /running/i })).toBeNull();

    useWorkspaceMock.mockReturnValue(baseContext({
      activeItems: [
        { id: 'op:1', phase: 'active' },
        { id: 'dep:2', phase: 'active' },
      ],
      openActivity,
    }));
    rerender(
      inRouter(<Workspace target={target} environment={environment} initialExternalResources={[]} initialAuditEntries={[]} />),
    );
    const runningBtn = screen.getByRole('button', { name: /2 running/i });
    fireEvent.click(runningBtn);
    expect(openActivity).toHaveBeenCalledTimes(1);
  });

  it('shows an enabled Reconnect button in the disconnected banner, with no Soldeck role check', () => {
    useWorkspaceMock.mockReturnValue(baseContext());
    render(
      inRouter(<Workspace target={target} environment={environment} initialExternalResources={[]} initialAuditEntries={[]} disconnected />),
    );
    // Reconnect is an in-place action behind a confirm dialog, not a link to the Connect form.
    expect(screen.queryByRole('link', { name: 'Reconnect' })).toBeNull();
    expect((screen.getByRole('button', { name: 'Reconnect' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText(/operators and administrators/)).toBeNull();
  });

  it('mounts the delete dialog in the Project area too, where resources in no environment are listed', () => {
    // Found live: the delete item on the project Map did nothing, the dialog was not on the page.
    useWorkspaceMock.mockReturnValue(baseContext({ scope: 'project', tab: 'map' }));
    render(inRouter(<Workspace scope="project" target={target} environment={environment} initialExternalResources={[]} initialAuditEntries={[]} />));
    expect(screen.getByTestId('remove-resource-dialog')).toBeTruthy();
    expect(screen.queryByTestId('resource-form-sheet')).toBeNull();
    cleanup();
    useWorkspaceMock.mockReturnValue(baseContext({ tab: 'overview' }));
    render(inRouter(<Workspace scope="environment" target={target} environment={environment} initialExternalResources={[]} initialAuditEntries={[]} />));
    expect(screen.getByTestId('remove-resource-dialog')).toBeTruthy();
    expect(screen.getByTestId('resource-form-sheet')).toBeTruthy();
  });

  it('renders clear Environment scope header, breadcrumb, project links, and 5 environment tabs', () => {
    useWorkspaceMock.mockReturnValue(baseContext({ tab: 'overview' }));
    render(
      inRouter(<Workspace scope="environment" target={target} environment={environment} initialExternalResources={[]} initialAuditEntries={[]} />),
    );

    // Scope eyebrow and breadcrumb (`Projects > project (link to project area) > environment (current)`).
    expect(screen.getByText('Environment')).toBeTruthy();
    const crumbs = within(screen.getByRole('navigation', { name: 'Breadcrumb' }));
    expect(crumbs.getByRole('link', { name: 'Projects' }).getAttribute('href')).toBe('/');
    expect(crumbs.getByRole('link', { name: 'example-sandbox-project' }).getAttribute('href'))
      .toBe('/projects/target-1?tab=map&env=env-1');
    expect(crumbs.getByText('default').getAttribute('aria-current')).toBe('page');

    // Header project name links to project area, plus one secondary "Project pages:" nav line.
    const h1 = screen.getByRole('heading', { level: 1 });
    expect(within(h1).getByRole('link', { name: 'example-sandbox-project' }).getAttribute('href'))
      .toBe('/projects/target-1?tab=map&env=env-1');
    const projectNav = within(screen.getByRole('navigation', { name: 'Project pages' }));
    expect(projectNav.getByRole('link', { name: 'Map' }).getAttribute('href')).toBe('/projects/target-1?tab=map&env=env-1');
    expect(projectNav.getByRole('link', { name: 'Cost & Billing' }).getAttribute('href')).toBe('/projects/target-1?tab=billing&env=env-1');
    expect(projectNav.getByRole('link', { name: 'Access & setup' }).getAttribute('href')).toBe('/projects/target-1?tab=access&env=env-1');
    expect(projectNav.getByRole('link', { name: 'APIs' }).getAttribute('href')).toBe('/projects/target-1?tab=apis&env=env-1');
    expect(projectNav.getByRole('link', { name: 'Project settings' }).getAttribute('href')).toBe('/projects/target-1?tab=settings&env=env-1');

    // Environment actions & 5 environment tabs only.
    expect(screen.getByRole('button', { name: 'New resource' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Deploy' })).toBeTruthy();
    const tabs = within(screen.getByRole('tablist', { name: 'Environment sections' }))
      .getAllByRole('tab')
      .map(el => el.textContent);
    expect(tabs).toEqual(['Overview', 'Resources', 'Deployments', 'Activity', 'Environment settings']);
    // No two visible links share a name: the environment's Settings is not the project's.
    expect(projectNav.queryByRole('link', { name: 'Environment settings' })).toBeNull();
  });

  describe('A7: persistent Back to environment link in the Project header', () => {
    const release: Environment = { ...environment, id: 'env-2', name: 'release', protectionTier: 'protected' };
    const environments = [
      { ...environment, isDefault: true, applicationName: 'app' },
      { ...release, isDefault: false, applicationName: 'app' },
    ];

    function renderProject(overrides: Record<string, unknown>, env: Environment = environment) {
      useWorkspaceMock.mockReturnValue(baseContext({ scope: 'project', environments, ...overrides, environment: env }));
      return render(
        inRouter(<Workspace scope="project" target={target} environment={env} initialExternalResources={[]} initialAuditEntries={[]} />),
      );
    }

    it('goes back to the validated ?env= environment and survives tab switches', () => {
      const { rerender } = renderProject({ contextEnvParam: 'env-2', tab: 'map' }, release);
      const back = () => screen.getByRole('link', { name: /Back to environment: release/ });
      expect(back().getAttribute('href')).toBe('/projects/target-1/environments/env-2');
      for (const tab of ['billing', 'access', 'apis', 'settings']) {
        useWorkspaceMock.mockReturnValue(baseContext({ scope: 'project', environments, contextEnvParam: 'env-2', tab, environment: release }));
        rerender(inRouter(<Workspace scope="project" target={target} environment={release} initialExternalResources={[]} initialAuditEntries={[]} />));
        expect(back().getAttribute('href')).toBe('/projects/target-1/environments/env-2');
      }
    });

    it('falls back to the default environment without ?env=', () => {
      renderProject({ contextEnvParam: null, tab: 'settings' });
      expect(screen.getByRole('link', { name: /Back to environment: default/ }).getAttribute('href')).toBe('/projects/target-1/environments/env-1');
      expect(screen.queryByRole('link', { name: /Back to environment: release/ })).toBeNull();
    });

    it('is not shown in an environment workspace', () => {
      useWorkspaceMock.mockReturnValue(baseContext({ environments, tab: 'overview' }));
      render(inRouter(<Workspace scope="environment" target={target} environment={environment} initialExternalResources={[]} initialAuditEntries={[]} />));
      expect(screen.queryByRole('link', { name: /^Back to/ })).toBeNull();
    });
  });

  it('renders clear Project scope header, breadcrumb, Open environment switcher, 5 project tabs, and no Deploy/New resource', () => {
    useWorkspaceMock.mockReturnValue(baseContext({ scope: 'project', tab: 'billing' }));
    render(
      inRouter(<Workspace scope="project" target={target} environment={environment} initialExternalResources={[]} initialAuditEntries={[]} />),
    );

    // Scope eyebrow and breadcrumb (`Projects > project (current)`).
    expect(screen.getByText('Project')).toBeTruthy();
    const crumbs = within(screen.getByRole('navigation', { name: 'Breadcrumb' }));
    expect(crumbs.getByRole('link', { name: 'Projects' }).getAttribute('href')).toBe('/');
    expect(crumbs.getByText('example-sandbox-project').getAttribute('aria-current')).toBe('page');
    expect(crumbs.queryByText('default')).toBeNull();

    // Project h1, Open environment switcher, Sync, and no environment-only actions.
    expect(screen.getByRole('heading', { level: 1, name: 'example-sandbox-project' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open environment' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sync' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Deploy' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'New resource' })).toBeNull();

    const tabs = within(screen.getByRole('tablist', { name: 'Project sections' }))
      .getAllByRole('tab')
      .map(el => el.textContent);
    expect(tabs).toEqual(['Map', 'Cost & Billing', 'Access & setup', 'APIs', 'Project settings']);
  });
});
