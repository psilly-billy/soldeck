// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://soldeck.example"}

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthGate } from '../apps/web/src/components/auth-gate';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('AuthGate', () => {
  it('shows why Soldeck cannot run, with no sign-in controls, when it is set up to reach beyond this computer', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    render(<AuthGate status="misconfigured" message="Soldeck runs on your own computer only. Start it with pnpm start." />);
    expect(screen.getByRole('heading', { name: 'Soldeck cannot run this way' })).toBeTruthy();
    expect(screen.getByText('Soldeck runs on your own computer only. Start it with pnpm start.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Google|Continue/i })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('asks to sign in with Google and offers "Continue as" the gcloud account', async () => {
    const posts: unknown[] = [];
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        posts.push(JSON.parse(String(init.body)));
        return Response.json({ signedIn: true });
      }
      return Response.json({ authenticated: true, signedIn: false, account: null, gcloudAccount: 'you@example.com', sessionAccount: null });
    }));

    render(<AuthGate status="unauthenticated" message="Confirm the Google account you@example.com to use Soldeck." />);
    expect(await screen.findByRole('heading', { name: 'Sign in with Google' })).toBeTruthy();
    expect(screen.getByText(/uses your own Google login and nothing more/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Continue with your Google account' }));
    await vi.waitFor(() => expect(reload).toHaveBeenCalled());
    expect(posts).toEqual([{ action: 'continue', account: 'you@example.com' }]);
    expect(screen.queryByPlaceholderText(/token/i)).toBeNull();
  });

  it('says how to sign in when gcloud has no account, and names an account switch', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ authenticated: true, signedIn: false, account: null, gcloudAccount: null, sessionAccount: null })));
    const { unmount } = render(<AuthGate status="unauthenticated" message="Sign in with your Google account to use Soldeck." />);
    expect(await screen.findByText('gcloud auth application-default login')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Continue as/ })).toBeNull();
    unmount();

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ authenticated: true, signedIn: false, account: null, gcloudAccount: 'new@example.com', sessionAccount: 'old@example.com' })));
    render(<AuthGate status="unauthenticated" message="Google switched." />);
    expect(await screen.findByText(/Google is now signed in as/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Continue with your Google account' })).toBeTruthy();
  });

  it('shows an accessible error when the sign-in check fails or is refused', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Open Soldeck at http://127.0.0.1 or http://localhost on this computer.' }, { status: 403 })));
    const { unmount } = render(<AuthGate status="unauthenticated" message="Sign in to continue." />);
    expect((await screen.findByRole('alert')).textContent).toContain('Open Soldeck at http://127.0.0.1 or http://localhost on this computer.');
    expect(screen.queryByRole('button', { name: /Google|Continue/i })).toBeNull();
    unmount();

    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network'); }));
    render(<AuthGate status="unauthenticated" message="Sign in to continue." />);
    expect((await screen.findByRole('alert')).textContent).toContain('Could not check your sign-in. Try reloading the page.');
  });
});

function flow(state: string, extra: Record<string, unknown> = {}) {
  return {
    state, kind: 'application_default', url: null, account: null, gcloudMissing: false,
    fallbackCommand: 'gcloud auth application-default login', installUrl: 'https://cloud.google.com/sdk/docs/install',
    offerCliLogin: false, startedAt: '2026-12-06T10:00:00Z', finishedAt: null,
    message: {
      starting: 'Starting Google sign-in…',
      waiting_for_browser: 'Waiting for you to finish signing in in your browser…',
      done: 'Signed in as ada@example.com.',
      cancelled: 'Sign-in cancelled.',
      failed: 'Google sign-in did not finish.',
    }[state] ?? state,
    ...extra,
  };
}

/** A local Soldeck with gcloud in the given state, and a scripted sign-in flow. */
function stubLocal(options: { gcloudAccount: string | null; start?: () => unknown; statuses?: unknown[]; cancel?: () => unknown }) {
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  const statuses = [...(options.statuses ?? [])];
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method, ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) } : {}) });
    if (url === '/api/auth/session') {
      return Response.json({ authenticated: true, signedIn: false, account: null, gcloudAccount: options.gcloudAccount, sessionAccount: null });
    }
    if (url === '/api/auth/google/start') return Response.json({ flow: options.start?.() ?? flow('waiting_for_browser') }, { status: 202 });
    if (url === '/api/auth/google/cancel') return Response.json({ flow: options.cancel?.() ?? flow('cancelled') });
    if (url === '/api/auth/google/status') return Response.json({ flow: statuses.length > 1 ? statuses.shift() : statuses[0] ?? flow('idle') });
    return Response.json({});
  }));
  return calls;
}

describe('AuthGate: Sign in with Google from the page', () => {
  it('signs in through the browser: progress, the link, then done', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    const link = 'https://accounts.google.com/o/oauth2/auth?client_id=x';
    const calls = stubLocal({
      gcloudAccount: null,
      start: () => flow('starting'),
      // On mount nothing is running; then the browser step, then done.
      statuses: [flow('idle'), flow('waiting_for_browser', { url: link }), flow('done', { account: 'ada@example.com' })],
    });
    render(<AuthGate status="unauthenticated" message="Sign in." />);
    const button = await screen.findByRole('button', { name: 'Sign in with Google' });
    expect(screen.getByText('Soldeck uses your own Google login and nothing more. It can do exactly what your account can do in Google Cloud.')).toBeTruthy();
    await act(async () => { fireEvent.click(button); });
    expect(await screen.findByText('Starting Google sign-in…')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
    expect(await screen.findByText('Waiting for you to finish signing in in your browser…')).toBeTruthy();
    expect(screen.getByRole('link', { name: /open Google's sign-in page/ }).getAttribute('href')).toBe(link);
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
    await waitFor(() => expect(reload).toHaveBeenCalled());
    expect(calls.find(call => call.url === '/api/auth/google/start')).toMatchObject({ method: 'POST', body: {} });
  });

  it('after signing in, offers the gcloud command sign-in without forcing it', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    let starts = 0;
    const calls = stubLocal({
      gcloudAccount: null,
      start: () => (++starts === 1 ? flow('finishing') : flow('waiting_for_browser', { kind: 'cli' })),
      statuses: [flow('idle'), flow('done', { account: 'ada@example.com', offerCliLogin: true })],
    });
    render(<AuthGate status="unauthenticated" message="Sign in." />);
    const target1 = await screen.findByRole('button', { name: 'Sign in with Google' });
    await act(async () => { fireEvent.click(target1); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
    const done = await screen.findByTestId('sign-in-done');
    fireEvent.click(within(done).getByRole('button', { name: 'Hidden email address. Press Enter to show.' }));
    expect(done.textContent).toContain('Signed in as ada@example.com');
    expect(done.textContent).toContain('Only needed if you also use the gcloud command yourself.');
    expect(reload).not.toHaveBeenCalled();

    await act(async () => { fireEvent.click(within(done).getByRole('button', { name: 'Sign in the gcloud command too' })); });
    expect(calls.filter(call => call.url === '/api/auth/google/start').map(call => call.body)).toEqual([{}, { kind: 'cli' }]);

    fireEvent.click(within(done).getByRole('button', { name: 'Continue to Soldeck' }));
    expect(reload).toHaveBeenCalled();
  });

  it('can be cancelled', async () => {
    const calls = stubLocal({ gcloudAccount: null, statuses: [flow('idle'), flow('waiting_for_browser')] });
    render(<AuthGate status="unauthenticated" message="Sign in." />);
    const target2 = await screen.findByRole('button', { name: 'Sign in with Google' });
    await act(async () => { fireEvent.click(target2); });
    const target3 = await screen.findByRole('button', { name: 'Cancel' });
    await act(async () => { fireEvent.click(target3); });
    expect((await screen.findByRole('alert')).textContent).toBe('Sign-in cancelled.');
    expect(screen.getByRole('button', { name: 'Sign in with Google' })).toBeTruthy();
    expect(calls.filter(call => call.method === 'POST').map(call => call.url)).toEqual(['/api/auth/google/start', '/api/auth/google/cancel']);
  });

  it('when gcloud is missing, links to the install page and opens the copy-paste way', async () => {
    stubLocal({
      gcloudAccount: null,
      start: () => flow('failed', {
        gcloudMissing: true,
        message: 'The gcloud command is not installed on this computer, or it is not on the PATH. Install the Google Cloud CLI, then try again.',
      }),
    });
    render(<AuthGate status="unauthenticated" message="Sign in." />);
    const target4 = await screen.findByRole('button', { name: 'Sign in with Google' });
    await act(async () => { fireEvent.click(target4); });
    expect((await screen.findByRole('link', { name: 'cloud.google.com/sdk/docs/install' })).getAttribute('href'))
      .toBe('https://cloud.google.com/sdk/docs/install');
    expect(screen.getByRole('alert').textContent).toContain('not installed');
    expect((screen.getByTestId('sign-in-fallback') as HTMLDetailsElement).open).toBe(true);
  });

  it('"Use a different account" starts the browser sign-in next to "Continue as"', async () => {
    const calls = stubLocal({ gcloudAccount: 'you@example.com', statuses: [flow('idle'), flow('waiting_for_browser')] });
    render(<AuthGate status="unauthenticated" message="Sign in." />);
    expect(await screen.findByRole('button', { name: 'Continue with your Google account' })).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Use a different account' })); });
    expect(await screen.findByText('Waiting for you to finish signing in in your browser…')).toBeTruthy();
    expect(calls.some(call => call.url === '/api/auth/google/start')).toBe(true);
  });

  it('picks up a sign-in that is still running after a reload', async () => {
    stubLocal({ gcloudAccount: null, statuses: [flow('waiting_for_browser')] });
    render(<AuthGate status="unauthenticated" message="Sign in." />);
    expect(await screen.findByText('Waiting for you to finish signing in in your browser…')).toBeTruthy();
  });

  it('the copy-paste way is always there, closed by default', async () => {
    stubLocal({ gcloudAccount: null });
    render(<AuthGate status="unauthenticated" message="Sign in." />);
    const fallback = await screen.findByTestId('sign-in-fallback');
    expect((fallback as HTMLDetailsElement).open).toBe(false);
    expect(within(fallback).getByText('Sign in from a terminal instead')).toBeTruthy();
    expect(within(fallback).getByText('gcloud auth application-default login')).toBeTruthy();
  });
});

