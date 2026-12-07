// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { resolvePageAuthMock, getCloudTargetsMock, getExternalResourcesServiceMock, getAuditLogExplorerMock, getApplicationsRuntimeMock } = vi.hoisted(() => ({
  resolvePageAuthMock: vi.fn(),
  getCloudTargetsMock: vi.fn(),
  getExternalResourcesServiceMock: vi.fn(),
  getAuditLogExplorerMock: vi.fn(),
  getApplicationsRuntimeMock: vi.fn(),
}));

vi.mock('@/server-auth', () => ({ resolvePageAuth: resolvePageAuthMock }));
vi.mock('@/runtime', () => ({
  getCloudTargets: getCloudTargetsMock,
  getApplicationsRuntime: getApplicationsRuntimeMock,
}));
vi.mock('@/external-resources-api', () => ({ getExternalResourcesService: getExternalResourcesServiceMock }));
vi.mock('@/audit-log-api', () => ({ getAuditLogExplorer: getAuditLogExplorerMock }));
vi.mock('@/components/auth-gate', () => ({ AuthGate: () => <div>auth</div> }));
vi.mock('@/components/workspace/workspace', () => ({
  Workspace: ({ initialTab, initialLocation, googleEmail }: {
    initialTab?: string;
    initialLocation?: { tab: string; section?: string };
    googleEmail?: string | null;
  }) => (
    <div data-testid="workspace-iam">
      {initialTab}:{initialLocation?.section ?? 'none'}:{googleEmail ?? 'none'}
    </div>
  ),
}));
import ProjectWorkspacePage from '../apps/web/src/app/projects/[id]/page';
import EnvironmentWorkspacePage from '../apps/web/src/app/projects/[id]/environments/[envId]/page';

const target = { id: 't-1', organizationId: 'org-1', projectId: 'soldeck-sandbox', displayName: 'Sandbox', defaultRegion: 'us-central1', status: 'healthy', diagnostics: [] };
const environment = { id: 'env-1', organizationId: 'org-1', applicationId: 'app-1', name: 'default', cloudTargetId: 't-1', protectionTier: 'standard' };

/** `redirect()` throws an error whose digest carries the target URL. */
const redirectTo = (url: string) => ({ digest: `NEXT_REDIRECT;replace;${url};307;` });

beforeEach(() => {
  vi.clearAllMocks();
  getCloudTargetsMock.mockResolvedValue({ list: vi.fn().mockResolvedValue([target]) });
  getExternalResourcesServiceMock.mockResolvedValue({ listForCloudTarget: vi.fn().mockResolvedValue([]) });
  getAuditLogExplorerMock.mockResolvedValue({ query: vi.fn().mockResolvedValue({ entries: [] }) });
});

afterEach(() => {
  cleanup();
});

describe('Project workspace Access & setup integration', () => {
  it('a project without an Environment gets its default one, then opens Access & setup (no read-only fallback)', async () => {
    resolvePageAuthMock.mockResolvedValue({ status: 'authenticated', actor: { organizationId: 'org-1', actor: 'v', googleEmail: 'you@example.com' } });
    const listed = [{ ...environment, applicationName: 'soldeck-sandbox', isDefault: true }];
    const listProjectEnvironments = vi.fn().mockResolvedValueOnce([]).mockResolvedValue(listed);
    const createProjectEnvironment = vi.fn().mockResolvedValue(environment);
    getApplicationsRuntimeMock.mockResolvedValue({
      findDefaultProjectEnvironment: vi.fn().mockResolvedValue(null),
      listProjectEnvironments,
      createProjectEnvironment,
      getEnvironmentOverview: vi.fn().mockResolvedValue({ environment, cloudTarget: { ...target, disconnectedAt: null } }),
    });
    // The legacy id redirects to the project area's Access & setup tab first.
    await expect(ProjectWorkspacePage({
      params: Promise.resolve({ id: 't-1' }),
      searchParams: Promise.resolve({ tab: 'iam' }),
    })).rejects.toMatchObject(redirectTo('/projects/t-1?tab=access'));
    render(await ProjectWorkspacePage({
      params: Promise.resolve({ id: 't-1' }),
      searchParams: Promise.resolve({ tab: 'access' }),
    }));
    expect(createProjectEnvironment).toHaveBeenCalledWith('t-1', { name: 'default', protectionTier: 'standard' });
    expect(screen.getByTestId('workspace-iam').textContent).toContain('you@example.com');
    expect(screen.queryByText(/read-only Access & setup information/i)).toBeNull();
  });

  it('redirects legacy ?tab=iam on an environment URL to the project area Access & setup tab', async () => {
    resolvePageAuthMock.mockResolvedValue({ status: 'authenticated', actor: { organizationId: 'org-1', actor: 'a', googleEmail: 'admin@example.com' } });
    getApplicationsRuntimeMock.mockResolvedValue({
      getEnvironmentOverview: vi.fn().mockResolvedValue({ environment, cloudTarget: { ...target, disconnectedAt: null } }),
      listProjectEnvironments: vi.fn().mockResolvedValue([{ ...environment, applicationName: 'soldeck-sandbox', isDefault: true }]),
    });
    await expect(EnvironmentWorkspacePage({
      params: Promise.resolve({ id: 't-1', envId: 'env-1' }),
      searchParams: Promise.resolve({ tab: 'iam' }),
    })).rejects.toMatchObject(redirectTo('/projects/t-1?tab=access&env=env-1'));
  });

  it('redirects ?tab=apis on an environment URL to the project area APIs tab', async () => {
    resolvePageAuthMock.mockResolvedValue({ status: 'authenticated', actor: { organizationId: 'org-1', actor: 'a', googleEmail: 'admin@example.com' } });
    getApplicationsRuntimeMock.mockResolvedValue({
      getEnvironmentOverview: vi.fn().mockResolvedValue({ environment, cloudTarget: { ...target, disconnectedAt: null } }),
      listProjectEnvironments: vi.fn().mockResolvedValue([{ ...environment, applicationName: 'soldeck-sandbox', isDefault: true }]),
    });
    await expect(EnvironmentWorkspacePage({
      params: Promise.resolve({ id: 't-1', envId: 'env-1' }),
      searchParams: Promise.resolve({ tab: 'apis' }),
    })).rejects.toMatchObject(redirectTo('/projects/t-1?tab=apis&env=env-1'));
  });
});
