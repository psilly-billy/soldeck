// @vitest-environment jsdom
/**
 * Routes `/databases/{origin}/{id}` and `/secrets/{origin}/{id}`, and the server loader behind
 * them: auth gate, 404s, `?env=` validation for resources that exist only in GCP, the
 * no-environment case, and organization scoping.
 */
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  notFound: vi.fn(() => { throw new Error('NEXT_NOT_FOUND'); }),
  resolvePageAuth: vi.fn(),
  query: vi.fn(),
  loadEnvironment: vi.fn(),
  findDefaultProjectEnvironment: vi.fn(),
  listProjectEnvironments: vi.fn(async () => []),
  listForCloudTarget: vi.fn(async () => []),
  auditQuery: vi.fn(async () => ({ entries: [] })),
  listForEnvironment: vi.fn(),
}));

vi.mock('next/navigation', () => ({ notFound: mocks.notFound, useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/server-auth', () => ({ resolvePageAuth: mocks.resolvePageAuth }));
vi.mock('@/runtime', () => ({
  getRuntime: async () => ({ pool: { query: mocks.query } }),
  getApplicationsRuntime: async () => ({
    findDefaultProjectEnvironment: mocks.findDefaultProjectEnvironment,
    listProjectEnvironments: mocks.listProjectEnvironments,
  }),
}));
vi.mock('@/app/projects/workspace-page', () => ({ loadEnvironment: mocks.loadEnvironment }));
vi.mock('@/external-resources-api', () => ({ getExternalResourcesService: async () => ({ listForCloudTarget: mocks.listForCloudTarget }) }));
vi.mock('@/audit-log-api', () => ({ getAuditLogExplorer: async () => ({ query: mocks.auditQuery }) }));
vi.mock('@/managed-extras-api', () => ({ getManagedExtras: async () => ({ listForEnvironment: mocks.listForEnvironment }) }));
vi.mock('@/components/auth-gate', () => ({
  AuthGate: ({ status }: { status: string }) => <div data-testid="auth-gate">{status}</div>,
}));
vi.mock('@/components/resource-detail/resource-workspace', () => ({
  ResourceWorkspace: ({ children, removedHref, environment }: { children: React.ReactNode; removedHref: string; environment: { id: string } }) => (
    <div data-testid="workspace" data-removed={removedHref} data-env={environment.id}>{children}</div>
  ),
}));
vi.mock('@/components/databases/database-detail', () => ({
  DatabaseDetailView: (props: Record<string, unknown>) => <pre data-testid="database-view">{JSON.stringify(props)}</pre>,
}));
vi.mock('@/components/secrets/secret-detail', () => ({
  SecretDetailView: (props: Record<string, unknown>) => <pre data-testid="secret-view">{JSON.stringify(props)}</pre>,
}));

import DatabaseDetailPage from '../apps/web/src/app/databases/[origin]/[id]/page';
import SecretDetailPage from '../apps/web/src/app/secrets/[origin]/[id]/page';
import { loadResourceWorkspace } from '../apps/web/src/components/resource-detail/load-resource-workspace';

const ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const ENV = '33333333-3333-4333-8333-333333333333';
const OTHER_ENV = '44444444-4444-4444-8444-444444444444';
const actor = { organizationId: 'org-1', actor: 'v@example.com' };

const cloudTarget = {
  id: PROJECT_ID, organizationId: 'org-1', projectId: 'soldeck-sandbox', displayName: 'Sandbox', defaultRegion: 'us-central1',
  status: 'healthy', diagnostics: [], disconnectedAt: null,
};
const environment = { id: ENV, organizationId: 'org-1', applicationId: 'app-1', cloudTargetId: PROJECT_ID, name: 'prod', protectionTier: 'protected' };

const externalRow = {
  id: ID, organizationId: 'org-1', cloudTargetId: PROJECT_ID, projectId: 'soldeck-sandbox', cloudTargetDisplayName: 'Sandbox',
  resourceType: 'database', nativeName: 'legacy-db', region: 'us-central1', status: 'RUNNABLE', metadata: null, lastSyncedAt: '2026-11-27T00:00:00.000Z',
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolvePageAuth.mockResolvedValue({ status: 'authenticated', actor });
  mocks.loadEnvironment.mockImplementation(async (_actor: unknown, id: string) => ({ environment: { ...environment, id }, cloudTarget }));
});

function viewProps(testId: string) {
  return JSON.parse(screen.getByTestId(testId).textContent ?? '{}') as Record<string, unknown>;
}

describe('Database and Secret pages', () => {
  it('renders the AuthGate when not signed in', async () => {
    mocks.resolvePageAuth.mockResolvedValueOnce({ status: 'unauthenticated', message: 'Sign in' });
    render(await DatabaseDetailPage({ params: Promise.resolve({ origin: 'managed', id: ID }) }));
    expect(screen.getByTestId('auth-gate').textContent).toBe('unauthenticated');
  });

  it('404s on an unknown origin, a non-UUID id, or a resource outside the organization', async () => {
    await expect(DatabaseDetailPage({ params: Promise.resolve({ origin: 'other', id: ID }) })).rejects.toThrow(/NEXT_NOT_FOUND|404/);
    await expect(SecretDetailPage({ params: Promise.resolve({ origin: 'managed', id: 'nope' }) })).rejects.toThrow(/NEXT_NOT_FOUND|404/);
    mocks.query.mockResolvedValueOnce({ rows: [] });
    await expect(DatabaseDetailPage({ params: Promise.resolve({ origin: 'managed', id: ID }) })).rejects.toThrow(/NEXT_NOT_FOUND|404/);
    expect(mocks.query.mock.calls[0][1]).toEqual(['org-1', ID, 'database']);
  });

  it('a Managed database renders in its own environment with ?tab= passed through', async () => {
    mocks.query.mockResolvedValueOnce({ rows: [{ environmentId: ENV }] });
    mocks.listForEnvironment.mockResolvedValueOnce([{ id: ID, name: 'orders-db', resourceType: 'database' }]);
    render(await DatabaseDetailPage({
      params: Promise.resolve({ origin: 'managed', id: ID }),
      searchParams: Promise.resolve({ tab: 'backups', env: OTHER_ENV }),
    }));
    const props = viewProps('database-view');
    expect(props.environment).toEqual({ id: ENV, name: 'prod' });
    expect(props.contextEnvironmentId).toBeNull();
    expect(props.initialTab).toBe('backups');
    expect(screen.getByTestId('workspace').getAttribute('data-removed'))
      .toBe(`/projects/${PROJECT_ID}/environments/${ENV}?tab=resources&kind=database`);
  });

  it('a Secret page passes ?action=rotate through', async () => {
    mocks.query.mockResolvedValueOnce({ rows: [{ environmentId: ENV }] });
    mocks.listForEnvironment.mockResolvedValueOnce([{ id: ID, name: 'api-key', resourceType: 'secret' }]);
    render(await SecretDetailPage({
      params: Promise.resolve({ origin: 'managed', id: ID }),
      searchParams: Promise.resolve({ action: 'rotate' }),
    }));
    expect(viewProps('secret-view').initialAction).toBe('rotate');
    expect(mocks.query.mock.calls[0][1]).toEqual(['org-1', ID, 'secret']);
  });

  it('a project with no environment gets a clear message instead of a crash', async () => {
    mocks.query.mockResolvedValueOnce({ rows: [externalRow] });
    mocks.findDefaultProjectEnvironment.mockResolvedValueOnce(null);
    render(await DatabaseDetailPage({ params: Promise.resolve({ origin: 'external', id: ID }) }));
    expect(screen.getByText(/does not have a workspace environment yet/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open soldeck-sandbox' }).getAttribute('href')).toBe(`/projects/${PROJECT_ID}`);
  });
});

describe('loadResourceWorkspace for a resource that exists only in GCP', () => {
  it('uses ?env= when it is an environment of the same project', async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [externalRow] })
      .mockResolvedValueOnce({ rows: [{ id: OTHER_ENV }] });
    const loaded = await loadResourceWorkspace(actor as never, { kind: 'database', origin: 'external', id: ID, contextEnvironmentId: OTHER_ENV });
    expect(mocks.query.mock.calls[1][1]).toEqual(['org-1', OTHER_ENV, PROJECT_ID]);
    expect(loaded.status).toBe('ok');
    if (loaded.status !== 'ok') return;
    expect(loaded.environment).toBeNull();
    expect(loaded.workspaceEnvironmentId).toBe(OTHER_ENV);
    expect(loaded.seed.external?.nativeName).toBe('legacy-db');
    expect(mocks.findDefaultProjectEnvironment).not.toHaveBeenCalled();
  });

  it('falls back to the default environment when ?env= is foreign or malformed', async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [externalRow] })
      .mockResolvedValueOnce({ rows: [] });
    mocks.findDefaultProjectEnvironment.mockResolvedValue({ id: ENV });
    const foreign = await loadResourceWorkspace(actor as never, { kind: 'database', origin: 'external', id: ID, contextEnvironmentId: OTHER_ENV });
    expect(foreign.status === 'ok' && foreign.workspaceEnvironmentId).toBe(ENV);

    mocks.query.mockReset();
    mocks.query.mockResolvedValueOnce({ rows: [externalRow] });
    const malformed = await loadResourceWorkspace(actor as never, { kind: 'database', origin: 'external', id: ID, contextEnvironmentId: 'x' });
    expect(malformed.status === 'ok' && malformed.workspaceEnvironmentId).toBe(ENV);
    expect(mocks.query).toHaveBeenCalledTimes(1);
  });

  it('keeps a disconnected project readable without listing GCP resources', async () => {
    mocks.query.mockResolvedValueOnce({ rows: [externalRow] });
    mocks.findDefaultProjectEnvironment.mockResolvedValue({ id: ENV });
    mocks.loadEnvironment.mockResolvedValueOnce({ environment, cloudTarget: { ...cloudTarget, disconnectedAt: '2026-11-28T00:00:00.000Z' } });
    const loaded = await loadResourceWorkspace(actor as never, { kind: 'database', origin: 'external', id: ID });
    expect(loaded.status === 'ok' && loaded.disconnected).toBe(true);
    expect(mocks.listForCloudTarget).not.toHaveBeenCalled();
  });
});
