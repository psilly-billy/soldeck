// @vitest-environment jsdom
import type { ReactElement } from 'react';
import { act, cleanup, fireEvent, render as baseRender, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AppRouterContext, type AppRouterInstance,
} from '../apps/web/node_modules/next/dist/shared/lib/app-router-context.shared-runtime';
import type { InstallIdentitySummary } from '../packages/core/src';
import { AppShell, activeNavHref, navigation } from '../apps/web/src/components/app-shell';
import { InstallPrompt } from '../apps/web/src/components/install/install-prompt';
import {
  COPY_EXPLANATION, TAKE_OVER_NO, TAKE_OVER_QUESTION, TAKE_OVER_YES,
} from '../apps/web/src/components/install/install-take-over-choice';
import { DangerZone, FORGET_ENVIRONMENT_TITLE } from '../apps/web/src/components/workspace/danger-zone';
import { EXISTING_RESOURCES_NOTE, InstallPanel } from '../apps/web/src/components/workspace/install-panel';

const { pushMock, refreshMock, notifyMock } = vi.hoisted(() => ({ pushMock: vi.fn(), refreshMock: vi.fn(), notifyMock: vi.fn() }));

const router: AppRouterInstance = {
  push: pushMock, refresh: refreshMock, replace: vi.fn(), back: vi.fn(), forward: vi.fn(), prefetch: vi.fn(), bfcacheId: 'test',
};
const render = (ui: ReactElement) => baseRender(<AppRouterContext.Provider value={router}>{ui}</AppRouterContext.Provider>);

const conflict = {
  kind: 'copied_database' as const, otherInstallId: 'aaaaaaaa-1111-4111-8111-111111111111', otherInstallShortId: 'aaaaaaaa',
  reason: 'This environment was made by another Soldeck install (install aaaaaaaa): it came from a copy of its database or was rebuilt from its records.',
};

const mockWorkspace: Record<string, unknown> = {};
function resetWorkspace(overrides: Record<string, unknown> = {}) {
  for (const key of Object.keys(mockWorkspace)) delete mockWorkspace[key];
  Object.assign(mockWorkspace, {
    target: { id: 'target-1', projectId: 'example-project', displayName: 'Sandbox', defaultRegion: 'us-central1', status: 'healthy' },
    environment: { id: 'env-1', organizationId: 'org-1', applicationId: 'app-1', cloudTargetId: 'target-1', name: 'staging',
      protectionTier: 'standard', installConflict: conflict },
    environments: [],
    protectedEnvironment: false, notify: notifyMock, locked: false, lockReason: null,
    managed: [{ id: 'svc-1', name: 'web', resourceType: 'service' }], teardowns: [], requestTeardown: vi.fn(),
  }, overrides);
}
vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({ useWorkspace: () => mockWorkspace }));

const now = Date.now();
function summary(overrides: Partial<InstallIdentitySummary> = {}): InstallIdentitySummary {
  return {
    installId: 'cccccccc-3333-4333-8333-333333333333', shortId: 'cccccccc',
    createdAt: new Date(now - 3 * 3600_000).toISOString(), fingerprintKnown: true,
    history: [{ installId: 'bbbbbbbb-2222-4222-8222-222222222222', reason: 'database_copied', until: new Date(now - 3600_000).toISOString() }],
    conflicts: [],
    takeOverCandidates: [
      { installId: 'aaaaaaaa-1111-4111-8111-111111111111', shortId: 'aaaaaaaa', environmentCount: 2, environments: [
        { environmentId: 'e1', environmentName: 'production', cloudTargetId: 't1', projectId: 'acme-prod' },
        { environmentId: 'e2', environmentName: 'staging', cloudTargetId: 't1', projectId: 'acme-prod' },
      ] },
      { installId: 'bbbbbbbb-2222-4222-8222-222222222222', shortId: 'bbbbbbbb', environmentCount: 1, environments: [
        { environmentId: 'e3', environmentName: 'preview', cloudTargetId: 't2', projectId: 'acme-dev' },
      ] },
    ],
    liveInstall: null, copyAnswer: null, askTakeOver: true,
    ...overrides,
  };
}

type Call = { url: string; method: string; body: unknown };
function stubApi(initial: InstallIdentitySummary, after: Partial<InstallIdentitySummary> = {}, failWith?: { status: number; error: string }) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (url === '/api/auth/session') {
      return Response.json({ signedIn: true, account: 'ada@example.com', actor: 'ada@example.com', organizationId: 'org' });
    }
    if (method === 'POST' && failWith) return Response.json({ error: failWith.error }, { status: failWith.status });
    if (method === 'POST' && url.startsWith('/api/install/')) {
      return Response.json(summary({ ...initial, ...after }));
    }
    if (url === '/api/install') return Response.json(initial);
    if (url.endsWith('/forget')) return Response.json({ forgotten: true, projectConnected: true, remainingEnvironments: 0 });
    return Response.json({});
  }));
  return calls;
}

beforeEach(() => { resetWorkspace(); pushMock.mockClear(); refreshMock.mockClear(); notifyMock.mockClear(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('the take-over prompt at the top of every page', () => {
  it('asks once, lists every earlier install, and one click takes over all of them', async () => {
    const calls = stubApi(summary(), { askTakeOver: false, takeOverCandidates: [] });
    render(<InstallPrompt account="ada@example.com" pathname="/" />);
    const prompt = await screen.findByTestId('install-prompt');
    expect(within(prompt).getByRole('heading', { name: TAKE_OVER_QUESTION })).toBeTruthy();
    expect(prompt.textContent).toContain('3 environments were created by an earlier install and are marked as copied until you decide. Until then, every change to them asks you to confirm first.');
    const hiddenInstallIds = within(prompt).getAllByRole('button', { name: 'Hidden install ID. Press Enter to show.' });
    expect(hiddenInstallIds).toHaveLength(2);
    fireEvent.click(hiddenInstallIds[0]);
    fireEvent.click(hiddenInstallIds[1]);
    expect(within(prompt).getByText('aaaaaaaa')).toBeTruthy();
    expect(within(prompt).getByText('bbbbbbbb')).toBeTruthy();
    expect(prompt.textContent).toContain('production in acme-prod, staging in acme-prod');
    expect(prompt.textContent).toContain('preview in acme-dev');
    expect(prompt.textContent).toContain('This install will manage these 3 environments again. Only do this if the original install is no longer running');
    expect(within(prompt).queryByRole('textbox')).toBeNull();

    await act(async () => { fireEvent.click(within(prompt).getByRole('button', { name: TAKE_OVER_YES })); });
    expect(calls.find(call => call.method === 'POST')).toEqual({ url: '/api/install/take-over', method: 'POST', body: {
      all: true, expectedInstallIds: ['aaaaaaaa-1111-4111-8111-111111111111', 'bbbbbbbb-2222-4222-8222-222222222222'],
    } });
    expect(await screen.findByText('This install manages those 3 environments again. Recorded in Activity.')).toBeTruthy();
    expect(screen.queryByTestId('install-prompt')).toBeNull();
    expect(refreshMock).toHaveBeenCalled();
  });

  it('"No, this is a copy" keeps them marked as copied and stops asking', async () => {
    const calls = stubApi(summary(), { askTakeOver: false, copyAnswer: { actor: 'local operator', answeredAt: new Date().toISOString() } });
    render(<InstallPrompt account="ada@example.com" pathname="/" />);
    const prompt = await screen.findByTestId('install-prompt');
    expect(prompt.textContent).toContain(COPY_EXPLANATION);
    await act(async () => { fireEvent.click(within(prompt).getByRole('button', { name: TAKE_OVER_NO })); });
    expect(calls.find(call => call.method === 'POST')).toMatchObject({ url: '/api/install/copy-answer', body: { answer: 'copy' } });
    expect(await screen.findByText('Kept as copied: every change to them asks you to confirm first. You can still take them over in Soldeck settings, under Install.')).toBeTruthy();
    expect(screen.queryByTestId('install-prompt')).toBeNull();
  });

  it('asks for the typed id instead of one click when another install was seen recently', async () => {
    const live = summary({ liveInstall: { lastSeenAt: new Date(now - 2 * 3600_000).toISOString(), environmentCount: 1, windowHours: 24 } });
    const calls = stubApi(live, { askTakeOver: false });
    render(<InstallPrompt account="ada@example.com" pathname="/" />);
    const prompt = await screen.findByTestId('install-prompt');
    expect(within(prompt).queryByRole('button', { name: TAKE_OVER_YES })).toBeNull();
    expect(prompt.textContent).toContain('Another Soldeck install appears to be running');
    expect(prompt.textContent).toContain('It was seen running on one of these environments 2h ago (within the last 24 hours');
    const take = within(prompt).getByRole('button', { name: 'Take over' }) as HTMLButtonElement;
    expect(take.disabled).toBe(true);
    fireEvent.change(within(prompt).getByLabelText(/Type the previous install id/), { target: { value: 'aaaaaaaa' } });
    await act(async () => { fireEvent.click(take); });
    expect(calls.find(call => call.method === 'POST')).toMatchObject({ url: '/api/install/take-over', body: { previousInstallId: 'aaaaaaaa' } });
  });

  it('is not repeated on the Settings page, whose Install section asks the same question', async () => {
    const calls = stubApi(summary(), {});
    render(<InstallPrompt account="ada@example.com" pathname="/settings" />);
    await vi.waitFor(() => expect(calls.length).toBeGreaterThan(0));
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId('install-prompt')).toBeNull();
  });

  it('shows the server\'s refusal and changes nothing', async () => {
    stubApi(summary(), {}, { status: 409, error: 'Another Soldeck install was seen working on one of these environments in the last 24 hours.' });
    render(<InstallPrompt account="ada@example.com" pathname="/" />);
    const prompt = await screen.findByTestId('install-prompt');
    await act(async () => { fireEvent.click(within(prompt).getByRole('button', { name: TAKE_OVER_YES })); });
    expect(within(prompt).getByRole('alert').textContent).toContain('Another Soldeck install was seen working');
    expect(screen.getByTestId('install-prompt')).toBeTruthy();
  });

  it('is not shown once answered, or when there is nothing to decide', async () => {
    stubApi(summary({ askTakeOver: false, copyAnswer: { actor: 'a', answeredAt: new Date().toISOString() } }));
    const { container } = render(<InstallPrompt account="ada@example.com" pathname="/" />);
    await act(async () => {});
    expect(container.textContent).toBe('');
  });

  it('sits in the app shell above every page, for whoever is signed in', async () => {
    stubApi(summary());
    render(<AppShell><main>Page body</main></AppShell>);
    const prompt = await screen.findByTestId('install-prompt');
    expect(prompt.compareDocumentPosition(screen.getByText('Page body')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('is not asked for before the sign-in (it could only answer "sign in first")', async () => {
    const calls = stubApi(summary());
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: init?.method ?? 'GET', body: null });
      if (url === '/api/auth/session') {
        return Response.json({ signedIn: false, account: null, actor: null, gcloudAccount: 'ada@example.com' });
      }
      if (url === '/api/install') return Response.json({ error: 'Sign in first.', code: 'sign_in_required' }, { status: 401 });
      return Response.json({});
    }));
    render(<AppShell><main>Start page</main></AppShell>);
    await waitFor(() => expect(calls.some(call => call.url === '/api/auth/session')).toBe(true));
    await act(async () => {});
    expect(calls.map(call => call.url)).not.toContain('/api/install');
    expect(screen.queryByTestId('install-prompt')).toBeNull();
  });

  it('fits a 390px screen: full-width, 16px side gutter, long buttons wrap', async () => {
    stubApi(summary());
    render(<InstallPrompt account="ada@example.com" pathname="/" />);
    const prompt = await screen.findByTestId('install-prompt');
    expect(prompt.className).toContain('px-4');
    expect(prompt.className).not.toMatch(/\bw-\[|min-w-\[/);
    for (const name of [TAKE_OVER_YES, TAKE_OVER_NO]) {
      const button = within(prompt).getByRole('button', { name });
      expect(button.className).toContain('whitespace-normal');
      expect(button.className).toContain('max-w-full');
    }
  });
});

describe('Settings → Install', () => {
  it('lists every candidate with its environments, uses relative time and explains existing resources', async () => {
    stubApi(summary());
    render(<InstallPanel />);
    await screen.findByTestId('install-id');
    const list = screen.getByTestId('take-over-candidates');
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(list.textContent).toContain('preview in acme-dev');
    expect(document.body.textContent).toContain('Created 3h ago.');
    expect(document.body.textContent).toContain('this database was copied from it, 1h ago)');
    expect(document.body.textContent).toContain(EXISTING_RESOURCES_NOTE);
    expect(screen.getByRole('button', { name: TAKE_OVER_YES })).toBeTruthy();
  });

  it('after "this is a copy", still offers the take-over and lets an admin ask again', async () => {
    const calls = stubApi(summary({ askTakeOver: false, copyAnswer: { actor: 'alice', answeredAt: new Date(now - 86_400_000 * 3).toISOString() } }),
      { askTakeOver: true, copyAnswer: null });
    render(<InstallPanel />);
    await screen.findByTestId('install-id');
    expect(document.body.textContent).toContain('alice answered “No, this is a copy” (3d ago)');
    expect(screen.queryByRole('button', { name: TAKE_OVER_NO })).toBeNull();
    expect(screen.getByRole('button', { name: TAKE_OVER_YES })).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Ask again on every page' })); });
    expect(calls.find(call => call.method === 'POST')).toMatchObject({ url: '/api/install/copy-answer', body: { answer: 'ask_again' } });
    expect(await screen.findByRole('button', { name: TAKE_OVER_NO })).toBeTruthy();
  });

  it('offers the decision to anyone signed in and explains the locked environments as a caution', async () => {
    stubApi(summary());
    render(<InstallPanel />);
    await screen.findByTestId('install-id');
    expect(screen.queryByText(/Only an administrator/)).toBeNull();
    expect(document.body.textContent).toContain('Soldeck asks you to confirm every change to them');
    expect(screen.getByRole('button', { name: TAKE_OVER_YES })).toBeTruthy();
  });

  it('the shell links to Soldeck settings; "Workspace" is gone', async () => {
    stubApi(summary({ askTakeOver: false }));
    render(<AppShell><div>Body</div></AppShell>);
    const nav = await screen.findByRole('navigation', { name: 'Primary' });
    expect(within(nav).getByRole('link', { name: 'Soldeck settings' }).getAttribute('href')).toBe('/settings');
    expect(navigation.map(item => item.label)).toEqual(['Projects', 'Blueprints', 'All activity', 'Soldeck settings']);
    expect(activeNavHref('/settings')).toBe('/settings');
    expect(screen.queryByText('Workspace')).toBeNull();
    expect(screen.getByRole('complementary', { name: 'Main navigation' })).toBeTruthy();
    await act(async () => {});
  });
});

describe('Forget a copied environment (Settings → Danger zone)', () => {
  it('replaces Delete environment, states plainly that cloud resources are left as they are, and posts only the record', async () => {
    const calls = stubApi(summary());
    render(<DangerZone scope="environment" />);
    expect(screen.queryByRole('button', { name: 'Delete environment' })).toBeNull();
    // Teardown is no longer blocked: the copied-database refusal is a caution next to it and an
    // "Are you sure?" from the server.
    expect(screen.getByRole('button', { name: 'Tear down all resources' }).getAttribute('aria-disabled')).toBeNull();
    expect(screen.getByTestId('teardown-caution').textContent).toContain(conflict.reason);
    fireEvent.click(screen.getByRole('button', { name: FORGET_ENVIRONMENT_TITLE }));
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('Soldeck will simply forget this environment. Its cloud resources are left exactly as they are');
    const confirm = within(dialog).getByRole('button', { name: FORGET_ENVIRONMENT_TITLE }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'staging' } });
    await act(async () => { fireEvent.click(confirm); });
    expect(calls.filter(call => call.method !== 'GET')).toEqual([
      { url: '/api/environments/env-1/forget', method: 'POST', body: { confirmationText: 'staging' } },
    ]);
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/projects/target-1'));
    expect(notifyMock).toHaveBeenCalledWith(expect.objectContaining({ title: 'Environment forgotten' }));
  });

  it('goes home when a disconnected project has nothing left', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ forgotten: true, projectConnected: false, remainingEnvironments: 0 })));
    render(<DangerZone scope="environment" />);
    fireEvent.click(screen.getByRole('button', { name: FORGET_ENVIRONMENT_TITLE }));
    fireEvent.change(within(screen.getByRole('dialog')).getByRole('textbox'), { target: { value: 'staging' } });
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: FORGET_ENVIRONMENT_TITLE })); });
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/'));
  });

  it('is never gated on a role, and absent on a normal environment', () => {
    stubApi(summary());
    const { unmount } = render(<DangerZone scope="environment" />);
    const button = screen.getByRole('button', { name: FORGET_ENVIRONMENT_TITLE });
    expect(button.getAttribute('aria-disabled')).toBeNull();
    expect(screen.queryByText(/Only an administrator/)).toBeNull();
    unmount();

    resetWorkspace({ environment: { ...(mockWorkspace.environment as object), installConflict: null }, managed: [] });
    render(<DangerZone scope="environment" />);
    expect(screen.queryByRole('button', { name: FORGET_ENVIRONMENT_TITLE })).toBeNull();
    expect(screen.getByRole('button', { name: 'Delete environment' })).toBeTruthy();
  });
});
