// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EnvironmentConflict, EnvironmentNotFound } from '../packages/core/src/applications';

const { resolvePageAuthMock, getCloudTargetsMock, getExternalResourcesServiceMock, getAuditLogExplorerMock, getApplicationsRuntimeMock, workspaceMock } = vi.hoisted(() => ({
  resolvePageAuthMock: vi.fn(),
  getCloudTargetsMock: vi.fn(),
  getExternalResourcesServiceMock: vi.fn(),
  getAuditLogExplorerMock: vi.fn(),
  getApplicationsRuntimeMock: vi.fn(),
  workspaceMock: vi.fn(),
}));

vi.mock('@/server-auth', () => ({ resolvePageAuth: resolvePageAuthMock }));
vi.mock('@/runtime', () => ({
  getCloudTargets: getCloudTargetsMock,
  getApplicationsRuntime: getApplicationsRuntimeMock,
}));
vi.mock('@/external-resources-api', () => ({ getExternalResourcesService: getExternalResourcesServiceMock }));
vi.mock('@/audit-log-api', () => ({ getAuditLogExplorer: getAuditLogExplorerMock }));
vi.mock('@/github-app-api', () => ({ githubAppSetupAvailable: () => true }));
vi.mock('@/components/auth-gate', () => ({ AuthGate: () => <div data-testid="auth-gate">auth</div> }));
vi.mock('@/components/services/github-deploy-form', () => ({
  GitHubDeployForm: ({ environmentId, githubSetup }: { environmentId: string; githubSetup?: string }) => (
    <div data-testid="deploy-form">{environmentId}:{githubSetup ?? 'none'}</div>
  ),
}));
vi.mock('@/components/workspace/workspace', () => ({
  Workspace: (props: { disconnected?: boolean; environments?: unknown[] }) => {
    workspaceMock(props);
    return <div data-testid="workspace">{props.disconnected ? 'disconnected' : 'connected'}</div>;
  },
}));

import ProjectWorkspacePage from '../apps/web/src/app/projects/[id]/page';
import EnvironmentWorkspacePage from '../apps/web/src/app/projects/[id]/environments/[envId]/page';
import GitHubDeployPage from '../apps/web/src/app/projects/[id]/environments/[envId]/github-deploy/page';
import DeployPage from '../apps/web/src/app/projects/[id]/environments/[envId]/deploy/page';
import LegacyEnvironmentPage from '../apps/web/src/app/environments/[id]/page';
import LegacyGitHubDeployPage from '../apps/web/src/app/environments/[id]/github-deploy/page';

const target = { id: 't-1', organizationId: 'org-1', projectId: 'sandbox', displayName: 'Sandbox', defaultRegion: 'us-central1', status: 'healthy', diagnostics: [] };
const environment = { id: 'env-1', organizationId: 'org-1', applicationId: 'app-1', name: 'staging', cloudTargetId: 't-1', protectionTier: 'standard' };
const listed = [{ ...environment, applicationName: 'sandbox', isDefault: true }];

function service(overrides: Record<string, unknown> = {}) {
  return {
    findDefaultProjectEnvironment: vi.fn().mockResolvedValue(listed[0]),
    createProjectEnvironment: vi.fn(),
    getEnvironmentOverview: vi.fn(async (id: string) => {
      if (id !== environment.id) throw new EnvironmentNotFound('Environment not found.');
      return { environment, cloudTarget: { ...target, disconnectedAt: null } };
    }),
    listProjectEnvironments: vi.fn().mockResolvedValue(listed),
    ...overrides,
  };
}

const params = <T,>(value: T) => Promise.resolve(value);

/** `redirect()` throws an error whose digest carries the target URL. */
const redirectTo = (url: string) => ({ digest: `NEXT_REDIRECT;replace;${url};307;` });
const NOT_FOUND = 'NEXT_HTTP_ERROR_FALLBACK;404';

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  resolvePageAuthMock.mockResolvedValue({ status: 'authenticated', actor: { organizationId: 'org-1', actor: 'o' } });
  getCloudTargetsMock.mockResolvedValue({ list: vi.fn().mockResolvedValue([target]) });
  getExternalResourcesServiceMock.mockResolvedValue({ listForCloudTarget: vi.fn().mockResolvedValue([]) });
  getAuditLogExplorerMock.mockResolvedValue({ query: vi.fn().mockResolvedValue({ entries: [] }) });
  getApplicationsRuntimeMock.mockResolvedValue(service());
});

describe('legacy environment URLs', () => {
  it('redirects /environments/{id} to the canonical URL with tab and every other parameter', async () => {
    await expect(LegacyEnvironmentPage({
      params: params({ id: 'env-1' }),
      searchParams: params({ tab: 'deployments', focus: 'svc-1', tag: ['a', 'b'] }),
    })).rejects.toMatchObject(redirectTo('/projects/t-1/environments/env-1?tab=deployments&focus=svc-1&tag=a&tag=b'));
  });

  it('redirects the legacy GitHub deploy URL and keeps githubSetup', async () => {
    await expect(LegacyGitHubDeployPage({
      params: params({ id: 'env-1' }),
      searchParams: params({ githubSetup: 'connected' }),
    })).rejects.toMatchObject(redirectTo('/projects/t-1/environments/env-1/github-deploy?githubSetup=connected'));
  });

  it('returns notFound for an unknown environment', async () => {
    await expect(LegacyEnvironmentPage({ params: params({ id: 'missing' }), searchParams: params({}) }))
      .rejects.toThrow(NOT_FOUND);
    await expect(LegacyGitHubDeployPage({ params: params({ id: 'missing' }), searchParams: params({}) }))
      .rejects.toThrow(NOT_FOUND);
  });

  it('shows the sign-in gate instead of redirecting when unauthenticated', async () => {
    resolvePageAuthMock.mockResolvedValue({ status: 'unauthenticated', message: 'Sign in' });
    render(await LegacyEnvironmentPage({ params: params({ id: 'env-1' }), searchParams: params({}) }));
    expect(screen.getByTestId('auth-gate')).toBeTruthy();
  });
});

describe('canonical environment workspace', () => {
  it('renders the workspace with the project environments', async () => {
    render(await EnvironmentWorkspacePage({ params: params({ id: 't-1', envId: 'env-1' }), searchParams: params({}) }));
    expect(screen.getByTestId('workspace').textContent).toBe('connected');
    expect(workspaceMock).toHaveBeenCalledWith(expect.objectContaining({ environments: listed }));
  });

  it('maps legacy tab query params onto initialLocation when rendering the environment workspace', async () => {
    render(await EnvironmentWorkspacePage({
      params: params({ id: 't-1', envId: 'env-1' }),
      searchParams: params({ tab: 'workloads' }),
    }));
    expect(workspaceMock).toHaveBeenCalledWith(expect.objectContaining({
      initialTab: 'resources',
      initialLocation: { tab: 'resources', kind: 'workloads' },
    }));

    workspaceMock.mockClear();
    cleanup();
    await expect(EnvironmentWorkspacePage({
      params: params({ id: 't-1', envId: 'env-1' }),
      searchParams: params({ tab: 'drift' }),
    })).rejects.toMatchObject(redirectTo('/projects/t-1?tab=map&view=changes&env=env-1'));
  });

  it('redirects an environment opened under the wrong project to its own project', async () => {
    await expect(EnvironmentWorkspacePage({
      params: params({ id: 't-other', envId: 'env-1' }),
      searchParams: params({ tab: 'settings', x: '1' }),
    })).rejects.toMatchObject(redirectTo('/projects/t-1/environments/env-1?tab=settings&x=1'));
    await expect(GitHubDeployPage({
      params: params({ id: 't-other', envId: 'env-1' }),
      searchParams: params({ githubSetup: 'connected' }),
    })).rejects.toMatchObject(redirectTo('/projects/t-1/environments/env-1/github-deploy?githubSetup=connected'));
  });

  it('returns notFound for an unknown environment', async () => {
    await expect(EnvironmentWorkspacePage({ params: params({ id: 't-1', envId: 'missing' }), searchParams: params({}) }))
      .rejects.toThrow(NOT_FOUND);
  });

  it('opens a disconnected project read-only without loading GCP resources', async () => {
    const listForCloudTarget = vi.fn();
    getExternalResourcesServiceMock.mockResolvedValue({ listForCloudTarget });
    getApplicationsRuntimeMock.mockResolvedValue(service({
      getEnvironmentOverview: vi.fn().mockResolvedValue({ environment, cloudTarget: { ...target, disconnectedAt: new Date() } }),
    }));
    render(await EnvironmentWorkspacePage({ params: params({ id: 't-1', envId: 'env-1' }), searchParams: params({}) }));
    expect(screen.getByTestId('workspace').textContent).toBe('disconnected');
    expect(listForCloudTarget).not.toHaveBeenCalled();
  });

  it('renders the GitHub deploy page for the environment', async () => {
    render(await GitHubDeployPage({ params: params({ id: 't-1', envId: 'env-1' }), searchParams: params({ githubSetup: 'connected' }) }));
    expect(screen.getByTestId('deploy-form').textContent).toBe('env-1:connected');
    expect(screen.getByRole('link', { name: 'staging' }).getAttribute('href')).toBe('/projects/t-1/environments/env-1');
  });

  it('opens the old github-deploy URL as the Deploy flow with GitHub preselected and the setup query intact', async () => {
    render(await GitHubDeployPage({ params: params({ id: 't-1', envId: 'env-1' }), searchParams: params({ githubSetup: 'connected' }) }));
    expect(screen.getByRole('heading', { name: 'Deploy' })).toBeTruthy();
    expect((screen.getByRole('radio', { name: /GitHub repository/ }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('radio', { name: /Container image/ }) as HTMLInputElement).checked).toBe(false);
    expect(screen.getByTestId('deploy-form').textContent).toBe('env-1:connected');
  });

  it('chains legacy → github-deploy → Deploy flow without losing githubSetup', async () => {
    await expect(LegacyGitHubDeployPage({
      params: params({ id: 'env-1' }),
      searchParams: params({ githubSetup: 'denied', extra: 'x' }),
    })).rejects.toMatchObject(redirectTo('/projects/t-1/environments/env-1/github-deploy?githubSetup=denied&extra=x'));
    render(await GitHubDeployPage({ params: params({ id: 't-1', envId: 'env-1' }), searchParams: params({ githubSetup: 'denied', extra: 'x' }) }));
    expect(screen.getByTestId('deploy-form').textContent).toBe('env-1:denied');
  });
});

describe('/projects/{id}/environments/{envId}/deploy', () => {
  it('renders the flow with the source from the query and the current environment selected', async () => {
    render(await DeployPage({ params: params({ id: 't-1', envId: 'env-1' }), searchParams: params({ source: 'image' }) }));
    expect((screen.getByRole('radio', { name: /Container image/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByLabelText(/Image digest/)).toBeTruthy();
    expect((screen.getByRole('combobox', { name: 'Environment' }) as HTMLSelectElement).value).toBe('env-1');
    expect(screen.queryByTestId('deploy-form')).toBeNull();
  });

  it('defaults to GitHub and ignores an unknown source', async () => {
    render(await DeployPage({ params: params({ id: 't-1', envId: 'env-1' }), searchParams: params({ source: 'nope' }) }));
    expect((screen.getByRole('radio', { name: /GitHub repository/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByTestId('deploy-form').textContent).toBe('env-1:none');
  });

  it('redirects to the right project and keeps the query', async () => {
    await expect(DeployPage({ params: params({ id: 't-other', envId: 'env-1' }), searchParams: params({ source: 'template' }) }))
      .rejects.toMatchObject(redirectTo('/projects/t-1/environments/env-1/deploy?source=template'));
  });

  it.each([
    ['viewer', 'standard'],
    ['operator', 'protected'],
  ])('does not block on the old Soldeck role (%s, %s environment)', async (role, protectionTier) => {
    resolvePageAuthMock.mockResolvedValue({ status: 'authenticated', actor: { organizationId: 'org-1', role, actor: 'o' } });
    getApplicationsRuntimeMock.mockResolvedValue(service({
      getEnvironmentOverview: vi.fn().mockResolvedValue({ environment: { ...environment, protectionTier }, cloudTarget: { ...target, disconnectedAt: null } }),
    }));
    render(await DeployPage({ params: params({ id: 't-1', envId: 'env-1' }), searchParams: params({}) }));
    expect(screen.getAllByRole('radio').length).toBeGreaterThan(0);
    expect(screen.queryByText(/Soldeck (operator|administrator)/)).toBeNull();
  });

  it('blocks a disconnected project', async () => {
    getApplicationsRuntimeMock.mockResolvedValue(service({
      getEnvironmentOverview: vi.fn().mockResolvedValue({ environment, cloudTarget: { ...target, disconnectedAt: new Date() } }),
    }));
    render(await DeployPage({ params: params({ id: 't-1', envId: 'env-1' }), searchParams: params({}) }));
    expect(screen.getByText('Reconnect this GCP project from Projects to deploy a Service.')).toBeTruthy();
  });

  it('deploys to a protected environment (the typed name stays)', async () => {
    resolvePageAuthMock.mockResolvedValue({ status: 'authenticated', actor: { organizationId: 'org-1', actor: 'a' } });
    getApplicationsRuntimeMock.mockResolvedValue(service({
      getEnvironmentOverview: vi.fn().mockResolvedValue({ environment: { ...environment, protectionTier: 'protected' }, cloudTarget: { ...target, disconnectedAt: null } }),
    }));
    render(await DeployPage({ params: params({ id: 't-1', envId: 'env-1' }), searchParams: params({ source: 'image' }) }));
    expect(screen.getByLabelText(/^Type staging to confirm/)).toBeTruthy();
  });

  it('links the template source to Blueprints with the project and environment', async () => {
    render(await DeployPage({ params: params({ id: 't-1', envId: 'env-1' }), searchParams: params({ source: 'template' }) }));
    const href = screen.getByRole('link', { name: /Browse blueprints/ }).getAttribute('href') ?? '';
    expect(href.startsWith('/blueprints?')).toBe(true);
    const query = new URLSearchParams(href.split('?', 2)[1]);
    expect(query.get('projectId')).toBe('t-1');
    expect(query.get('environmentId')).toBe('env-1');
  });
});

describe('/projects/{id}', () => {
  it('redirects to the default environment and keeps the query', async () => {
    await expect(ProjectWorkspacePage({ params: params({ id: 't-1' }), searchParams: params({ tab: 'workloads', q: 'x' }) }))
      .rejects.toMatchObject(redirectTo('/projects/t-1/environments/env-1?tab=workloads&q=x'));
  });

  it('keeps the Blueprints redirect', async () => {
    await expect(ProjectWorkspacePage({ params: params({ id: 't-1' }), searchParams: params({ tab: 'blueprints' }) }))
      .rejects.toMatchObject(redirectTo('/blueprints?projectId=t-1'));
  });

  it('creates the default environment for operators, retrying under another name on a conflict', async () => {
    const createProjectEnvironment = vi.fn()
      .mockRejectedValueOnce(new EnvironmentConflict('taken'))
      .mockResolvedValueOnce({ ...environment, id: 'env-new' });
    getApplicationsRuntimeMock.mockResolvedValue(service({
      findDefaultProjectEnvironment: vi.fn().mockResolvedValue(null),
      createProjectEnvironment,
    }));
    await expect(ProjectWorkspacePage({ params: params({ id: 't-1' }), searchParams: params({}) }))
      .rejects.toMatchObject(redirectTo('/projects/t-1/environments/env-new'));
    expect(createProjectEnvironment.mock.calls.map(call => call[1].name)).toEqual(['default', 'default-t-1']);
  });

  it('redirects a disconnected project to its default environment', async () => {
    getCloudTargetsMock.mockResolvedValue({ list: vi.fn().mockResolvedValue([]) });
    getApplicationsRuntimeMock.mockResolvedValue(service({
      findDefaultProjectEnvironment: vi.fn().mockResolvedValue({ ...listed[0], cloudTargetId: 't-gone', id: 'env-9' }),
    }));
    await expect(ProjectWorkspacePage({ params: params({ id: 't-gone' }), searchParams: params({ tab: 'activity' }) }))
      .rejects.toMatchObject(redirectTo('/projects/t-gone/environments/env-9?tab=activity'));
  });

  it('returns notFound for an unknown project', async () => {
    getCloudTargetsMock.mockResolvedValue({ list: vi.fn().mockResolvedValue([]) });
    getApplicationsRuntimeMock.mockResolvedValue(service({
      findDefaultProjectEnvironment: vi.fn().mockRejectedValue(new EnvironmentNotFound('Project not found.')),
    }));
    await expect(ProjectWorkspacePage({ params: params({ id: 'nope' }), searchParams: params({}) }))
      .rejects.toThrow(NOT_FOUND);
  });

  it('creates the default environment for anyone signed in when the project has none, and opens it', async () => {
    resolvePageAuthMock.mockResolvedValue({
      status: 'authenticated',
      actor: { organizationId: 'org-1', actor: 'v', googleEmail: 'you@example.com' },
    });
    const createProjectEnvironment = vi.fn().mockResolvedValue({ ...environment, id: 'env-new' });
    getApplicationsRuntimeMock.mockResolvedValue(service({
      findDefaultProjectEnvironment: vi.fn().mockResolvedValue(null),
      createProjectEnvironment,
    }));
    await expect(ProjectWorkspacePage({ params: params({ id: 't-1' }), searchParams: params({}) }))
      .rejects.toMatchObject(redirectTo('/projects/t-1/environments/env-new'));
    expect(createProjectEnvironment).toHaveBeenCalledWith('t-1', { name: 'default', protectionTier: 'standard' });
  });
});
