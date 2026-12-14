// @vitest-environment jsdom
// @vitest-environment-options {"url":"http://127.0.0.1:3000"}

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { InstallPrompt } from '../apps/web/src/components/install/install-prompt';

vi.mock('next/navigation', () => ({
  usePathname: () => '/',
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}));

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

const notice = {
  event: 'bbbbbbbb-2222-4222-8222-222222222222',
  actor: 'alice@example.com',
  occurredAt: '2026-12-08T18:00:00.000Z',
  installId: 'aaaaaaaa-1111-4111-8111-111111111111',
  shortId: 'aaaaaaaa',
  overrodeCopyAnswer: true,
};

/** A server that holds the notice for the account until it is told to close it (`accepts`). */
function server(accepts: boolean) {
  const state = { closed: false, posts: [] as Array<{ url: string; body: unknown }> };
  const summary = () => ({
    installId: notice.installId, shortId: notice.shortId, createdAt: '2026-12-01T00:00:00.000Z', fingerprintKnown: true,
    history: [], conflicts: [], takeOverCandidates: [], liveInstall: null, copyAnswer: null, askTakeOver: false,
    ...(state.closed ? {} : { recentTakeOver: notice }),
  });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if ((init?.method ?? 'GET') === 'POST') {
      state.posts.push({ url, body: JSON.parse(String(init?.body)) });
      if (!accepts) return Response.json({ error: 'Not now.' }, { status: 503 });
      state.closed = true;
    }
    return Response.json(summary());
  }));
  return state;
}

describe('the take-over notice at the top of every page', () => {
  test('is closed on the server for the account, so it stays closed in a browser that never saw it', async () => {
    const state = server(true);
    const { unmount } = render(<InstallPrompt account="ada@example.com" pathname="/" />);
    const banner = await screen.findByTestId('install-take-over-notice');
    expect(banner.textContent).toContain('ended the earlier "No, this is a copy" answer');
    expect(banner.textContent).toContain('Recorded in Activity.');

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByTestId('install-take-over-notice')).toBeNull());
    await waitFor(() => expect(state.posts).toEqual([{ url: '/api/install/take-over-notice', body: { event: notice.event } }]));
    // Nothing is remembered in the browser: what the server says is what is shown.
    expect(window.localStorage.length).toBe(0);

    unmount();
    render(<InstallPrompt account="ada@example.com" pathname="/projects" />);
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(3));
    expect(screen.queryByTestId('install-take-over-notice')).toBeNull();
  });

  test('is shown whatever the browser remembers, as long as the server still holds it', async () => {
    server(true);
    // What an earlier version left in this browser after closing another notice, or this one.
    for (const key of ['soldeck.install.takeOverNotice', 'soldeck:install-take-over-notice', `soldeck.install.takeOverNotice.${notice.installId}`]) {
      window.localStorage.setItem(key, `${notice.installId}:${notice.occurredAt}`);
    }
    render(<InstallPrompt account="ada@example.com" pathname="/" />);
    expect(await screen.findByTestId('install-take-over-notice')).toBeTruthy();
  });

  test('comes back when the server could not record that it was closed', async () => {
    const state = server(false);
    render(<InstallPrompt account="ada@example.com" pathname="/" />);
    await screen.findByTestId('install-take-over-notice');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(state.posts).toHaveLength(1));
    expect(await screen.findByTestId('install-take-over-notice')).toBeTruthy();
  });
});
