// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { UpdateStatus } from '../scripts/soldeck/update-check';
import { AppShell } from '../apps/web/src/components/app-shell';
import { UPDATE_NOTICE_POLL_INTERVAL_MS, UPDATE_NOTICE_RECHECK_MS, UpdateNotice } from '../apps/web/src/components/update-notice';
import { UpdateSettings } from '../apps/web/src/app/settings/update-settings';

vi.mock('next/navigation', () => ({
  usePathname: () => '/',
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function statusFixture(overrides: Partial<UpdateStatus> = {}): UpdateStatus {
  return {
    enabled: true,
    current: '0.1.0-alpha.1',
    channel: 'prerelease',
    checkedAt: new Date().toISOString(),
    canUpdate: { ok: false, reason: 'In-app updates are not available yet. Follow the manual steps to update.' },
    ...overrides,
  };
}

function latestRelease(overrides: Partial<NonNullable<UpdateStatus['latest']>> = {}): NonNullable<UpdateStatus['latest']> {
  return {
    version: '0.1.0-alpha.2',
    tag: 'v0.1.0-alpha.2',
    publishedAt: '2026-12-16T12:00:00.000Z',
    notes: '## Highlights\n\n- Faster builds with `pnpm start`.',
    url: 'https://github.com/psilly-billy/soldeck/releases/tag/v0.1.0-alpha.2',
    ...overrides,
  };
}

describe('UpdateNotice sidebar chip', () => {
  test('is visible and links to /settings#updates when a newer release is available', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(statusFixture({ latest: latestRelease() }))));
    render(<UpdateNotice />);
    const link = await screen.findByRole('link', { name: 'Update available: 0.1.0-alpha.2' });
    expect(link.getAttribute('href')).toBe('/settings#updates');
  });

  test('is hidden when update checks are disabled', async () => {
    const fetchMock = vi.fn(async () => Response.json(statusFixture({ enabled: false, latest: latestRelease() })));
    vi.stubGlobal('fetch', fetchMock);
    render(<UpdateNotice />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/update/status', expect.objectContaining({ cache: 'no-store' })));
    await act(async () => {});
    expect(screen.queryByTestId('update-notice')).toBeNull();
  });

  test('is hidden when already on the latest version', async () => {
    const fetchMock = vi.fn(async () => Response.json(statusFixture({ latest: undefined })));
    vi.stubGlobal('fetch', fetchMock);
    render(<UpdateNotice />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(screen.queryByTestId('update-notice')).toBeNull();
  });

  test('is hidden when the status fetch fails or returns an HTTP error', async () => {
    const failFetch = vi.fn(async () => { throw new Error('offline'); });
    vi.stubGlobal('fetch', failFetch);
    const { unmount } = render(<UpdateNotice />);
    await waitFor(() => expect(failFetch).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(screen.queryByTestId('update-notice')).toBeNull();
    unmount();

    const errorFetch = vi.fn(async () => Response.json({ error: 'Unavailable' }, { status: 503 }));
    vi.stubGlobal('fetch', errorFetch);
    render(<UpdateNotice />);
    await waitFor(() => expect(errorFetch).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(screen.queryByTestId('update-notice')).toBeNull();
  });

  test('polls again after 6 hours and appears once a new release is reported', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let available = false;
    const fetchMock = vi.fn(async () => Response.json(statusFixture({
      latest: available ? latestRelease({ version: '0.2.0', tag: 'v0.2.0' }) : undefined,
    })));
    vi.stubGlobal('fetch', fetchMock);

    render(<UpdateNotice />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('update-notice')).toBeNull();

    available = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(UPDATE_NOTICE_POLL_INTERVAL_MS);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const link = await screen.findByRole('link', { name: 'Update available: 0.2.0' });
    expect(link.getAttribute('href')).toBe('/settings#updates');
  });

  test('asks once more after a few seconds when the first answer has no check yet', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let checked = false;
    const fetchMock = vi.fn(async () => Response.json(checked
      ? statusFixture({ checkedAt: new Date().toISOString(), latest: latestRelease() })
      : statusFixture({ checkedAt: undefined })));
    vi.stubGlobal('fetch', fetchMock);
    render(<UpdateNotice />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    checked = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(UPDATE_NOTICE_RECHECK_MS);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await screen.findByRole('link', { name: 'Update available: 0.1.0-alpha.2' })).toBeTruthy();
    // Only once: the next look is the six-hourly one.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(UPDATE_NOTICE_RECHECK_MS * 4);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test('does not ask again early when the first answer is a recent check', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const fetchMock = vi.fn(async () => Response.json(statusFixture({ checkedAt: new Date().toISOString() })));
    vi.stubGlobal('fetch', fetchMock);
    render(<UpdateNotice />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(UPDATE_NOTICE_RECHECK_MS * 2);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('appears in the AppShell sidebar when an update is available', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/update/status') return Response.json(statusFixture({ latest: latestRelease() }));
      if (url === '/api/auth/session') return Response.json({ signedIn: true, actor: 'ada@example.com' });
      return Response.json({});
    }));

    render(<AppShell><div>Body</div></AppShell>);
    const link = await screen.findByRole('link', { name: 'Update available: 0.1.0-alpha.2' });
    expect(link.getAttribute('href')).toBe('/settings#updates');
  });
});

describe('UpdateSettings panel', () => {
  test('shows version, channel, up-to-date message, manual upgrade info, and Check now action', async () => {
    let resolveCheck: ((value: Response) => void) | null = null;
    const calls: Array<{ url: string; method: string }> = [];
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method });
      if (url === '/api/update/check' && method === 'POST') {
        return new Promise<Response>(resolve => { resolveCheck = resolve; });
      }
      return Promise.resolve(Response.json(statusFixture()));
    }));

    render(<UpdateSettings />);
    expect(await screen.findByTestId('installed-version')).toHaveProperty('textContent', '0.1.0-alpha.1');
    expect(screen.getByTestId('update-channel').textContent).toBe('Prerelease');
    expect(screen.getByTestId('up-to-date').textContent).toContain("You're on the latest version");
    expect(screen.getByTestId('can-update-reason').textContent).toContain('In-app updates are not available yet');
    expect(screen.getByText(/SOLDECK_UPDATE_CHECK=off/)).toBeTruthy();
    expect(screen.getByText('docs/upgrading.md')).toBeTruthy();
    const guideLink = screen.getByRole('link', { name: /read the upgrade guide on GitHub/i });
    expect(guideLink.getAttribute('href')).toBe('https://github.com/psilly-billy/soldeck/blob/main/docs/upgrading.md');

    const checkButton = screen.getByRole('button', { name: 'Check now' }) as HTMLButtonElement;
    fireEvent.click(checkButton);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Checking…' })).toHaveProperty('disabled', true));
    expect(calls).toContainEqual({ url: '/api/update/check', method: 'POST' });

    await act(async () => {
      resolveCheck?.(Response.json(statusFixture({ latest: latestRelease() })));
    });
    expect(await screen.findByTestId('latest-release')).toBeTruthy();
    expect(screen.getByText('0.1.0-alpha.2')).toBeTruthy();
    expect(screen.getByTestId('release-notes').textContent).toContain('Faster builds with pnpm start.');
  });

  test('explains plainly when update checks are disabled and disables Check now', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(statusFixture({ enabled: false, checkedAt: undefined }))));
    render(<UpdateSettings />);
    expect(await screen.findByText('Update checks are turned off')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Check now' }) as HTMLButtonElement).disabled).toBe(true);
  });

  test('shows the error sentence when the last check failed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(statusFixture({
      checkedAt: undefined,
      error: 'Could not reach GitHub Releases. Check your internet connection.',
    }))));
    render(<UpdateSettings />);
    expect(await screen.findByText('Could not reach GitHub Releases. Check your internet connection.')).toBeTruthy();
  });

  test('never says "latest version" before a check has worked', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(statusFixture({ checkedAt: undefined }))));
    render(<UpdateSettings />);
    const line = await screen.findByTestId('up-to-date');
    expect(line.textContent).toBe('Not checked yet.');
    expect(line.textContent).not.toMatch(/latest version/);
    cleanup();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(statusFixture({ checkedAt: undefined, error: 'Soldeck could not check for updates: offline.' }))));
    render(<UpdateSettings />);
    expect((await screen.findByTestId('up-to-date')).textContent).toBe('Could not check for updates yet.');
  });

  test('says "checked a moment ago" when Check now is pressed again within the minute', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => (
      String(input) === '/api/update/check' && init?.method === 'POST'
        ? Response.json(statusFixture({ throttled: true }))
        : Response.json(statusFixture()))));
    render(<UpdateSettings />);
    await screen.findByTestId('installed-version');
    expect(screen.queryByTestId('check-throttled')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Check now' }));
    expect((await screen.findByTestId('check-throttled')).textContent).toMatch(/^Checked a moment ago/);
  });
});
