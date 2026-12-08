/**
 * Server detail page routes (`/databases/{origin}/{id}`, `/secrets/{origin}/{id}`,
 * `/buckets/{origin}/{id}`, `/jobs/{origin}/{id}`) and `loadResourceWorkspace`: auth gate, 404s,
 * `?env=` validation, no-environment handling, and organization scoping.
 */
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BucketError, bucketConsoleUrls, type BucketDetail } from '../packages/core/src/buckets';
import { JobError, jobConsoleUrls, type JobDetail } from '../packages/core/src/jobs';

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
  getBucketsRuntime: vi.fn(),
  getJobsRuntime: vi.fn(),
}));

vi.mock('next/navigation', () => ({ notFound: mocks.notFound, useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/server-auth', () => ({ resolvePageAuth: mocks.resolvePageAuth }));
vi.mock('@/runtime', () => ({
  getRuntime: async () => ({ pool: { query: mocks.query } }),
  getApplicationsRuntime: async () => ({
    findDefaultProjectEnvironment: mocks.findDefaultProjectEnvironment,
    listProjectEnvironments: mocks.listProjectEnvironments,
  }),
  getBucketsRuntime: mocks.getBucketsRuntime,
  getJobsRuntime: mocks.getJobsRuntime,
}));
vi.mock('@/app/projects/workspace-page', () => ({ loadEnvironment: mocks.loadEnvironment }));
vi.mock('@/external-resources-api', () => ({ getExternalResourcesService: async () => ({ listForCloudTarget: mocks.listForCloudTarget }) }));
vi.mock('@/audit-log-api', () => ({ getAuditLogExplorer: async () => ({ query: mocks.auditQuery }) }));
vi.mock('@/managed-extras-api', () => ({ getManagedExtras: async () => ({ listForEnvironment: mocks.listForEnvironment }) }));
vi.mock('@/components/auth-gate', () => ({
  AuthGate: ({ status }: { status: string }) => <div data-testid="auth-gate">{status}</div>,
}));
vi.mock('@/components/resource-detail/resource-workspace', () => ({
  ResourceWorkspace: ({ children, removedHref, environment }: { children: ReactNode; removedHref: string; environment: { id: string } }) => (
    <div data-testid="workspace" data-removed={removedHref} data-env={environment.id}>{children}</div>
  ),
}));
vi.mock('@/components/databases/database-detail', () => ({
  DatabaseDetailView: (props: Record<string, unknown>) => <pre data-testid="database-view">{JSON.stringify(props)}</pre>,
}));
vi.mock('@/components/secrets/secret-detail', () => ({
  SecretDetailView: (props: Record<string, unknown>) => <pre data-testid="secret-view">{JSON.stringify(props)}</pre>,
}));
vi.mock('@/components/buckets/bucket-detail', () => ({
  BucketDetailView: ({ initialDetail }: { initialDetail: BucketDetail }) => (
    <div data-testid="bucket-detail">{initialDetail.origin}:{initialDetail.bucketName}</div>
  ),
}));
vi.mock('@/components/jobs/job-detail', () => ({
  JobDetailView: ({ initialDetail, initialAction }: { initialDetail: JobDetail; initialAction?: string }) => (
    <div data-testid="job-detail">{initialDetail.origin}:{initialDetail.jobName}:{initialAction ?? ''}</div>
  ),
}));

import DatabaseDetailPage from '../apps/web/src/app/databases/[origin]/[id]/page';
import SecretDetailPage from '../apps/web/src/app/secrets/[origin]/[id]/page';
import BucketDetailPage from '../apps/web/src/app/buckets/[origin]/[id]/page';
import JobDetailPage from '../apps/web/src/app/jobs/[origin]/[id]/page';
import { loadResourceWorkspace } from '../apps/web/src/components/resource-detail/load-resource-workspace';

const ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const ENV = '33333333-3333-4333-8333-333333333333';
const OTHER_ENV = '44444444-4444-4444-8444-444444444444';
const actor = { organizationId: 'org-1', actor: 'v@example.com' };

const cloudTarget = {
  id: PROJECT_ID, organizationId: 'org-1', projectId: 'example-project', displayName: 'Sandbox', defaultRegion: 'us-central1',
  status: 'healthy', diagnostics: [], disconnectedAt: null,
};
const environment = { id: ENV, organizationId: 'org-1', applicationId: 'app-1', cloudTargetId: PROJECT_ID, name: 'prod', protectionTier: 'protected' };

const externalRow = {
  id: ID, organizationId: 'org-1', cloudTargetId: PROJECT_ID, projectId: 'example-project', cloudTargetDisplayName: 'Sandbox',
  resourceType: 'database', nativeName: 'legacy-db', region: 'us-central1', status: 'RUNNABLE', metadata: null, lastSyncedAt: '2026-11-27T00:00:00.000Z',
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolvePageAuth.mockResolvedValue({ status: 'authenticated', actor });
  mocks.loadEnvironment.mockImplementation(async (_actor: unknown, id: string) => ({ environment: { ...environment, id }, cloudTarget }));
});

function decodeHtml(text: string): string {
  return text.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

function testIdText(html: string, testId: string): string {
  const match = html.match(new RegExp(`data-testid="${testId}"[^>]*>([^<]*)<`));
  expect(match).toBeTruthy();
  return decodeHtml(match![1]);
}

function viewProps(html: string, testId: string) {
  return JSON.parse(testIdText(html, testId)) as Record<string, unknown>;
}

describe('Database and Secret pages', () => {
  it('renders the AuthGate when not signed in', async () => {
    mocks.resolvePageAuth.mockResolvedValueOnce({ status: 'unauthenticated', message: 'Sign in' });
    const html = renderToStaticMarkup(await DatabaseDetailPage({ params: Promise.resolve({ origin: 'managed', id: ID }) }));
    expect(testIdText(html, 'auth-gate')).toBe('unauthenticated');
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
    const html = renderToStaticMarkup(await DatabaseDetailPage({
      params: Promise.resolve({ origin: 'managed', id: ID }),
      searchParams: Promise.resolve({ tab: 'backups', env: OTHER_ENV }),
    }));
    const props = viewProps(html, 'database-view');
    expect(props.environment).toEqual({ id: ENV, name: 'prod' });
    expect(props.contextEnvironmentId).toBeNull();
    expect(props.initialTab).toBe('backups');
    expect(decodeHtml(html)).toContain(`data-removed="/projects/${PROJECT_ID}/environments/${ENV}?tab=resources&kind=database"`);
  });

  it('a Secret page passes ?action=rotate through', async () => {
    mocks.query.mockResolvedValueOnce({ rows: [{ environmentId: ENV }] });
    mocks.listForEnvironment.mockResolvedValueOnce([{ id: ID, name: 'api-key', resourceType: 'secret' }]);
    const html = renderToStaticMarkup(await SecretDetailPage({
      params: Promise.resolve({ origin: 'managed', id: ID }),
      searchParams: Promise.resolve({ action: 'rotate' }),
    }));
    expect(viewProps(html, 'secret-view').initialAction).toBe('rotate');
    expect(mocks.query.mock.calls[0][1]).toEqual(['org-1', ID, 'secret']);
  });

  it('a project with no environment gets a clear message instead of a crash', async () => {
    mocks.query.mockResolvedValueOnce({ rows: [externalRow] });
    mocks.findDefaultProjectEnvironment.mockResolvedValueOnce(null);
    const html = renderToStaticMarkup(await DatabaseDetailPage({ params: Promise.resolve({ origin: 'external', id: ID }) }));
    expect(html).toContain('does not have a workspace environment yet');
    expect(html).toContain(`href="/projects/${PROJECT_ID}"`);
    expect(html).toContain('Open example-project');
  });
});

describe('BucketDetailPage', () => {
  const sampleBucketDetail: BucketDetail = {
    origin: 'external',
    resourceId: ID,
    bucketName: 'soldeck-logs-bucket',
    lastKnownStatus: 'active',
    provisioned: true,
    disconnected: false,
    target: { id: PROJECT_ID, projectId: 'example-project', displayName: 'Sandbox' },
    environment: null,
    protectedEnvironments: [],
    capability: { canDelete: true, reason: null, code: null, mode: 'external_operation', requiresExternalWriteConfirmation: true, warnings: [] },
    consoleUrls: bucketConsoleUrls('example-project', 'soldeck-logs-bucket'),
  };

  it('renders AuthGate when unauthenticated', async () => {
    mocks.resolvePageAuth.mockResolvedValueOnce({ status: 'unauthenticated', message: 'Sign in required' });
    const html = renderToStaticMarkup(await BucketDetailPage({ params: Promise.resolve({ origin: 'external', id: ID }) }));
    expect(testIdText(html, 'auth-gate')).toBe('unauthenticated');
  });

  it('calls notFound on invalid origin or non-UUID id', async () => {
    await expect(BucketDetailPage({ params: Promise.resolve({ origin: 'other', id: ID }) })).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/);
    await expect(BucketDetailPage({ params: Promise.resolve({ origin: 'managed', id: 'not-a-uuid' }) })).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/);
  });

  it('loads BucketDetail and converts 404 BucketError to notFound', async () => {
    mocks.getBucketsRuntime.mockResolvedValueOnce({ detail: vi.fn().mockResolvedValueOnce(sampleBucketDetail) });
    const html = renderToStaticMarkup(await BucketDetailPage({ params: Promise.resolve({ origin: 'external', id: ID }) }));
    expect(testIdText(html, 'bucket-detail')).toBe('external:soldeck-logs-bucket');

    mocks.getBucketsRuntime.mockResolvedValueOnce({
      detail: vi.fn().mockRejectedValueOnce(new BucketError('not_found', 'Missing', 404)),
    });
    await expect(BucketDetailPage({ params: Promise.resolve({ origin: 'external', id: ID }) })).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/);
  });
});

describe('JobDetailPage', () => {
  const sampleJobDetail: JobDetail = {
    origin: 'managed',
    resourceId: ID,
    projectId: 'example-project',
    region: 'us-central1',
    jobName: 'nightly-etl',
    target: { id: PROJECT_ID, projectId: 'example-project', displayName: 'Sandbox' },
    provisioned: true,
    disconnected: false,
    lastKnownStatus: 'active',
    environment: { id: ENV, name: 'staging', protectionTier: 'standard' },
    protectedEnvironments: [],
    capability: { canRun: true, canCancel: true, canManageSchedules: true, code: null, reason: null, requiresExternalWriteConfirmation: false },
    consoleUrls: jobConsoleUrls('example-project', 'us-central1', 'nightly-etl'),
  };

  it('renders AuthGate when unauthenticated', async () => {
    mocks.resolvePageAuth.mockResolvedValueOnce({ status: 'unauthenticated', message: 'Sign in required' });
    const html = renderToStaticMarkup(await JobDetailPage({
      params: Promise.resolve({ origin: 'managed', id: ID }),
      searchParams: Promise.resolve({}),
    }));
    expect(testIdText(html, 'auth-gate')).toBe('unauthenticated');
  });

  it('calls notFound on invalid origin or non-UUID id', async () => {
    await expect(JobDetailPage({
      params: Promise.resolve({ origin: 'other', id: ID }),
      searchParams: Promise.resolve({}),
    })).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/);
    await expect(JobDetailPage({
      params: Promise.resolve({ origin: 'external', id: 'bad-id' }),
      searchParams: Promise.resolve({}),
    })).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/);
  });

  it('loads JobDetail with action query param and converts 404 JobError to notFound', async () => {
    mocks.getJobsRuntime.mockResolvedValueOnce({ detail: vi.fn().mockResolvedValueOnce(sampleJobDetail) });
    const html = renderToStaticMarkup(await JobDetailPage({
      params: Promise.resolve({ origin: 'managed', id: ID }),
      searchParams: Promise.resolve({ action: 'run' }),
    }));
    expect(testIdText(html, 'job-detail')).toBe('managed:nightly-etl:run');

    mocks.getJobsRuntime.mockResolvedValueOnce({
      detail: vi.fn().mockRejectedValueOnce(new JobError('not_found', 'Missing', 404)),
    });
    await expect(JobDetailPage({
      params: Promise.resolve({ origin: 'managed', id: ID }),
      searchParams: Promise.resolve({}),
    })).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/);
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
