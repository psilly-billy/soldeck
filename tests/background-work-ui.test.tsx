// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://soldeck.example"}

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthGate, BackgroundWorkPausedBanner, type GoogleSessionSummary } from '../apps/web/src/components/auth-gate';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stubSession(session: Record<string, unknown>) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url === '/api/auth/options'
    ? Response.json({ mode: 'local', providers: [] })
    : Response.json({ authenticated: true, signedIn: false, account: null, ...session })));
}

describe('the paused banner on the sign-in screen', () => {
  it('says background work is paused until you sign in', async () => {
    stubSession({ gcloudAccount: null, sessionAccount: null, backgroundWork: { paused: true, reason: 'signed_out', waiting: 0 } });
    render(<AuthGate status="unauthenticated" message="Sign in." />);
    const banner = await screen.findByTestId('background-work-paused');
    expect(banner.textContent).toBe('Background work is paused until you sign in.');
    expect(banner.getAttribute('role')).toBe('status');
    expect(screen.getByRole('button', { name: 'Sign in with Google' })).toBeTruthy();
  });

  it('says how many queued items wait for the sign-in', async () => {
    stubSession({ gcloudAccount: 'you@example.com', sessionAccount: null, backgroundWork: { paused: true, reason: 'signed_out', waiting: 2 } });
    render(<AuthGate status="unauthenticated" message="Sign in." />);
    expect((await screen.findByTestId('background-work-paused')).textContent)
      .toBe('Background work is paused until you sign in. 2 queued items will then run as the account you sign in with. Work for projects that account cannot reach keeps waiting.');
    expect(screen.getByRole('button', { name: 'Continue with your Google account' })).toBeTruthy();
  });

  it('on the account-confirm screen names the account the queued items will run as', async () => {
    stubSession({
      gcloudAccount: 'new@example.com', sessionAccount: 'old@example.com',
      backgroundWork: { paused: true, reason: 'account_changed', waiting: 3 },
    });
    render(<AuthGate status="unauthenticated" message="Confirm the account." />);
    const banner = await screen.findByTestId('background-work-paused');
    expect(banner.textContent).toContain('Background work is paused until you confirm this account. 3 queued items will then run as ');
    fireEvent.click(within(banner).getByRole('button', { name: 'Hidden email address. Press Enter to show.' }));
    expect(within(banner).getByText('new@example.com')).toBeTruthy();
    expect(screen.getByText(/Google is now signed in as/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Continue with your Google account' })).toBeTruthy();
  });

  it('uses the singular for one item and leaves the count out when nothing is queued', () => {
    const google: GoogleSessionSummary = {
      signedIn: false, account: null, gcloudAccount: 'new@example.com', sessionAccount: 'old@example.com',
      backgroundWork: { paused: true, reason: 'account_changed', waiting: 1 },
    };
    const { rerender } = render(<BackgroundWorkPausedBanner google={google} />);
    const banner = screen.getByTestId('background-work-paused');
    expect(banner.textContent).toContain('Background work is paused until you confirm this account. 1 queued item will then run as ');
    fireEvent.click(within(banner).getByRole('button', { name: 'Hidden email address. Press Enter to show.' }));
    expect(within(banner).getByText('new@example.com')).toBeTruthy();
    rerender(<BackgroundWorkPausedBanner google={{ ...google, backgroundWork: { paused: true, reason: 'account_changed', waiting: 0 } }} />);
    expect(screen.getByTestId('background-work-paused').textContent).toBe('Background work is paused until you confirm this account.');
  });

  it('says how long GitHub pushes wait when this install uses a webhook queue', () => {
    const google: GoogleSessionSummary = {
      signedIn: false, account: null, gcloudAccount: 'you@example.com', sessionAccount: null,
      backgroundWork: { paused: true, reason: 'signed_out', waiting: 0, githubWebhookQueue: true },
    };
    const { rerender } = render(<BackgroundWorkPausedBanner google={google} />);
    expect(screen.getByTestId('background-work-paused').textContent).toBe(
      'Background work is paused until you sign in. GitHub pushes wait in Google Cloud meanwhile, for 7 days unless you set the queue up differently. After that they are lost.');
    rerender(<BackgroundWorkPausedBanner google={{ ...google, backgroundWork: { paused: true, reason: 'signed_out', waiting: 2, githubWebhookQueue: true } }} />);
    expect(screen.getByTestId('background-work-paused').textContent).toBe(
      'Background work is paused until you sign in. 2 queued items will then run as the account you sign in with. Work for projects that account cannot reach keeps waiting. GitHub pushes wait in Google Cloud meanwhile, for 7 days unless you set the queue up differently. After that they are lost.');
  });

  it('shows nothing when work is not paused or the answer has no backgroundWork', async () => {
    const google: GoogleSessionSummary = { signedIn: true, account: 'you@example.com', gcloudAccount: 'you@example.com', sessionAccount: 'you@example.com' };
    const { container, rerender } = render(<BackgroundWorkPausedBanner google={google} />);
    expect(container.innerHTML).toBe('');
    rerender(<BackgroundWorkPausedBanner google={{ ...google, backgroundWork: { paused: false, reason: null, waiting: 5 } }} />);
    expect(container.innerHTML).toBe('');

    stubSession({ gcloudAccount: 'you@example.com', sessionAccount: null });
    render(<AuthGate status="unauthenticated" message="Sign in." />);
    await screen.findByRole('button', { name: 'Continue with your Google account' });
    expect(screen.queryByTestId('background-work-paused')).toBeNull();
  });
});
