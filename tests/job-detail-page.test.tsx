// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { jobConsoleUrls, JobError, type JobDetail } from '../packages/core/src/jobs';

const { resolvePageAuthMock, getJobsRuntimeMock } = vi.hoisted(() => ({
  resolvePageAuthMock: vi.fn(),
  getJobsRuntimeMock: vi.fn(),
}));

vi.mock('@/server-auth', () => ({ resolvePageAuth: resolvePageAuthMock }));
vi.mock('@/runtime', () => ({ getJobsRuntime: getJobsRuntimeMock }));
vi.mock('@/components/auth-gate', () => ({
  AuthGate: ({ status }: { status: string }) => <div data-testid="auth-gate">{status}</div>,
}));
vi.mock('@/components/jobs/job-detail', () => ({
  JobDetailView: ({ initialDetail, initialAction }: { initialDetail: JobDetail; initialAction?: string }) => (
    <div data-testid="job-detail">{initialDetail.origin}:{initialDetail.jobName}:{initialAction ?? ''}</div>
  ),
}));

import JobDetailPage from '../apps/web/src/app/jobs/[origin]/[id]/page';

const VALID_ID = '11111111-1111-4111-8111-111111111111';

const sampleDetail: JobDetail = {
  origin: 'managed',
  resourceId: VALID_ID,
  projectId: 'soldeck-sandbox',
  region: 'us-central1',
  jobName: 'nightly-etl',
  target: { id: '22222222-2222-4222-8222-222222222222', projectId: 'soldeck-sandbox', displayName: 'Sandbox' },
  provisioned: true,
  disconnected: false,
  lastKnownStatus: 'active',
  environment: { id: '33333333-3333-4333-8333-333333333333', name: 'staging', protectionTier: 'standard' },
  protectedEnvironments: [],
  capability: { canRun: true, canCancel: true, canManageSchedules: true, code: null, reason: null, requiresExternalWriteConfirmation: false },
  consoleUrls: jobConsoleUrls('soldeck-sandbox', 'us-central1', 'nightly-etl'),
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('JobDetailPage', () => {
  it('renders AuthGate when unauthenticated', async () => {
    resolvePageAuthMock.mockResolvedValueOnce({ status: 'unauthenticated', message: 'Sign in required' });
    const ui = await JobDetailPage({
      params: Promise.resolve({ origin: 'managed', id: VALID_ID }),
      searchParams: Promise.resolve({}),
    });
    render(ui);
    expect(screen.getByTestId('auth-gate').textContent).toBe('unauthenticated');
  });

  it('calls notFound on invalid origin or non-UUID id', async () => {
    resolvePageAuthMock.mockResolvedValue({ status: 'authenticated', actor: { organizationId: 'org-1', actor: 'op' } });
    await expect(JobDetailPage({
      params: Promise.resolve({ origin: 'other', id: VALID_ID }),
      searchParams: Promise.resolve({}),
    })).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/);
    await expect(JobDetailPage({
      params: Promise.resolve({ origin: 'external', id: 'bad-id' }),
      searchParams: Promise.resolve({}),
    })).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/);
  });

  it('loads JobDetail with action query param and converts 404 JobError to notFound', async () => {
    resolvePageAuthMock.mockResolvedValue({ status: 'authenticated', actor: { organizationId: 'org-1', actor: 'op' } });
    getJobsRuntimeMock.mockResolvedValueOnce({ detail: vi.fn().mockResolvedValueOnce(sampleDetail) });
    const ui = await JobDetailPage({
      params: Promise.resolve({ origin: 'managed', id: VALID_ID }),
      searchParams: Promise.resolve({ action: 'run' }),
    });
    render(ui);
    expect(screen.getByTestId('job-detail').textContent).toBe('managed:nightly-etl:run');

    getJobsRuntimeMock.mockResolvedValueOnce({
      detail: vi.fn().mockRejectedValueOnce(new JobError('not_found', 'Missing', 404)),
    });
    await expect(JobDetailPage({
      params: Promise.resolve({ origin: 'managed', id: VALID_ID }),
      searchParams: Promise.resolve({}),
    })).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/);
  });
});
