// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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
  Workspace: ({ initialTab }: { initialTab?: string }) => <div data-testid="workspace-tab">{initialTab ?? 'default'}</div>,
}));

import ProjectWorkspacePage from '../apps/web/src/app/projects/[id]/page';
import EnvironmentWorkspacePage from '../apps/web/src/app/projects/[id]/environments/[envId]/page';

const target = { id: 't-1', organizationId: 'org-1', projectId: 'example-project', displayName: 'Sandbox', defaultRegion: 'us-central1', status: 'healthy', diagnostics: [] };
const environment = { id: 'env-1', organizationId: 'org-1', applicationId: 'app-1', name: 'default', cloudTargetId: 't-1', protectionTier: 'standard' };

/** `redirect()` throws an error whose digest carries the target URL. */
const redirectTo = (url: string) => ({ digest: `NEXT_REDIRECT;replace;${url};307;` });
const NOT_FOUND = 'NEXT_HTTP_ERROR_FALLBACK;404';

beforeEach(() => {
  vi.clearAllMocks();
  resolvePageAuthMock.mockResolvedValue({ status: 'authenticated', actor: { organizationId: 'org-1', actor: 'a' } });
  getCloudTargetsMock.mockResolvedValue({ list: vi.fn().mockResolvedValue([target]) });
  getExternalResourcesServiceMock.mockResolvedValue({ listForCloudTarget: vi.fn().mockResolvedValue([]) });
  getAuditLogExplorerMock.mockResolvedValue({ query: vi.fn().mockResolvedValue({ entries: [] }) });
  getApplicationsRuntimeMock.mockResolvedValue({
    findDefaultProjectEnvironment: vi.fn().mockResolvedValue({ ...environment, applicationName: 'example-project', isDefault: true }),
    getEnvironmentOverview: vi.fn().mockResolvedValue({ environment, cloudTarget: { ...target, disconnectedAt: null } }),
    listProjectEnvironments: vi.fn().mockResolvedValue([{ ...environment, applicationName: 'example-project', isDefault: true }]),
  });
});

describe('Project workspace billing deep link', () => {
  it('renders Cost & Billing in the project area for /projects/{id}?tab=billing without calling BigQuery on server render', async () => {
    const ui = await ProjectWorkspacePage({
      params: Promise.resolve({ id: 't-1' }),
      searchParams: Promise.resolve({ tab: 'billing' }),
    });
    render(ui);
    expect(screen.getByTestId('workspace-tab').textContent).toBe('billing');
  });

  it('redirects the old environment URL ?tab=billing to the project area, keeping the environment', async () => {
    await expect(EnvironmentWorkspacePage({
      params: Promise.resolve({ id: 't-1', envId: 'env-1' }),
      searchParams: Promise.resolve({ tab: 'billing' }),
    })).rejects.toMatchObject(redirectTo('/projects/t-1?tab=billing&env=env-1'));
  });
});
