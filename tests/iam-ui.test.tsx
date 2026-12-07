// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CloudTargetIam, ProjectIamBinding } from '../packages/core/src/iam';
import { IamProvider } from '../apps/web/src/components/workspace/iam-context';
import { IamTab } from '../apps/web/src/components/workspace/iam-tab';
import { GOOGLE_AGENT_CAUTION } from '../apps/web/src/components/workspace/iam-model';
import { OverrideDialogHost } from '../apps/web/src/components/override-dialog';
import { ProjectAccessProvider, resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { accessAnswer, allBut, deniedReason, gatedReason, isBlocked as blocked } from './project-access-fixtures';

afterEach(() => {
  cleanup();
  resetProjectAccessCache();
  vi.unstubAllGlobals();
});

const SOLDECK_SA = 'soldeck-operator@soldeck-sandbox.iam.gserviceaccount.com';
const SOLDECK_REASON = 'Soldeck uses this account. Removing its access can stop Soldeck from working.';

const sampleIam: CloudTargetIam = {
  cloudTargetId: 'target-1',
  projectId: 'soldeck-sandbox',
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
      { email: 'app@soldeck-sandbox.iam.gserviceaccount.com', uniqueId: '1001', displayName: 'App', disabled: false },
      { email: SOLDECK_SA, uniqueId: '1002', displayName: 'Soldeck', disabled: false },
    ],
  },
  viewer: {
    directBindings: [{ role: 'roles/owner', members: ['user:alice@example.com'] }],
    caveat: 'Direct project bindings only. Inherited org/folder/group roles are not expanded.',
  },
  protectedEnvironments: [],
  warnings: [{ code: 'broad_project_role', message: 'app@soldeck-sandbox.iam.gserviceaccount.com holds roles/editor' }],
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
    const revoke = screen.getByRole('button', { name: 'Revoke roles/owner from user:alice@example.com' });
    expect(gatedReason(revoke)).toBe(deniedReason('resourcemanager.projects.setIamPolicy'));
    const create = screen.getByRole('button', { name: 'Create service account' });
    expect(gatedReason(create)).toBe(deniedReason('iam.serviceAccounts.create'));
    // Check access only reads, so it stays available.
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Check access' }).disabled).toBe(false);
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
          'serviceAccount:app@soldeck-sandbox.iam.gserviceaccount.com',
          `serviceAccount:${SOLDECK_SA}`,
        ],
      },
    ]));
    render(wrap(<IamTab googleEmail="alice@example.com" />));

    const cloudServicesRevoke = await screen.findByRole<HTMLButtonElement>('button', {
      name: 'Revoke roles/editor from serviceAccount:123456789012@cloudservices.gserviceaccount.com',
    });
    await waitFor(() => expect(blocked(cloudServicesRevoke)).toBe(false));
    expect(blocked(screen.getByRole('button', {
      name: 'Revoke roles/editor from serviceAccount:service-123456789012@gcp-sa-cloudsql.iam.gserviceaccount.com',
    }))).toBe(false);
    expect(blocked(screen.getByRole('button', { name: 'Revoke roles/editor from serviceAccount:app@soldeck-sandbox.iam.gserviceaccount.com' }))).toBe(false);
    expect(blocked(screen.getByRole('button', { name: `Revoke roles/editor from serviceAccount:${SOLDECK_SA}` }))).toBe(false);
    expect(screen.getAllByText(GOOGLE_AGENT_CAUTION).length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText(SOLDECK_REASON).length).toBeGreaterThanOrEqual(1);
  });

  it('lets you disable one of Soldeck\'s own service accounts, with the "Part of Soldeck" information kept', async () => {
    stubFetch(sampleIam);
    render(wrap(<IamTab googleEmail="alice@example.com" />));
    const disable = await screen.findByRole('button', { name: `Disable ${SOLDECK_SA}` });
    expect(blocked(disable)).toBe(false);
    const row = disable.closest('[data-testid="project-service-account"]')!;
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
    const revoke = await screen.findByRole('button', { name: 'Revoke roles/owner from user:alice@example.com' });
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
