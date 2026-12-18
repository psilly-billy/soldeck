// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://soldeck.example"}

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HealthStatus } from '../apps/web/src/components/health-status';
import { HealthProvider } from '../apps/web/src/components/worker-status';
import AppError from '../apps/web/src/app/error';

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

  it('while the database is down, says what to do and does not claim that nobody is signed in', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      status: 'not_ready',
      database: { status: 'down' },
      schema: { status: 'unknown', expectedVersion: 64, actualVersion: null },
      worker: { status: 'unknown', freshnessThresholdSeconds: 60 },
      authentication: { status: 'configured' },
      provisioning: { status: 'unknown' },
    }, { status: 503 })));
    render(<HealthStatus />);
    expect(await screen.findByText(/Soldeck's database is not running or cannot be reached\. Check that Docker is running/)).toBeTruthy();
    const panel = screen.getByText('Google sign-in').closest('section, div, li')!.parentElement!;
    expect(panel.textContent).toContain('Not known until the database check passes');
    expect(screen.queryByText('Signed out')).toBeNull();
  });

  it('the error page says the database is down, from the health check, never from the error text', async () => {
    const health = (database: 'up' | 'down') => vi.fn(async () => Response.json({
      status: 'not_ready', database: { status: database },
      schema: { status: 'unknown', expectedVersion: 64, actualVersion: null },
      worker: { status: 'unknown', freshnessThresholdSeconds: 60 },
      authentication: { status: 'configured' },
    }, { status: 503 }));
    const failure = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5439'), { digest: '333329139' });
    vi.stubGlobal('fetch', health('down'));
    const { unmount } = render(<HealthProvider><AppError error={failure} reset={() => undefined} /></HealthProvider>);
    expect(await screen.findByText("Soldeck's database is not running")).toBeTruthy();
    expect(screen.getByText(/stop Soldeck \(Ctrl-C where pnpm start runs\) and run pnpm start again/)).toBeTruthy();
    expect(screen.getByText('Reference: 333329139')).toBeTruthy();
    expect(document.body.textContent).not.toContain('ECONNREFUSED');
    unmount();

    vi.stubGlobal('fetch', health('up'));
    render(<HealthProvider><AppError error={failure} reset={() => undefined} /></HealthProvider>);
    expect(await screen.findByText('Something went wrong')).toBeTruthy();
    expect(document.body.textContent).not.toContain('ECONNREFUSED');
  });
});
