// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { resolvePageAuthMock, getCloudTargetsMock } = vi.hoisted(() => ({
  resolvePageAuthMock: vi.fn(),
  getCloudTargetsMock: vi.fn(),
}));

vi.mock('@/server-auth', () => ({ resolvePageAuth: resolvePageAuthMock }));
vi.mock('@/runtime', () => ({ getCloudTargets: getCloudTargetsMock }));
vi.mock('@/components/auth-gate', () => ({
  AuthGate: ({ status, message }: { status: string; message?: string }) => (
    <div data-testid="auth-gate">{status}:{message ?? ''}</div>
  ),
}));

import ExternalResourcesPage from '../apps/web/src/app/external-resources/page';

const targetA = {
  id: '11111111-1111-4111-8111-111111111111',
  organizationId: 'org-1',
  projectId: 'sandbox-a',
  displayName: 'Sandbox A',
  defaultRegion: 'us-central1',
  status: 'healthy',
  diagnostics: [],
};

const params = <T,>(value: T) => Promise.resolve(value);
const redirectTo = (url: string) => ({ digest: `NEXT_REDIRECT;replace;${url};307;` });

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  resolvePageAuthMock.mockResolvedValue({
    status: 'authenticated',
    actor: { organizationId: 'org-1', actor: 'alice' },
  });
  getCloudTargetsMock.mockResolvedValue({
    list: vi.fn().mockResolvedValue([targetA]),
  });
});

describe('/external-resources redirect', () => {
  it('shows AuthGate instead of redirecting when unauthenticated', async () => {
    resolvePageAuthMock.mockResolvedValue({ status: 'unauthenticated', message: 'Sign in required' });
    render(await ExternalResourcesPage({ searchParams: params({ cloudTargetId: targetA.id }) }));
    expect(screen.getByTestId('auth-gate').textContent).toBe('unauthenticated:Sign in required');
    expect(getCloudTargetsMock).not.toHaveBeenCalled();
  });

  it('redirects to / when no project parameter is present', async () => {
    await expect(ExternalResourcesPage({ searchParams: params({}) }))
      .rejects.toMatchObject(redirectTo('/'));
    expect(getCloudTargetsMock).not.toHaveBeenCalled();

    await expect(ExternalResourcesPage({ searchParams: params({ cloudTargetId: '   ' }) }))
      .rejects.toMatchObject(redirectTo('/'));
    expect(getCloudTargetsMock).not.toHaveBeenCalled();
  });

  it('redirects a valid cloudTargetId, targetId, or project to its Resources tab filtered to Existing in GCP', async () => {
    const expected = `/projects/${targetA.id}?tab=resources&origin=external`;

    for (const query of [
      { cloudTargetId: targetA.id },
      { targetId: targetA.id },
      { project: targetA.id },
      { targetId: [` ${targetA.id} `, 'other'] },
    ]) {
      const list = vi.fn().mockResolvedValue([targetA]);
      getCloudTargetsMock.mockResolvedValue({ list });
      await expect(ExternalResourcesPage({ searchParams: params(query) }))
        .rejects.toMatchObject(redirectTo(expected));
      expect(list).toHaveBeenCalledWith({ readOnly: true });
    }
  });

  it('redirects unknown, foreign-org, or malicious target parameters to / without building a URL from unvalidated input', async () => {
    for (const query of [
      { cloudTargetId: '22222222-2222-4222-8222-222222222222' },
      { targetId: 'foreign-target' },
      { project: '../admin?evil=1' },
      { project: 'https://evil.example' },
    ]) {
      await expect(ExternalResourcesPage({ searchParams: params(query) }))
        .rejects.toMatchObject(redirectTo('/'));
    }
  });
});
