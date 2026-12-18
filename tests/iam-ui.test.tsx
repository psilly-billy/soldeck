// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudTargetIam, ProjectIamBinding } from '../packages/core/src/iam';
import { IamProvider } from '../apps/web/src/components/workspace/iam-context';
import { IamTab } from '../apps/web/src/components/workspace/iam-tab';
import { SystemResourcesGroup } from '../apps/web/src/components/workspace/system-resources';
import { GOOGLE_AGENT_CAUTION } from '../apps/web/src/components/workspace/iam-model';
import { useAccessAdvancedUrl } from '../apps/web/src/components/workspace/use-access-advanced';
import { applyProjectLocation, projectHref, resolveProjectLocation } from '../apps/web/src/lib/workspace-urls';
import { OverrideDialogHost } from '../apps/web/src/components/override-dialog';
import { ProjectAccessProvider, resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { accessAnswer, allBut, deniedReason, gatedReason, isBlocked as blocked } from './project-access-fixtures';

afterEach(() => {
  cleanup();
  resetProjectAccessCache();
  vi.unstubAllGlobals();
});

const SOLDECK_SA = 'soldeck-github-webhook@example-project.iam.gserviceaccount.com';
const SOLDECK_REASON = 'Soldeck uses this account. Removing its access can stop Soldeck from working.';

const sampleIam: CloudTargetIam = {
  cloudTargetId: 'target-1',
  projectId: 'example-project',
  systemServiceAccounts: [{ email: SOLDECK_SA, role: 'service_account', label: 'Soldeck system', reason: SOLDECK_REASON }],
  onboardingRequired: false,
  apis: { status: 'available', stale: false, observedAt: '2026-12-02T12:00:00.000Z', data: { 'run.googleapis.com': 'enabled' } },
  policy: {
    status: 'available',
    stale: false,
    observedAt: '2026-12-02T12:00:00.000Z',
    data: {
      version: 3,
      etag: 'etag-1',
      bindings: [
        { role: 'roles/owner', members: ['user:alice@example.com'] },
        {
          role: 'roles/run.developer',
          members: ['user:alice@example.com'],
          condition: { title: 'Temp window', expression: 'request.time < timestamp("2027-01-01T00:00:00Z")' },
        },
      ],
    },
  },
  serviceAccounts: {
    status: 'available',
    stale: false,
    observedAt: '2026-12-02T12:00:00.000Z',
    data: [
      { email: 'app@example-project.iam.gserviceaccount.com', uniqueId: '1001', displayName: 'App', disabled: false },
      { email: SOLDECK_SA, uniqueId: '1002', displayName: 'Soldeck', disabled: false },
    ],
  },
  viewer: {
    directBindings: [{ role: 'roles/owner', members: ['user:alice@example.com'] }],
    caveat: 'Direct project bindings only. Inherited org/folder/group roles are not expanded.',
  },
  protectedEnvironments: [],
  warnings: [{ code: 'broad_project_role', message: 'app@example-project.iam.gserviceaccount.com holds roles/editor' }],
  observedAt: '2026-12-02T12:00:00.000Z',
  attemptedAt: '2026-12-02T12:00:00.000Z',
  nextCheckAt: null,
};

function withBindings(bindings: ProjectIamBinding[]): CloudTargetIam {
  return { ...sampleIam, policy: { ...sampleIam.policy, data: { version: 3, etag: 'etag-2', bindings } } };
}

/**
 * Stubs fetch: the account's access (all permissions unless `granted` says otherwise), the IAM
 * read, and `onPost` for every POST.
 */
function stubFetch(iam: CloudTargetIam, {
  granted, error, onPost,
}: { granted?: string[]; error?: string; onPost?: (url: string, body: Record<string, unknown>) => Response } = {}) {
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    if (/\/access(\?|$)/.test(url)) return Response.json(accessAnswer({ granted, error }));
    if (init?.method === 'POST') {
      const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      return onPost?.(url, body) ?? Response.json(iam);
    }
    return Response.json(iam);
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

function wrap(children: ReactNode, disconnected = false) {
  return (
    <ProjectAccessProvider cloudTargetId="target-1" project="Project">
      <OverrideDialogHost />
      <IamProvider targetId="target-1" disconnected={disconnected}>{children}</IamProvider>
    </ProjectAccessProvider>
  );
}

describe("the Map's Soldeck system group", () => {
  it("lists Soldeck's own service accounts from the access read of the project, not the accounts of your services", async () => {
    stubFetch(sampleIam);
    const { container } = render(wrap(<SystemResourcesGroup resources={[]} />));
    await waitFor(() => expect(container.querySelectorAll('[data-system-account]')).toHaveLength(1));
    const row = container.querySelector('[data-system-account]')!;
    expect(row.textContent).toContain(SOLDECK_REASON);
    expect(container.textContent).not.toContain('app@example-project');
  });
});

describe('IamTab', () => {
  it('shows the signed-in Google account, searchable conditions and no Soldeck role or operator account', async () => {
    stubFetch(sampleIam);
    render(wrap(<IamTab googleEmail="alice@example.com" />));

    // The email shows in My access and in the Members list.
    expect((await screen.findAllByText('alice@example.com')).length).toBeGreaterThan(0);
    expect(screen.getByText(/Soldeck uses your own Google login and nothing more/)).toBeTruthy();
    expect(screen.getByText(/Direct project bindings only/)).toBeTruthy();
    expect(screen.queryByText(/Soldeck service account:|Execution principal|Soldeck administrator|Grant missing roles/)).toBeNull();
    await waitFor(() => expect(blocked(screen.getByRole('button', { name: 'Grant role' }))).toBe(false));
    expect(blocked(screen.getByRole('button', { name: 'Create service account' }))).toBe(false);

    // Filter bindings by condition title
    fireEvent.change(screen.getByLabelText('Filter IAM bindings'), { target: { value: 'Temp window' } });
    expect(screen.getByText(/Temp window:/)).toBeTruthy();
    expect(screen.queryByText('Broad role')).toBeNull();
  });

  it('disables IAM changes with the exact permission sentence when the Google account lacks it', async () => {
    stubFetch(sampleIam, { granted: allBut('resourcemanager.projects.setIamPolicy', 'iam.serviceAccounts.create') });
    render(wrap(<IamTab googleEmail="alice@example.com" />));
    const grant = await screen.findByRole('button', { name: 'Grant role' });
    await waitFor(() => expect(gatedReason(grant)).toBe(deniedReason('resourcemanager.projects.setIamPolicy')));
    expect(blocked(grant)).toBe(true);
    const revoke = screen.getByRole('button', { name: 'Revoke roles/owner' });
    expect(gatedReason(revoke)).toBe(deniedReason('resourcemanager.projects.setIamPolicy'));
    const create = screen.getByRole('button', { name: 'Create service account' });
    expect(gatedReason(create)).toBe(deniedReason('iam.serviceAccounts.create'));
    // Check access only reads, so it stays available.
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Check access' }).disabled).toBe(false);
  });

  it('disables Disable and Enable on a service account with the exact permission sentence when the account lacks it', async () => {
    const iam = {
      ...sampleIam,
      serviceAccounts: {
        ...sampleIam.serviceAccounts,
        data: [
          { email: 'app@example-project.iam.gserviceaccount.com', uniqueId: '1001', displayName: 'App', disabled: false },
          { email: 'old@example-project.iam.gserviceaccount.com', uniqueId: '1003', displayName: 'Old', disabled: true },
        ],
      },
    };
    stubFetch(iam, { granted: allBut('iam.serviceAccounts.disable', 'iam.serviceAccounts.enable') });
    render(wrap(<IamTab googleEmail="alice@example.com" />));
    const disable = await screen.findByRole('button', { name: 'Disable service account' });
    await waitFor(() => expect(gatedReason(disable)).toBe(deniedReason('iam.serviceAccounts.disable')));
    expect(blocked(disable)).toBe(true);
    const enable = screen.getByRole('button', { name: 'Enable service account' });
    expect(gatedReason(enable)).toBe(deniedReason('iam.serviceAccounts.enable'));
    expect(blocked(enable)).toBe(true);
    // Other access changes do not depend on these two permissions.
    expect(blocked(screen.getByRole('button', { name: 'Grant role' }))).toBe(false);
  });

  it('keeps Disable available when the account holds only the disable permission', async () => {
    stubFetch(sampleIam, { granted: allBut('iam.serviceAccounts.enable') });
    render(wrap(<IamTab googleEmail="alice@example.com" />));
    await waitFor(() => expect(blocked(screen.getByRole('button', { name: 'Grant role' }))).toBe(false));
    for (const disable of screen.getAllByRole('button', { name: 'Disable service account' })) expect(blocked(disable)).toBe(false);
  });

  it('keeps IAM changes enabled when Google could not be asked what the account can do', async () => {
    stubFetch(sampleIam, { granted: [], error: 'Google did not answer.' });
    render(wrap(<IamTab googleEmail="alice@example.com" />));
    expect(await screen.findByText(/Soldeck could not ask Google what your account can do in Project: Google did not answer\./)).toBeTruthy();
    expect(blocked(screen.getByRole('button', { name: 'Grant role' }))).toBe(false);
    expect(gatedReason(screen.getByRole('button', { name: 'Grant role' }))).toBeNull();
  });

  it('shows "What your account can do here" with one chip per area and a button to check again', async () => {
    const fetchMock = stubFetch(sampleIam, { granted: allBut('resourcemanager.projects.setIamPolicy') });
    render(wrap(<IamTab googleEmail="alice@example.com" />));
    const strip = await screen.findByRole('region', { name: 'What your account can do here' });
    const chips = await screen.findByRole('list', { name: 'Your access in Project' });
    expect(chips.querySelectorAll('li').length).toBeGreaterThan(1);
    expect(strip.textContent).toMatch(/Access: (Partial|View only|None)/);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check my access again' })); });
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/access?refresh=1'))).toBe(true));
  });

  it('shows how long to wait when Check access is rate limited', async () => {
    stubFetch(sampleIam, {
      onPost: url => (url.endsWith('/iam/check')
        ? Response.json({ error: 'Wait before checking IAM again.', code: 'check_rate_limited', retryAfterSeconds: 252 },
          { status: 429, headers: { 'Retry-After': '252' } })
        : Response.json({})),
    });
    render(wrap(<IamTab googleEmail="alice@example.com" />));
    const check = await screen.findByRole<HTMLButtonElement>('button', { name: 'Check access' });
    await vi.waitFor(() => expect(check.disabled).toBe(false));
    fireEvent.click(check);
    expect(await screen.findByText('Access was checked recently. You can check again in 4 min 12 s.')).toBeTruthy();
  });

  it('keeps Revoke enabled on Google-managed agents and Soldeck accounts, with a caution beside it', async () => {
    stubFetch(withBindings([
      {
        role: 'roles/editor',
        members: [
          'serviceAccount:123456789012@cloudservices.gserviceaccount.com',
          'serviceAccount:service-123456789012@gcp-sa-cloudsql.iam.gserviceaccount.com',
          'serviceAccount:app@example-project.iam.gserviceaccount.com',
          `serviceAccount:${SOLDECK_SA}`,
        ],
      },
    ]));
    render(wrap(<IamTab googleEmail="alice@example.com" />));

    const revokes = await screen.findAllByRole<HTMLButtonElement>('button', { name: 'Revoke roles/editor' });
    expect(revokes).toHaveLength(4);
    await waitFor(() => expect(blocked(revokes[0])).toBe(false));
    for (const button of revokes) expect(blocked(button)).toBe(false);
    expect(screen.getAllByText(GOOGLE_AGENT_CAUTION).length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText(SOLDECK_REASON).length).toBeGreaterThanOrEqual(1);
  });

  it('lets you disable one of Soldeck\'s own service accounts, with the "Part of Soldeck" information kept', async () => {
    stubFetch(sampleIam);
    render(wrap(<IamTab googleEmail="alice@example.com" />));
    const row = (await screen.findAllByTestId('project-service-account')).find(item => item.querySelector('[data-system-badge]'))!;
    const disable = within(row).getByRole('button', { name: 'Disable service account' });
    expect(blocked(disable)).toBe(false);
    expect(row.querySelector('[data-system-badge]')).toBeTruthy();
    expect(row.textContent).toContain(SOLDECK_REASON);
  });

  it('revokes your own Owner role after the server\'s "Are you sure?"', async () => {
    const bodies: Record<string, unknown>[] = [];
    const warning = { code: 'self_access', message: 'This removes your own access to this project.' };
    stubFetch(sampleIam, {
      onPost: (url, body) => {
        if (!url.endsWith('/iam/bindings')) return Response.json(sampleIam);
        bodies.push(body);
        return body.confirmOverrides
          ? Response.json({ status: 'succeeded', correlationId: 'corr-1' })
          : Response.json({ error: warning.message, code: 'confirmation_required', warnings: [warning] }, { status: 409 });
      },
    });
    render(wrap(<IamTab googleEmail="alice@example.com" />));
    const revoke = await screen.findByRole('button', { name: 'Revoke roles/owner' });
    await waitFor(() => expect(blocked(revoke)).toBe(false));
    fireEvent.click(revoke);
    fireEvent.change(await screen.findByLabelText('Confirm principal'), { target: { value: 'user:alice@example.com' } });
    fireEvent.change(screen.getByLabelText('Confirm role'), { target: { value: 'roles/owner' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Confirm revoke' })); });
    const sure = await screen.findByRole('dialog', { name: 'Are you sure?' });
    expect(sure.textContent).toContain(warning.message);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Continue anyway' })); });
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1]).toMatchObject({ action: 'revoke', member: 'user:alice@example.com', role: 'roles/owner', confirmOverrides: ['self_access'] });
    expect(await screen.findByText(/IAM binding updated/)).toBeTruthy();
  });

  it('explains that a disconnected project must be reconnected first', async () => {
    stubFetch(sampleIam);
    const onReconnect = vi.fn();
    const view = render(wrap(<IamTab googleEmail="alice@example.com" disconnected onReconnect={onReconnect} />, true));

    const checkBtn = await screen.findByRole<HTMLButtonElement>('button', { name: 'Check access' });
    expect(checkBtn.disabled).toBe(true);
    expect(checkBtn.title).toBe('This project is disconnected. Reconnect it before checking access.');
    expect(screen.getByText('Project disconnected')).toBeTruthy();
    expect(gatedReason(screen.getByRole('button', { name: 'Grant role' }))).toBe('Reconnect this project before changing access.');

    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    expect(onReconnect).toHaveBeenCalledTimes(1);

    // Without an inline handler, links back to Projects to reconnect.
    view.rerender(wrap(<IamTab googleEmail="alice@example.com" disconnected />, true));
    expect(screen.getByRole('link', { name: 'Reconnect from Projects' }).getAttribute('href')).toBe('/');
  });

  it('shows Checking access… while a background check is in flight', async () => {
    stubFetch({ ...sampleIam, checking: true });
    render(wrap(<IamTab googleEmail="alice@example.com" />));
    const checkBtn = await screen.findByRole<HTMLButtonElement>('button', { name: 'Checking access…' });
    expect(checkBtn.disabled).toBe(true);
  });
});

describe('IAM mutation dialogs and reload', () => {
  const adminIam: CloudTargetIam = {
    cloudTargetId: 'target-1',
    projectId: 'example-project',
    onboardingRequired: false,
    apis: { status: 'available', stale: false, observedAt: '2026-12-02T12:00:00.000Z', data: {} },
    policy: {
      status: 'available',
      stale: false,
      observedAt: '2026-12-02T12:00:00.000Z',
      data: { version: 3, etag: 'etag-42', bindings: [{ role: 'roles/viewer', members: ['user:bob@example.com'] }] },
    },
    serviceAccounts: {
      status: 'available',
      stale: false,
      observedAt: '2026-12-02T12:00:00.000Z',
      data: [{ email: 'worker@example-project.iam.gserviceaccount.com', uniqueId: '9001', displayName: 'Worker', disabled: false }],
    },
    viewer: { directBindings: [], caveat: 'Direct bindings only.' },
    protectedEnvironments: [],
    warnings: [],
    observedAt: '2026-12-02T12:00:00.000Z',
    attemptedAt: '2026-12-02T12:00:00.000Z',
    nextCheckAt: null,
  };

  it('requires exact member/role confirmations (no Protected names) and handles etag_conflict cleanly', async () => {
    let grantCalls = 0;
    const submitted: unknown[] = [];
    stubFetch(adminIam, {
      onPost: (url, body) => {
        if (url.endsWith('/iam/bindings')) {
          grantCalls += 1;
          submitted.push(body);
          if (grantCalls === 1) {
            return Response.json({ error: 'Policy etag mismatch', code: 'etag_conflict' }, { status: 409 });
          }
          return Response.json({ status: 'succeeded', correlationId: 'corr-iam-1' });
        }
        return Response.json(adminIam);
      },
    });

    render(wrap(<IamTab googleEmail="admin@example.com" />));

    fireEvent.click(await screen.findByRole('button', { name: 'Grant role' }));
    const confirmBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'Confirm grant' });
    expect(confirmBtn.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('Principal member'), { target: { value: 'user:carol@example.com' } });
    fireEvent.change(screen.getByLabelText('IAM role'), { target: { value: 'roles/viewer' } });
    fireEvent.change(screen.getByLabelText('Confirm principal'), { target: { value: 'user:carol@example.com' } });
    fireEvent.change(screen.getByLabelText('Confirm role'), { target: { value: 'roles/viewer' } });
    expect(screen.queryByLabelText(/Protected Environment/)).toBeNull();
    expect(confirmBtn.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(confirmBtn);
    });

    expect(await screen.findByText(/Soldeck loaded the new version: confirm again, then retry/)).toBeTruthy();
    expect(submitted[0]).toMatchObject({
      action: 'grant',
      member: 'user:carol@example.com',
      role: 'roles/viewer',
      expectedEtag: 'etag-42',
    });
  });

  it('does not claim policy refreshed on etag_conflict when check returns HTTP 200 with stale unavailable policy', async () => {
    stubFetch(adminIam, {
      onPost: url => {
        if (url.endsWith('/iam/bindings')) {
          return Response.json({ error: 'Policy etag mismatch', code: 'etag_conflict' }, { status: 409 });
        }
        if (url.endsWith('/iam/check')) {
          return Response.json({
            ...adminIam,
            policy: { ...adminIam.policy, status: 'unavailable', stale: true },
          });
        }
        return Response.json(adminIam);
      },
    });

    render(wrap(<IamTab googleEmail="admin@example.com" />));

    fireEvent.click(await screen.findByRole('button', { name: 'Grant role' }));
    fireEvent.change(screen.getByLabelText('Principal member'), { target: { value: 'user:carol@example.com' } });
    fireEvent.change(screen.getByLabelText('IAM role'), { target: { value: 'roles/viewer' } });
    fireEvent.change(screen.getByLabelText('Confirm principal'), { target: { value: 'user:carol@example.com' } });
    fireEvent.change(screen.getByLabelText('Confirm role'), { target: { value: 'roles/viewer' } });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Confirm grant' }));
    });

    expect(await screen.findByText(/could not be refreshed right now/i)).toBeTruthy();
    expect(screen.queryByText(/Soldeck loaded the new version/)).toBeNull();
  });

  it('reloads the IAM view after a successful grant so the new binding is listed', async () => {
    let granted = false;
    const afterGrant: CloudTargetIam = {
      ...adminIam,
      policy: {
        ...adminIam.policy,
        data: { version: 3, etag: 'etag-43', bindings: [{ role: 'roles/viewer', members: ['user:bob@example.com', 'user:carol@example.com'] }] },
      },
    };
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (/\/access(\?|$)/.test(url)) return Response.json(accessAnswer());
      if (init?.method === 'POST' && url.endsWith('/iam/bindings')) {
        granted = true;
        return Response.json({ status: 'succeeded', correlationId: 'corr-iam-2', policy: afterGrant.policy.data });
      }
      return Response.json(granted ? afterGrant : adminIam);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(wrap(<IamTab googleEmail="admin@example.com" />));

    fireEvent.click(await screen.findByRole('button', { name: 'Grant role' }));
    fireEvent.change(screen.getByLabelText('Principal member'), { target: { value: 'user:carol@example.com' } });
    fireEvent.change(screen.getByLabelText('IAM role'), { target: { value: 'roles/viewer' } });
    fireEvent.change(screen.getByLabelText('Confirm principal'), { target: { value: 'user:carol@example.com' } });
    fireEvent.change(screen.getByLabelText('Confirm role'), { target: { value: 'roles/viewer' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Confirm grant' }));
    });

    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Revoke roles/viewer' })).toHaveLength(2));
    expect(fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith('/iam') && !init?.method)).toHaveLength(2);
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/iam/check'))).toBe(false);
  });
});

describe('Access tab advanced section URL (L11)', () => {
  function AdvancedProbe() {
    const [open, setOpen] = useAccessAdvancedUrl();
    return <button type="button" onClick={() => setOpen(!open)}>{open ? 'open' : 'closed'}</button>;
  }

  beforeEach(() => window.history.replaceState(null, '', '/projects/ct-1?tab=access'));

  it('reads and keeps section=advanced on the Access tab only', () => {
    const access = resolveProjectLocation({ tab: 'access', section: 'advanced' });
    expect(access).toEqual({ tab: 'access', accessSection: 'advanced' });
    const params = new URLSearchParams('tab=access&section=advanced');
    applyProjectLocation(params, access!);
    expect(params.get('section')).toBe('advanced');

    const other = new URLSearchParams('tab=access&section=advanced');
    applyProjectLocation(other, { tab: 'map' });
    expect(other.get('section')).toBeNull();
    expect(resolveProjectLocation({ tab: 'access', section: 'nope' })).toEqual({ tab: 'access' });
  });

  it('builds the advanced Access tab link', () => {
    expect(projectHref('ct-1', { tab: 'access', accessSection: 'advanced' })).toBe('/projects/ct-1?tab=access&section=advanced');
  });

  it('opens from the URL on load', () => {
    window.history.replaceState(null, '', '/projects/ct-1?tab=access&section=advanced');
    render(<AdvancedProbe />);
    expect(screen.getByRole('button').textContent).toBe('open');
  });

  it('adds a history entry per toggle and follows Back and Forward', async () => {
    render(<AdvancedProbe />);
    const button = screen.getByRole('button');
    expect(button.textContent).toBe('closed');
    const before = window.history.length;

    fireEvent.click(button);
    expect(button.textContent).toBe('open');
    expect(window.location.search).toBe('?tab=access&section=advanced');
    expect(window.history.length).toBe(before + 1);

    await act(async () => {
      window.history.replaceState(null, '', '/projects/ct-1?tab=access');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(button.textContent).toBe('closed');

    await act(async () => {
      window.history.replaceState(null, '', '/projects/ct-1?tab=access&section=advanced');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(button.textContent).toBe('open');

    fireEvent.click(button);
    expect(window.location.search).toBe('?tab=access');
  });
});
