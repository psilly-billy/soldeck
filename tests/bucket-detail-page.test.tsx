// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BucketError, bucketConsoleUrls, type BucketDetail } from '../packages/core/src/buckets';

const { notFoundMock, resolvePageAuthMock, getBucketsRuntimeMock } = vi.hoisted(() => ({
  notFoundMock: vi.fn(() => { throw new Error('NEXT_NOT_FOUND'); }),
  resolvePageAuthMock: vi.fn(),
  getBucketsRuntimeMock: vi.fn(),
}));

vi.mock('next/navigation', () => ({ notFound: notFoundMock }));
vi.mock('@/server-auth', () => ({ resolvePageAuth: resolvePageAuthMock }));
vi.mock('@/runtime', () => ({ getBucketsRuntime: getBucketsRuntimeMock }));
vi.mock('@/components/auth-gate', () => ({
  AuthGate: ({ status }: { status: string }) => <div data-testid="auth-gate">{status}</div>,
}));
vi.mock('@/components/buckets/bucket-detail', () => ({
  BucketDetailView: ({ initialDetail }: { initialDetail: BucketDetail }) => (
    <div data-testid="bucket-detail">{initialDetail.origin}:{initialDetail.bucketName}</div>
  ),
}));

import BucketDetailPage from '../apps/web/src/app/buckets/[origin]/[id]/page';

const VALID_ID = '11111111-1111-4111-8111-111111111111';

const sampleDetail: BucketDetail = {
  origin: 'external',
  resourceId: VALID_ID,
  bucketName: 'soldeck-logs-bucket',
  lastKnownStatus: 'active',
  provisioned: true,
  disconnected: false,
  target: { id: '22222222-2222-4222-8222-222222222222', projectId: 'example-project', displayName: 'Sandbox' },
  environment: null,
  protectedEnvironments: [],
  capability: { canDelete: true, reason: null, code: null, mode: 'external_operation', requiresExternalWriteConfirmation: true, warnings: [] },
  consoleUrls: bucketConsoleUrls('example-project', 'soldeck-logs-bucket'),
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('BucketDetailPage', () => {
  it('renders AuthGate when unauthenticated', async () => {
    resolvePageAuthMock.mockResolvedValueOnce({ status: 'unauthenticated', message: 'Sign in required' });
    const ui = await BucketDetailPage({ params: Promise.resolve({ origin: 'external', id: VALID_ID }) });
    render(ui);
    expect(screen.getByTestId('auth-gate').textContent).toBe('unauthenticated');
  });

  it('calls notFound on invalid origin or non-UUID id', async () => {
    resolvePageAuthMock.mockResolvedValue({ status: 'authenticated', actor: { organizationId: 'org-1', actor: 'a' } });
    await expect(BucketDetailPage({ params: Promise.resolve({ origin: 'other', id: VALID_ID }) })).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/);
    await expect(BucketDetailPage({ params: Promise.resolve({ origin: 'managed', id: 'not-a-uuid' }) })).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/);
  });

  it('loads BucketDetail and converts 404 BucketError to notFound', async () => {
    resolvePageAuthMock.mockResolvedValue({ status: 'authenticated', actor: { organizationId: 'org-1', actor: 'a' } });
    getBucketsRuntimeMock.mockResolvedValueOnce({ detail: vi.fn().mockResolvedValueOnce(sampleDetail) });
    const ui = await BucketDetailPage({ params: Promise.resolve({ origin: 'external', id: VALID_ID }) });
    render(ui);
    expect(screen.getByTestId('bucket-detail').textContent).toBe('external:soldeck-logs-bucket');

    getBucketsRuntimeMock.mockResolvedValueOnce({
      detail: vi.fn().mockRejectedValueOnce(new BucketError('not_found', 'Missing', 404)),
    });
    await expect(BucketDetailPage({ params: Promise.resolve({ origin: 'external', id: VALID_ID }) })).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/);
  });
});
