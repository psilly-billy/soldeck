// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://soldeck.example"}

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HealthStatus } from '../apps/web/src/components/health-status';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('HealthStatus', () => {
  it('renders a valid 503 not_ready body with each component check', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      status: 'not_ready',
      database: { status: 'up' },
      schema: { status: 'current', expectedVersion: 35, actualVersion: 35 },
      worker: { status: 'stale', freshnessThresholdSeconds: 60 },
      authentication: { status: 'configured' },
    }, { status: 503 })));

    render(<HealthStatus />);
    expect(await screen.findByText('Not ready')).toBeTruthy();
    expect(screen.getByText('HTTP 503')).toBeTruthy();
    expect(screen.getByText('Stale')).toBeTruthy();
    expect(screen.getByText(/Expected v35 · Actual v35/)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('distinguishes network failure from a reported unready response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));

    render(<HealthStatus />);
    expect((await screen.findByRole('alert')).textContent).toContain('Could not reach /api/health');
  });

  it('says whether someone is signed in with Google', async () => {
    const report = (status: 'configured' | 'unconfigured') => Response.json({
      status: 'ok',
      database: { status: 'up' },
      schema: { status: 'current', expectedVersion: 51, actualVersion: 51 },
      worker: { status: 'fresh', freshnessThresholdSeconds: 60 },
      authentication: { status: 'configured' },
      provisioning: { status },
    });
    vi.stubGlobal('fetch', vi.fn(async () => report('configured')));
    const { unmount } = render(<HealthStatus />);
    const panel = (await screen.findByText('Google sign-in')).closest('section, div, li')!.parentElement!;
    expect(panel.textContent).toContain('Signed in');
    unmount();

    vi.stubGlobal('fetch', vi.fn(async () => report('unconfigured')));
    render(<HealthStatus />);
    expect(await screen.findByText('Signed out')).toBeTruthy();
  });
});
