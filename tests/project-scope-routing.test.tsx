import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudTarget, Environment, ProjectEnvironment } from '../packages/core/src';

const {
  resolvePageAuthMock,
  getCloudTargetsMock,
  getApplicationsRuntimeMock,
  getExternalResourcesServiceMock,
  getAuditLogExplorerMock,
} = vi.hoisted(() => ({
  resolvePageAuthMock: vi.fn(),
  getCloudTargetsMock: vi.fn(),
  getApplicationsRuntimeMock: vi.fn(),
  getExternalResourcesServiceMock: vi.fn(),
  getAuditLogExplorerMock: vi.fn(),
}));

vi.mock('@/server-auth', () => ({ resolvePageAuth: resolvePageAuthMock }));
vi.mock('../apps/web/src/server-auth', () => ({ resolvePageAuth: resolvePageAuthMock }));
vi.mock('@/runtime', () => ({
  getCloudTargets: getCloudTargetsMock,
  getApplicationsRuntime: getApplicationsRuntimeMock,
}));
vi.mock('../apps/web/src/runtime', () => ({
  getCloudTargets: getCloudTargetsMock,
  getApplicationsRuntime: getApplicationsRuntimeMock,
}));
vi.mock('@/external-resources-api', () => ({ getExternalResourcesService: getExternalResourcesServiceMock }));
vi.mock('../apps/web/src/external-resources-api', () => ({ getExternalResourcesService: getExternalResourcesServiceMock }));
vi.mock('@/audit-log-api', () => ({ getAuditLogExplorer: getAuditLogExplorerMock }));
vi.mock('../apps/web/src/audit-log-api', () => ({ getAuditLogExplorer: getAuditLogExplorerMock }));

import ProjectWorkspacePage, { generateMetadata as generateProjectMetadata } from '../apps/web/src/app/projects/[id]/page';
import EnvironmentWorkspacePage from '../apps/web/src/app/projects/[id]/environments/[envId]/page';
import LegacyEnvironmentPage from '../apps/web/src/app/environments/[id]/page';
import { PLAIN_TITLE_METADATA } from '../apps/web/src/lib/page-titles';

const redirectTo = (url: string) => ({ digest: `NEXT_REDIRECT;replace;${url};307;` });

/** The children of the page's `<main>`: the workspace, and on an environment page its records-copy line after it. */
function childrenOf(element: unknown): { type: unknown; props: Record<string, unknown> }[] {
  const children = (element as { props: { children: unknown } }).props.children;
  return (Array.isArray(children) ? children : [children]).filter(child => child && typeof child === 'object') as
    { type: unknown; props: Record<string, unknown> }[];
}

/** The props the page hands to `Workspace` (the first child of `<main>`). */
function workspacePropsOf(element: unknown): Record<string, unknown> {
  const [workspace] = childrenOf(element);
  expect(workspace, 'the page renders the workspace').toBeTruthy();
  return workspace!.props;
}

/** Whether the page shows the environment's records-copy line (a second child after the workspace). */
function recordsCopyLineOf(element: unknown): Record<string, unknown> | null {
  return childrenOf(element)[1]?.props ?? null;
}

const target: CloudTarget = {
  id: 'proj-1',
  organizationId: 'org-1',
  projectId: 'example-sandbox-project',
  displayName: 'Sandbox',
  defaultRegion: 'europe-west1',
  status: 'healthy',
  diagnostics: [],
};

const envDefault: ProjectEnvironment = {
  id: 'env-default',
  organizationId: 'org-1',
  applicationId: 'app-1',
  cloudTargetId: 'proj-1',
  name: 'default',
  protectionTier: 'standard',
  applicationName: 'example-sandbox-project',
  isDefault: true,
};

const envRelease: ProjectEnvironment = {
  id: 'env-release',
  organizationId: 'org-1',
  applicationId: 'app-1',
  cloudTargetId: 'proj-1',
  name: 'release-sandbox',
  protectionTier: 'protected',
  applicationName: 'example-sandbox-project',
  isDefault: false,
};

const envById = new Map<string, Environment>([
  [envDefault.id, envDefault],
  [envRelease.id, envRelease],
]);

let connectedTargets: CloudTarget[] = [target];
let projectEnvs: ProjectEnvironment[] = [envDefault, envRelease];
let targetDisconnectedAt: Date | null = null;

beforeEach(() => {
  connectedTargets = [target];
  projectEnvs = [envDefault, envRelease];
  targetDisconnectedAt = null;

  resolvePageAuthMock.mockReset().mockResolvedValue({
    status: 'authenticated',
    actor: { actor: 'ada', organizationId: 'org-1', googleEmail: 'ada@example.com' },
  });
  getCloudTargetsMock.mockReset().mockResolvedValue({
    list: vi.fn(async () => connectedTargets),
  });
  getApplicationsRuntimeMock.mockReset().mockResolvedValue({
    findDefaultProjectEnvironment: vi.fn(async (id: string) => (id === target.id ? projectEnvs[0] ?? null : null)),
    listProjectEnvironments: vi.fn(async (id: string) => (id === target.id ? projectEnvs : [])),
    createProjectEnvironment: vi.fn(async () => envDefault),
    getEnvironmentOverview: vi.fn(async (envId: string) => {
      const environment = envById.get(envId);
      if (!environment) throw new Error('not found');
      return {
        environment,
        cloudTarget: { ...target, disconnectedAt: targetDisconnectedAt },
      };
    }),
  });
  getExternalResourcesServiceMock.mockReset().mockResolvedValue({
    listForCloudTarget: vi.fn(async () => []),
  });
  getAuditLogExplorerMock.mockReset().mockResolvedValue({
    query: vi.fn(async () => ({ entries: [] })),
  });
});

describe('Project vs Environment scope routing and redirects', () => {
  it('redirects /projects/{id} with no tab or environment tabs to the default environment workspace keeping query params', async () => {
    await expect(
      ProjectWorkspacePage({ params: Promise.resolve({ id: target.id }), searchParams: Promise.resolve({}) }),
    ).rejects.toMatchObject(redirectTo(`/projects/${target.id}/environments/${envDefault.id}`));

    for (const tab of ['overview', 'resources', 'deployments', 'activity', 'workloads', 'data']) {
      await expect(
        ProjectWorkspacePage({
          params: Promise.resolve({ id: target.id }),
          searchParams: Promise.resolve({ tab, extra: '1' }),
        }),
      ).rejects.toMatchObject(redirectTo(`/projects/${target.id}/environments/${envDefault.id}?tab=${tab}&extra=1`));
    }
  });

  it('renders the project area on /projects/{id}?tab=map|billing|access|apis|settings and validates ?env=', async () => {
    for (const tab of ['map', 'billing', 'access', 'apis', 'settings'] as const) {
      const element = await ProjectWorkspacePage({
        params: Promise.resolve({ id: target.id }),
        searchParams: Promise.resolve({ tab, env: envRelease.id }),
      });
      // Workspace child receives scope="project" and the validated contextEnvParam.
      const workspaceProps = workspacePropsOf(element);
      expect(workspaceProps.scope).toBe('project');
      expect(workspaceProps.contextEnvParam).toBe(envRelease.id);
      expect((workspaceProps.environment as Environment).id).toBe(envRelease.id);
      expect(workspaceProps.initialTab).toBe(tab);
      // The project area has no records-copy line (it belongs to one environment).
      expect(recordsCopyLineOf(element)).toBeNull();
    }

    // Foreign / unknown ?env= is ignored and falls back to the default environment without preserving the invalid param.
    const invalidEnvElement = await ProjectWorkspacePage({
      params: Promise.resolve({ id: target.id }),
      searchParams: Promise.resolve({ tab: 'billing', env: 'foreign-env-999' }),
    });
    const invalidProps = workspacePropsOf(invalidEnvElement);
    expect(invalidProps.scope).toBe('project');
    expect(invalidProps.contextEnvParam).toBeNull();
    expect((invalidProps.environment as Environment).id).toBe(envDefault.id);
  });

  it('redirects legacy project aliases on /projects/{id} (architecture, drift, iam) to canonical project tabs keeping query params', async () => {
    await expect(
      ProjectWorkspacePage({
        params: Promise.resolve({ id: target.id }),
        searchParams: Promise.resolve({ tab: 'architecture', env: envRelease.id }),
      }),
    ).rejects.toMatchObject(redirectTo(`/projects/${target.id}?tab=map&env=${envRelease.id}`));

    await expect(
      ProjectWorkspacePage({
        params: Promise.resolve({ id: target.id }),
        searchParams: Promise.resolve({ tab: 'drift', env: envRelease.id }),
      }),
    ).rejects.toMatchObject(redirectTo(`/projects/${target.id}?tab=map&view=changes&env=${envRelease.id}`));

    await expect(
      ProjectWorkspacePage({
        params: Promise.resolve({ id: target.id }),
        searchParams: Promise.resolve({ tab: 'iam', env: envRelease.id, foo: 'bar' }),
      }),
    ).rejects.toMatchObject(redirectTo(`/projects/${target.id}?tab=access&env=${envRelease.id}&foo=bar`));
  });

  it('renders the project area for disconnected projects, and creates the default environment when none exists yet', async () => {
    connectedTargets = [];
    targetDisconnectedAt = new Date('2026-12-01T00:00:00Z');
    const disconnectedEl = await ProjectWorkspacePage({
      params: Promise.resolve({ id: target.id }),
      searchParams: Promise.resolve({ tab: 'settings', env: envRelease.id }),
    });
    const disconnectedProps = workspacePropsOf(disconnectedEl);
    expect(disconnectedProps.scope).toBe('project');
    expect(disconnectedProps.disconnected).toBe(true);

    // With no environment yet, the default one is created (for anyone signed in) and the project
    // area renders in it: there is no separate read-only fallback page.
    connectedTargets = [target];
    targetDisconnectedAt = null;
    projectEnvs = [];
    const runtime = await getApplicationsRuntimeMock();
    vi.mocked(runtime.createProjectEnvironment).mockImplementationOnce(async () => {
      projectEnvs = [envDefault];
      return envDefault;
    });
    const noEnvEl = await ProjectWorkspacePage({
      params: Promise.resolve({ id: target.id }),
      searchParams: Promise.resolve({ tab: 'access' }),
    });
    expect(runtime.createProjectEnvironment).toHaveBeenCalledWith(target.id, { name: 'default', protectionTier: 'standard', reviewChanges: true });
    const noEnvProps = workspacePropsOf(noEnvEl);
    expect(noEnvProps.scope).toBe('project');
    expect(noEnvProps.googleEmail).toBe('ada@example.com');
  });

  it('server-redirects /projects/{id}/environments/{envId} for moved project tabs and keeps env settings on the environment route', async () => {
    const cases: Array<[Record<string, string>, string]> = [
      [{ tab: 'map' }, `/projects/${target.id}?tab=map&env=${envRelease.id}`],
      [{ tab: 'map', view: 'list', q: 'db' }, `/projects/${target.id}?tab=map&view=list&env=${envRelease.id}&q=db`],
      [{ tab: 'billing' }, `/projects/${target.id}?tab=billing&env=${envRelease.id}`],
      [{ tab: 'access' }, `/projects/${target.id}?tab=access&env=${envRelease.id}`],
      [{ tab: 'apis' }, `/projects/${target.id}?tab=apis&env=${envRelease.id}`],
      [{ tab: 'architecture' }, `/projects/${target.id}?tab=map&env=${envRelease.id}`],
      [{ tab: 'drift' }, `/projects/${target.id}?tab=map&view=changes&env=${envRelease.id}`],
      [{ tab: 'iam' }, `/projects/${target.id}?tab=access&env=${envRelease.id}`],
    ];
    for (const [query, expected] of cases) {
      await expect(
        EnvironmentWorkspacePage({
          params: Promise.resolve({ id: target.id, envId: envRelease.id }),
          searchParams: Promise.resolve(query),
        }),
      ).rejects.toMatchObject(redirectTo(expected));
    }

    // tab=settings stays on the environment workspace (scope="environment").
    const settingsEl = await EnvironmentWorkspacePage({
      params: Promise.resolve({ id: target.id, envId: envRelease.id }),
      searchParams: Promise.resolve({ tab: 'settings' }),
    });
    const settingsProps = workspacePropsOf(settingsEl);
    expect(settingsProps.scope).toBe('environment');
    expect(settingsProps.initialTab).toBe('settings');
    // The environment page shows its records-copy line, for this environment only.
    expect(recordsCopyLineOf(settingsEl)).toMatchObject({ environmentId: envRelease.id, organizationId: 'org-1' });
  });

  it('redirects legacy /environments/{envId} directly to the project area for project tabs and to the environment workspace otherwise', async () => {
    await expect(
      LegacyEnvironmentPage({
        params: Promise.resolve({ id: envRelease.id }),
        searchParams: Promise.resolve({ tab: 'billing' }),
      }),
    ).rejects.toMatchObject(redirectTo(`/projects/${target.id}?tab=billing&env=${envRelease.id}`));

    await expect(
      LegacyEnvironmentPage({
        params: Promise.resolve({ id: envRelease.id }),
        searchParams: Promise.resolve({ tab: 'drift', foo: '1' }),
      }),
    ).rejects.toMatchObject(redirectTo(`/projects/${target.id}?tab=map&view=changes&env=${envRelease.id}&foo=1`));

    await expect(
      LegacyEnvironmentPage({
        params: Promise.resolve({ id: envRelease.id }),
        searchParams: Promise.resolve({ tab: 'deployments', extra: '2' }),
      }),
    ).rejects.toMatchObject(redirectTo(`/projects/${target.id}/environments/${envRelease.id}?tab=deployments&extra=2`));
  });

  it('A2: /projects/{id}?tab=settings opens Project settings in the project area, with or without ?env=', async () => {
    for (const query of [{ tab: 'settings' }, { tab: 'settings', env: envRelease.id }]) {
      const element = await ProjectWorkspacePage({ params: Promise.resolve({ id: target.id }), searchParams: Promise.resolve(query) });
      const props = workspacePropsOf(element);
      expect(props.scope).toBe('project');
      expect(props.initialTab).toBe('settings');
      expect(props.contextEnvParam).toBe(query.env ?? null);
    }
    expect(await generateProjectMetadata({
      params: Promise.resolve({ id: target.id }),
      searchParams: Promise.resolve({ tab: 'settings' }),
    })).toEqual({ title: 'Settings · example-sandbox-project' });
  });

  it('formats dynamic metadata titles for project-area tabs', async () => {
    expect(await generateProjectMetadata({
      params: Promise.resolve({ id: target.id }),
      searchParams: Promise.resolve({ tab: 'billing' }),
    })).toEqual({ title: 'Cost & Billing · example-sandbox-project' });

    expect(await generateProjectMetadata({
      params: Promise.resolve({ id: target.id }),
      searchParams: Promise.resolve({ tab: 'iam' }),
    })).toEqual({ title: 'Access & setup · example-sandbox-project' });

    resolvePageAuthMock.mockResolvedValue({ status: 'unauthenticated', message: 'Sign in' });
    expect(await generateProjectMetadata({
      params: Promise.resolve({ id: target.id }),
      searchParams: Promise.resolve({ tab: 'billing' }),
    })).toEqual(PLAIN_TITLE_METADATA);
  });
});
