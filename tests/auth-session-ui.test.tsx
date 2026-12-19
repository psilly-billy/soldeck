// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://soldeck.example"}

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountMenu, AppShell, activeNavHref } from '../apps/web/src/components/app-shell';
import { AccountSettings } from '../apps/web/src/app/settings/account-settings';

vi.mock('next/navigation', () => ({
  usePathname: () => '/',
}));

const reload = vi.fn();

beforeEach(() => {
  reload.mockReset();
  Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, reload } });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const SESSION = {
  actor: 'ada@example.com',
  signedIn: true,
};

type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>;
function stubFetch(handler: Handler) {
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
    return handler(url, init);
  }));
  return calls;
}

describe('AppShell: the signed-in Google account', () => {
  it('shows the account (no role), the unified Activity nav, and System health in the footer', async () => {
    stubFetch(url => (url === '/api/auth/session' ? Response.json({ ...SESSION, role: 'admin' }) : Response.json({})));
    render(<AppShell><div>Body</div></AppShell>);
    const trigger = await screen.findByRole('button', { name: 'Account menu' });
    expect(trigger.querySelector('[data-sensitive-state="hidden"]')).toBeTruthy();
    expect(screen.queryByText(/^admin$|administrator|operator|viewer/i)).toBeNull();

    const primaryNav = screen.getByRole('navigation', { name: 'Primary' });
    // Named apart from a project's or environment's own Activity and Settings.
    expect(within(primaryNav).getByRole('link', { name: 'All activity' }).getAttribute('href')).toBe('/activity');
    expect(within(primaryNav).getByRole('link', { name: 'Soldeck settings' }).getAttribute('href')).toBe('/settings');
    expect(within(primaryNav).queryByRole('link', { name: /Operations|Audit Log/i })).toBeNull();
    expect(screen.getByRole('link', { name: 'System health' }).getAttribute('href')).toBe('/status');
    expect(within(primaryNav).queryByRole('link', { name: /health|status/i })).toBeNull();
    expect(screen.queryByText(/Your cloud\. Your control\./i)).toBeNull();
    expect(screen.queryByText('SOLDECK / GOOGLE CLOUD')).toBeNull();
  });

  it('hides sign-in-gated navigation links and the account menu while signed out', async () => {
    const calls = stubFetch(() => Response.json({ ...SESSION, signedIn: false }));
    render(<AppShell><div>Body</div></AppShell>);
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));
    await act(async () => {});
    expect(screen.queryByRole('button', { name: /Account menu/ })).toBeNull();
    expect(screen.queryByRole('navigation', { name: 'Primary' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Projects' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Blueprints' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'All activity' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Soldeck settings' })).toBeNull();
    expect(screen.getByRole('link', { name: 'System health' }).getAttribute('href')).toBe('/status');
    expect(screen.queryByText(/Organization/i)).toBeNull();
  });

  it('the menu offers Sign out, Switch account and Revoke', async () => {
    stubFetch(() => Response.json({}));
    render(<AccountMenu session={{ actor: 'ada@example.com' }} />);
    fireEvent.click(screen.getByRole('button', { name: /Account menu/ }));
    expect(await screen.findByRole('menuitem', { name: /Sign out\b/ })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Switch account' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Sign out and revoke Google access on this computer…' })).toBeTruthy();
  });

});

describe('AccountMenu actions', () => {
  it('Sign out forgets the session and reloads; a failure is shown', async () => {
    let fail = true;
    const calls = stubFetch((_url, init) => {
      if (init?.method === 'DELETE') {
        return fail ? Response.json({ error: 'Cross-origin logout rejected.' }, { status: 403 }) : new Response(null, { status: 204 });
      }
      return Response.json({});
    });
    render(<AccountMenu session={{ actor: 'ada@example.com' }} variant="buttons" />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Sign out' })); });
    expect((await screen.findByRole('alert')).textContent).toContain('Cross-origin logout rejected.');
    expect(reload).not.toHaveBeenCalled();

    fail = false;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Sign out' })); });
    await waitFor(() => expect(reload).toHaveBeenCalled());
    expect(calls.filter(call => call.method === 'DELETE').map(call => call.url)).toEqual(['/api/auth/session', '/api/auth/session']);
  });

  it('Revoke asks first, then sends {"confirm": true}', async () => {
    const calls = stubFetch(url => (url === '/api/auth/google/revoke'
      ? Response.json({ revoked: true, message: 'Google access on this computer was revoked.', signedIn: false })
      : Response.json({})));
    render(<AccountMenu session={{ actor: 'ada@example.com' }} variant="buttons" />);
    fireEvent.click(screen.getByRole('button', { name: 'Sign out and revoke Google access on this computer…' }));
    const dialog = await screen.findByRole('alertdialog').catch(() => screen.findByRole('dialog'));
    expect(dialog.textContent).toContain('other tools and scripts that use it are signed out too');
    expect(calls.filter(call => call.method === 'POST')).toEqual([]);

    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Sign out and revoke' })); });
    await waitFor(() => expect(reload).toHaveBeenCalled());
    expect(calls.filter(call => call.method === 'POST')).toEqual([{ url: '/api/auth/google/revoke', method: 'POST', body: { confirm: true } }]);
  });

  it('Switch account starts the browser sign-in, shows progress and can cancel it', async () => {
    const flow = (state: string, extra: Record<string, unknown> = {}) => ({
      state, kind: 'application_default', message: state === 'cancelled' ? 'Sign-in cancelled.' : 'Waiting for you to finish signing in in your browser…',
      url: 'https://accounts.google.com/o/oauth2/auth?x=1', account: null, gcloudMissing: false,
      fallbackCommand: 'gcloud auth application-default login', installUrl: 'https://cloud.google.com/sdk/docs/install',
      offerCliLogin: false, startedAt: '2026-12-06T10:00:00Z', finishedAt: null, ...extra,
    });
    const calls = stubFetch(url => {
      if (url === '/api/auth/google/start') return Response.json({ flow: flow('waiting_for_browser') }, { status: 202 });
      if (url === '/api/auth/google/cancel') return Response.json({ flow: flow('cancelled') });
      return Response.json({ flow: flow('waiting_for_browser') });
    });
    render(<AccountMenu session={{ actor: 'ada@example.com' }} variant="buttons" />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Switch account' })); });
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Waiting for you to finish signing in in your browser…');
    expect(within(dialog).getByRole('link', { name: /open Google's sign-in page/ }).getAttribute('href'))
      .toBe('https://accounts.google.com/o/oauth2/auth?x=1');

    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' })); });
    expect(await within(dialog).findByText('Sign-in cancelled.')).toBeTruthy();
    expect(calls.filter(call => call.method === 'POST').map(call => call.url)).toEqual(['/api/auth/google/start', '/api/auth/google/cancel']);
    expect(reload).not.toHaveBeenCalled();
  });
});

describe('activeNavHref', () => {
  it('marks /activity as the active navigation target for Activity routes and / for all resource detail routes', () => {
    expect(activeNavHref('/activity')).toBe('/activity');
    expect(activeNavHref('/activity/123')).toBe('/activity');
    expect(activeNavHref('/projects/proj-1')).toBe('/');
    expect(activeNavHref('/services/managed/1')).toBe('/');
    expect(activeNavHref('/jobs/external/2')).toBe('/');
    expect(activeNavHref('/buckets/managed/3')).toBe('/');
    expect(activeNavHref('/databases/managed/4')).toBe('/');
    expect(activeNavHref('/secrets/external/5')).toBe('/');
    expect(activeNavHref('/blueprints')).toBe('/blueprints');
    expect(activeNavHref('/external-resources')).toBe('/external-resources');
    expect(activeNavHref('/settings/x')).toBe('/settings');
    expect(activeNavHref('/')).toBe('/');
  });
});

describe('Settings: Google account', () => {
  it('shows the account, where the sign-in is kept, and the account actions; no roles', () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
    render(
      <AccountSettings
        account="ada@example.com"
        signedInAt={new Date(Date.now() - 60_000).toISOString()}
        credentialsPath="C:\\Users\\ada\\AppData\\Roaming\\gcloud\\application_default_credentials.json"
        credentialsSource="gcloud_file"
      />,
    );
    expect(screen.getByText('ada@example.com')).toBeTruthy();
    expect(screen.getByText(/Soldeck stores no passwords or tokens\. It uses the Google sign-in kept by gcloud on this computer/)).toBeTruthy();
    expect(screen.getByText(/application_default_credentials\.json/)).toBeTruthy();
    const actions = screen.getByTestId('account-actions');
    expect(within(actions).getByRole('button', { name: 'Sign out' })).toBeTruthy();
    expect(within(actions).getByText(/Background work pauses until you sign in\s+again\. Jobs that are already running finish\./)).toBeTruthy();
    expect(within(actions).getByRole('button', { name: 'Switch account' })).toBeTruthy();
    expect(within(actions).getByRole('button', { name: 'Sign out and revoke Google access on this computer…' })).toBeTruthy();
    expect(screen.queryByText(/admin|operator|viewer|role/i)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});
