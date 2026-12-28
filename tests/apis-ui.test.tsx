// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApisTab } from '../apps/web/src/components/workspace/apis-tab';
import { OverrideDialogHost } from '../apps/web/src/components/override-dialog';
import { ProjectAccessProvider, resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { ViewerContext } from '../apps/web/src/components/started-by';
import { accessAnswer, allBut, deniedReason, gatedReason, isBlocked } from './project-access-fixtures';

afterEach(() => {
  cleanup();
  resetProjectAccessCache();
  vi.unstubAllGlobals();
});

function apisList(overrides: Record<string, unknown> = {}) {
  return {
    cloudTargetId: 'target-1',
    projectId: 'demo-proj',
    services: [
      { serviceName: 'translate.googleapis.com', title: 'Cloud Translation API', state: 'ENABLED' },
      { serviceName: 'serviceusage.googleapis.com', title: 'Service Usage API', state: 'ENABLED' },
    ],
    complete: true,
    protectedEnvironments: [{ id: '11111111-1111-4111-8111-111111111111', name: 'prod' }],
    ...overrides,
  };
}

/**
 * Stubs the APIs list, the account's access, and the disable call. `onDisable` answers each
 * disable POST (default: succeeded).
 */
function stubFetch({ list = apisList(), granted, onDisable }: {
  list?: unknown;
  granted?: string[];
  onDisable?: (body: Record<string, unknown>) => Response;
} = {}) {
  const disableBodies: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/access')) return Response.json(accessAnswer({ granted }));
    if (url.endsWith('/apis/disable') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      disableBodies.push(body);
      return onDisable?.(body) ?? Response.json({ status: 'succeeded', serviceName: body.serviceName, correlationId: 'corr-1' });
    }
    if (url.endsWith('/apis')) return Response.json(list);
    return Response.json({});
  }));
  return disableBodies;
}

function renderTab(viewer: string | null = null) {
  return render(
    <ViewerContext.Provider value={viewer}>
      <ProjectAccessProvider cloudTargetId="target-1" project="Project">
        <OverrideDialogHost />
        <ApisTab targetId="target-1" projectId="demo-proj" />
      </ProjectAccessProvider>
    </ViewerContext.Provider>,
  );
}

async function openDisable(serviceName: string) {
  const button = await screen.findByRole('button', { name: `Disable ${serviceName}` });
  await waitFor(() => expect(isBlocked(button)).toBe(false));
  fireEvent.click(button);
  const dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText('Confirm service name'), { target: { value: serviceName } });
  return dialog;
}

describe('ApisTab & ApiMutationDialog', () => {
  it('disables an API after the typed name only: no Protected Environment names, no Soldeck role', async () => {
    const bodies = stubFetch();
    renderTab();
    expect(await screen.findByText('Cloud Translation API')).toBeTruthy();
    // Soldeck's own APIs can be disabled too: the server asks "Are you sure?" where it matters.
    expect(isBlocked(screen.getByRole('button', { name: 'Disable serviceusage.googleapis.com' }))).toBe(false);

    const dialog = await openDisable('translate.googleapis.com');
    expect(within(dialog).queryByLabelText(/Confirm Protected Environment/)).toBeNull();
    const submit = within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Disable API' });
    expect(submit.disabled).toBe(false);
    await act(async () => { fireEvent.click(submit); });
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toEqual({ serviceName: 'translate.googleapis.com', serviceNameConfirmation: 'translate.googleapis.com' });
  });

  it('disables Enable and Disable with the exact permission sentence when the Google account lacks it', async () => {
    stubFetch({ granted: allBut('serviceusage.services.enable', 'serviceusage.services.disable') });
    renderTab();
    expect(await screen.findByText('Cloud Translation API')).toBeTruthy();
    const disable = screen.getByRole('button', { name: 'Disable translate.googleapis.com' });
    await waitFor(() => expect(gatedReason(disable)).toBe(deniedReason('serviceusage.services.disable')));
    expect(isBlocked(disable)).toBe(true);
    const enable = screen.getByRole('button', { name: 'Enable API' });
    expect(gatedReason(enable)).toBe(deniedReason('serviceusage.services.enable'));
    expect(screen.queryByText('Common APIs not yet active:')).toBeNull();
  });

  it('keeps everything enabled when Google could not be asked what the account can do', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/access')) return Response.json(accessAnswer({ granted: [], error: 'Google did not answer.' }));
      return Response.json(apisList());
    }));
    renderTab();
    expect(await screen.findByText('Cloud Translation API')).toBeTruthy();
    await waitFor(() => expect(isBlocked(screen.getByRole('button', { name: 'Disable translate.googleapis.com' }))).toBe(false));
    expect(gatedReason(screen.getByRole('button', { name: 'Enable API' }))).toBeNull();
  });

  it('offers no "not yet active" suggestions until the list has loaded', async () => {
    let resolve: (value: Response) => void = () => {};
    vi.stubGlobal('fetch', vi.fn((input: string | URL) => (String(input).includes('/access')
      ? Promise.resolve(Response.json(accessAnswer()))
      : new Promise<Response>(done => { resolve = done; }))));
    renderTab();
    expect(screen.getByText('Loading enabled APIs…')).toBeTruthy();
    expect(screen.queryByText('Common APIs not yet active:')).toBeNull();
    expect(screen.queryByRole('button', { name: '+ Cloud Run' })).toBeNull();
    await act(async () => resolve(Response.json(apisList({
      services: [{ serviceName: 'run.googleapis.com', title: 'Cloud Run Admin API', state: 'ENABLED' }],
      protectedEnvironments: [],
    }))));
    expect(await screen.findByText('Common APIs not yet active:')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '+ Cloud Run' })).toBeNull();
    expect(screen.getByRole('button', { name: '+ Secret Manager' })).toBeTruthy();
  });

  it('shows an API in use as information, and Disable stays available with the caution in the dialog', async () => {
    stubFetch({
      list: apisList({
        services: [
          { serviceName: 'cloudscheduler.googleapis.com', title: 'Cloud Scheduler API', state: 'ENABLED' },
          { serviceName: 'run.googleapis.com', title: 'Cloud Run Admin API', state: 'ENABLED' },
        ],
        locks: {
          'cloudscheduler.googleapis.com': 'Runs the schedule of 1 job in this project.',
          'run.googleapis.com': 'Used by 2 services and 1 job in this project.',
        },
      }),
    });
    renderTab();
    expect(await screen.findByText('Cloud Scheduler API')).toBeTruthy();
    expect(screen.getAllByTestId('api-in-use').map(node => node.textContent)).toEqual([
      'Runs the schedule of 1 job in this project.', 'Used by 2 services and 1 job in this project.',
    ]);
    expect(screen.getAllByText('In use')).toHaveLength(2);
    const dialog = await openDisable('cloudscheduler.googleapis.com');
    expect(within(dialog).getByText('Runs the schedule of 1 job in this project.')).toBeTruthy();
  });

  it('asks "Are you sure?" on a 409 and sends the request again with the accepted warning', async () => {
    const warning = { code: 'api_in_use', message: 'Cloud Run Admin API is used by 2 services in this project.' };
    const bodies = stubFetch({
      onDisable: body => (body.confirmOverrides
        ? Response.json({ status: 'succeeded', serviceName: body.serviceName, correlationId: 'corr-2' })
        : Response.json({ error: warning.message, code: 'confirmation_required', warnings: [warning] }, { status: 409 })),
    });
    renderTab();
    const dialog = await openDisable('translate.googleapis.com');
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Disable API' })); });
    const sure = await screen.findByRole('dialog', { name: 'Are you sure?' });
    expect(within(sure).getByText(warning.message)).toBeTruthy();
    await act(async () => { fireEvent.click(within(sure).getByRole('button', { name: 'Continue anyway' })); });
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1]).toEqual({
      serviceName: 'translate.googleapis.com', serviceNameConfirmation: 'translate.googleapis.com', confirmOverrides: ['api_in_use'],
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('Cancel in "Are you sure?" sends nothing more and shows no error', async () => {
    const warning = { code: 'api_in_use', message: 'Something still uses this API.' };
    const bodies = stubFetch({
      onDisable: () => Response.json({ error: warning.message, code: 'confirmation_required', warnings: [warning] }, { status: 409 }),
    });
    renderTab();
    const dialog = await openDisable('translate.googleapis.com');
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Disable API' })); });
    const sure = await screen.findByRole('dialog', { name: 'Are you sure?' });
    await act(async () => { fireEvent.click(within(sure).getByRole('button', { name: 'Cancel' })); });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Are you sure?' })).toBeNull());
    expect(bodies).toHaveLength(1);
    expect(screen.queryByText(/Could not disable/)).toBeNull();
  });

  it('shows Google’s refusal as sent', async () => {
    stubFetch({
      onDisable: () => Response.json({
        error: "Your Google account doesn't have serviceusage.services.disable in Project.", code: 'gcp_permission_denied',
        permission: 'serviceusage.services.disable', project: 'Project',
      }, { status: 403 }),
    });
    renderTab();
    const dialog = await openDisable('translate.googleapis.com');
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Disable API' })); });
    expect(await within(dialog).findByText("Your Google account doesn't have serviceusage.services.disable in Project.")).toBeTruthy();
  });

  it('Google wants its terms accepted first: the plain sentence and a button to Google\'s own terms page', async () => {
    const message = "Google Cloud needs you to accept its terms once before APIs can be turned on. Open Google's terms page (https://console.developers.google.com/terms/cloud), accept them, then try again.";
    const sent: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/access')) return Response.json(accessAnswer());
      if (url.endsWith('/apis/enable') && init?.method === 'POST') {
        sent.push(url);
        return Response.json({ error: message, code: 'terms_not_accepted',
          details: { serviceName: 'secretmanager.googleapis.com', projectId: 'demo-proj', termsUrl: 'https://console.developers.google.com/terms/cloud' } }, { status: 400 });
      }
      if (url.endsWith('/apis')) return Response.json(apisList());
      return Response.json({});
    }));
    renderTab('new.user@example.com');
    const quick = await screen.findByRole('button', { name: '+ Secret Manager' });
    await waitFor(() => expect(isBlocked(quick)).toBe(false));
    fireEvent.click(quick);
    const dialog = await screen.findByRole('dialog');
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Enable API' })); });
    expect(await within(dialog).findByText(message)).toBeTruthy();
    const link = within(dialog).getByTestId('api-terms-link');
    expect(link.textContent).toBe("Open Google's terms page");
    // Opened as the account Soldeck acts as, not the browser's default Google account.
    expect(link.getAttribute('href')).toBe('https://console.developers.google.com/terms/cloud?authuser=new.user%40example.com');
    expect(link.getAttribute('target')).toBe('_blank');
    // The email itself is hidden until revealed (sensitive details are hidden by default).
    expect(within(dialog).getByTestId('google-account-note').textContent).toMatch(/^Make sure Google shows you signed in as \S+ on that page\.$/);
    expect(sent).toHaveLength(1);
  });

  it('filters enabled APIs by name or service identifier', async () => {
    stubFetch({
      list: apisList({
        services: [
          { serviceName: 'run.googleapis.com', title: 'Cloud Run Admin API', state: 'ENABLED' },
          { serviceName: 'serviceusage.googleapis.com', title: 'Service Usage API', state: 'ENABLED' },
        ],
      }),
    });
    renderTab();
    expect(await screen.findByText('Cloud Run Admin API')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Filter enabled APIs'), { target: { value: 'serviceusage' } });
    await waitFor(() => {
      expect(screen.queryByText('Cloud Run Admin API')).toBeNull();
      expect(screen.getByText('Service Usage API')).toBeTruthy();
    });
  });
});

describe('AI agent proposals to turn on an API', () => {
  const RISK = 'Turning on an API lets the whole project use it and can start costs. Soldeck has not checked what this API does.';
  const proposal = (overrides: Record<string, unknown> = {}) => ({
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind: 'api', agentName: 'Claude Code', apiName: 'sqladmin.googleapis.com',
    createdAt: '2026-12-19T06:00:00.000Z', note: 'The database needs it.',
    rows: [{ label: 'API', current: null, proposed: 'sqladmin.googleapis.com', changed: true, risk: RISK }],
    ...overrides,
  });

  /** Stubs the APIs list, the account's access, the project's proposals and the enable, used and dismiss calls. */
  function stubProposals({ proposals, granted, onEnable }: {
    proposals: unknown[];
    granted?: string[];
    onEnable?: (body: Record<string, unknown>) => Response;
  }) {
    const requests: { url: string; method: string; body?: Record<string, unknown> }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      requests.push({ url, method, body });
      if (url.includes('/access')) return Response.json(accessAnswer({ granted }));
      if (url.endsWith('/agent-proposals')) return Response.json({ proposals });
      if (url.endsWith('/apis/enable')) {
        return onEnable?.(body ?? {}) ?? Response.json({ status: 'succeeded', serviceName: body?.serviceName, correlationId: 'corr-9' });
      }
      if (url.endsWith('/used') || url.endsWith('/dismiss')) return Response.json({ ok: true });
      if (url.endsWith('/apis')) return Response.json(apisList());
      return Response.json({});
    }));
    return requests;
  }

  async function useProposal() {
    const button = within(await screen.findByTestId('api-proposal-card')).getByRole('button', { name: 'Use this proposal' });
    await waitFor(() => expect(isBlocked(button)).toBe(false));
    fireEvent.click(button);
    return screen.findByRole('dialog');
  }

  it('shows the card, opens the usual Enable dialog naming the agent, and marks the proposal used once Google accepted', async () => {
    const requests = stubProposals({ proposals: [proposal()] });
    renderTab();
    const card = await screen.findByTestId('api-proposal-card');
    expect(within(card).getByRole('heading', { name: 'AI agent Claude Code proposes: turning on API sqladmin.googleapis.com' })).toBeTruthy();
    expect(within(card).getByTestId('api-proposal-risk').textContent).toBe(RISK);
    expect(within(card).getByTestId('proposal-note').textContent).toContain('The database needs it.');
    expect(requests.find(request => request.url.endsWith('/agent-proposals'))?.url).toBe('/api/cloud-targets/target-1/agent-proposals');

    const dialog = await useProposal();
    expect(dialog.textContent).toContain('Enable Google Cloud API');
    expect(dialog.textContent).toContain('sqladmin.googleapis.com');
    const intro = within(dialog).getByTestId('api-proposal-intro');
    expect(intro.textContent).toContain('Proposed by AI agent Claude Code');
    expect(intro.textContent).toContain('The database needs it.');
    // Nothing turned on by clicking "Use this proposal"; cancelling leaves the proposal waiting.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(requests.some(request => request.url.endsWith('/apis/enable') || request.url.endsWith('/used'))).toBe(false);
    expect(screen.getByTestId('api-proposal-card')).toBeTruthy();

    const again = await useProposal();
    await act(async () => { fireEvent.click(within(again).getByRole('button', { name: 'Enable API' })); });
    await waitFor(() => expect(requests.find(request => request.url.endsWith('/used'))).toEqual({
      url: '/api/agent-proposals/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/used', method: 'POST', body: { correlationId: 'corr-9' },
    }));
    expect(requests.find(request => request.url.endsWith('/apis/enable'))?.body).toEqual({ serviceName: 'sqladmin.googleapis.com' });
    await waitFor(() => expect(screen.queryByTestId('api-proposal-card')).toBeNull());
  });

  it('an API the person turns on by hand marks no proposal used', async () => {
    const requests = stubProposals({ proposals: [proposal()] });
    renderTab();
    await screen.findByTestId('api-proposal-card');
    fireEvent.change(screen.getByPlaceholderText(/googleapis\.com/), { target: { value: 'redis.googleapis.com' } });
    const enable = screen.getByRole('button', { name: 'Enable API' });
    await waitFor(() => expect(isBlocked(enable)).toBe(false));
    fireEvent.click(enable);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByTestId('api-proposal-intro')).toBeNull();
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Enable API' })); });
    await waitFor(() => expect(requests.some(request => request.url.endsWith('/apis/enable'))).toBe(true));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(requests.some(request => request.url.endsWith('/used'))).toBe(false);
    expect(screen.getByTestId('api-proposal-card')).toBeTruthy();
  });

  it('an API that is on already says so and can only be dismissed', async () => {
    const requests = stubProposals({ proposals: [proposal({ apiName: 'translate.googleapis.com' })] });
    renderTab();
    const card = await screen.findByTestId('api-proposal-card');
    await within(card).findByTestId('api-proposal-already-on');
    expect(within(card).getByText('Already on')).toBeTruthy();
    expect(within(card).queryByRole('button', { name: 'Use this proposal' })).toBeNull();
    fireEvent.click(within(card).getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(screen.queryByTestId('api-proposal-card')).toBeNull());
    expect(requests.find(request => request.url.endsWith('/dismiss'))).toMatchObject({ method: 'POST', url: '/api/agent-proposals/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/dismiss' });
  });

  it('a request Google did not confirm in time leaves the proposal waiting', async () => {
    const requests = stubProposals({
      proposals: [proposal()],
      onEnable: body => Response.json({ status: 'unknown', serviceName: body.serviceName, correlationId: 'corr-late' }, { status: 503 }),
    });
    renderTab();
    const dialog = await useProposal();
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Enable API' })); });
    expect(await screen.findByText(/timed out before confirmation/)).toBeTruthy();
    expect(requests.some(request => request.url.endsWith('/used'))).toBe(false);
    expect(screen.getByTestId('api-proposal-card')).toBeTruthy();
  });

  it('disables Use this proposal with the exact permission sentence when the Google account may not turn APIs on', async () => {
    stubProposals({ proposals: [proposal()], granted: allBut('serviceusage.services.enable') });
    renderTab();
    const button = within(await screen.findByTestId('api-proposal-card')).getByRole('button', { name: 'Use this proposal' });
    await waitFor(() => expect(gatedReason(button)).toBe(deniedReason('serviceusage.services.enable')));
    expect(isBlocked(button)).toBe(true);
    // Dismissing needs no Google permission.
    expect(isBlocked(within(screen.getByTestId('api-proposal-card')).getByRole('button', { name: 'Dismiss' }))).toBe(false);
  });
});
