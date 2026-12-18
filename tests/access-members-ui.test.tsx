// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CloudTargetIam } from '../packages/core/src/iam';
import { ACCESS_PRESETS } from '../packages/core/src/access-presets';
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

const execution = 'serviceAccount:soldeck-github-webhook@example-project.iam.gserviceaccount.com';
const agent = 'serviceAccount:service-123456789012@gcp-sa-run.iam.gserviceaccount.com';
const observed = '2026-12-02T12:00:00.000Z';

const baseIam: CloudTargetIam = {
  cloudTargetId: 'target-1',
  projectId: 'example-project',
  systemServiceAccounts: [{
    email: 'soldeck-github-webhook@example-project.iam.gserviceaccount.com', role: 'service_account', label: 'Soldeck system',
    reason: 'Soldeck uses this account. Removing its access can stop Soldeck from working.',
  }],
  onboardingRequired: false,
  apis: { status: 'available', stale: false, observedAt: observed, data: {} },
  policy: {
    status: 'available', stale: false, observedAt: observed,
    data: {
      version: 3, etag: 'etag-1',
      bindings: [
        { role: 'roles/viewer', members: ['user:ana@example.com', 'group:team@example.com'] },
        ...ACCESS_PRESETS.developer.roles.filter(role => role !== 'roles/viewer').map(role => ({ role, members: ['group:team@example.com'] })),
        { role: 'roles/owner', members: ['user:owner@example.com'] },
        { role: 'roles/run.admin', members: [execution, agent] },
        { role: 'roles/bigquery.user', members: ['user:ana@example.com'], condition: { title: 'Temp', expression: 'false' } },
      ],
    },
  },
  serviceAccounts: { status: 'available', stale: false, observedAt: observed, data: [] },
  viewer: { directBindings: [], caveat: 'Direct bindings only.' },
  protectedEnvironments: [],
  warnings: [],
  observedAt: observed,
  attemptedAt: observed,
  nextCheckAt: null,
};

function renderTab(props: Partial<Parameters<typeof IamTab>[0]> = {}, iam: CloudTargetIam = baseIam,
  onPost?: (url: string, body: unknown) => Response, access: ReturnType<typeof accessAnswer> = accessAnswer()) {
  const posts: Array<{ url: string; body: unknown }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (/\/access(\?|$)/.test(String(url))) return Response.json(access);
    if (init?.method === 'POST') {
      const body = init.body ? JSON.parse(String(init.body)) : null;
      posts.push({ url, body });
      return onPost?.(url, body) ?? Response.json({ status: 'succeeded', correlationId: 'corr-1' });
    }
    return Response.json(iam);
  }));
  render(
    <ProjectAccessProvider cloudTargetId="target-1" project="Project">
      <OverrideDialogHost />
      <IamProvider targetId="target-1">
        <IamTab googleEmail="admin@example.com" embedded collapsibleAdvanced {...props} />
      </IamProvider>
    </ProjectAccessProvider>,
  );
  return posts;
}

function revealedMemberName(row: HTMLElement): string {
  const container = row.querySelector('span')!;
  const toggle = container.querySelector<HTMLElement>('[role="button"]');
  if (toggle) {
    if (toggle.getAttribute('aria-pressed') === 'false') fireEvent.click(toggle);
    return Array.from(toggle.childNodes)
      .filter(node => !(node instanceof HTMLElement && node.classList.contains('sr-only')))
      .map(node => node.textContent ?? '')
      .join('');
  }
  return container.textContent ?? '';
}

describe('Access page members list', () => {
  it('shows a retired Admin role as an extra role on an Admin member', async () => {
    const retired = 'roles/resourcemanager.projectIamAdmin';
    const bindings = [...ACCESS_PRESETS.admin.roles, retired].map(role => ({ role, members: ['user:lead@example.com'] }));
    renderTab({}, { ...baseIam, policy: { ...baseIam.policy, data: { version: 3, etag: 'etag-1', bindings } } });
    const [row] = await screen.findAllByTestId('access-member');
    expect(within(row).getByTestId('access-preset').textContent).toBe('Admin');
    expect(within(row).queryByTestId('access-extra-roles')).toBeNull();
    fireEvent.click(within(row).getByRole('button', { name: 'Show roles for this member' }));
    const extras = within(row).getByRole('list', { name: 'Extra roles for this member' });
    expect(within(extras).getByText(retired)).toBeTruthy();
    expect(within(within(row).getByRole('list', { name: 'Roles for this member' })).queryByText(retired)).toBeNull();
    expect(within(row).getByTestId('access-extra-roles').textContent).toContain('change them under Advanced');
  });

  it('groups people, service accounts and collapsed Google agents with plain preset labels', async () => {
    renderTab();
    const members = await screen.findByRole('region', { name: 'Members' });
    const people = within(members).getByRole('region', { name: 'People, groups and other members' });
    const rows = within(people).getAllByTestId('access-member');
    expect(rows.map(revealedMemberName)).toEqual(['ana@example.com', 'owner@example.com', 'team@example.com']);
    expect(within(rows[0]).getByTestId('access-preset').textContent).toBe('Viewer');
    expect(within(rows[1]).getByTestId('access-preset').textContent).toBe('Owner');
    expect(within(rows[2]).getByTestId('access-preset').textContent).toBe('Developer');

    // Expand shows the raw roles, including the conditional one.
    expect(within(rows[0]).queryByText('roles/viewer')).toBeNull();
    fireEvent.click(within(rows[0]).getByRole('button', { name: 'Show roles for this member' }));
    expect(within(rows[0]).getByText('roles/viewer')).toBeTruthy();
    expect(within(rows[0]).getByText('roles/bigquery.user (condition: Temp)')).toBeTruthy();

    // Soldeck's own account is badged with a caution, and stays editable.
    const accounts = within(members).getByRole('region', { name: 'Service accounts with access' });
    const soldeck = within(accounts).getByTestId('access-member');
    expect(within(soldeck).getByText('Soldeck system')).toBeTruthy();
    expect(within(soldeck).getByTestId('access-caution').textContent).toBe('Soldeck uses this account. Removing its access can stop Soldeck from working.');
    await waitFor(() => expect(blocked(within(soldeck).getByRole('button', { name: /Change access/ }))).toBe(false));
    expect(blocked(within(soldeck).getByRole('button', { name: /Remove/ }))).toBe(false);

    // Google agents start collapsed, with a caution, and stay editable.
    const google = within(members).getByRole('region', { name: 'Google-managed service agents' });
    expect(within(google).queryByTestId('access-member')).toBeNull();
    fireEvent.click(within(google).getByRole('button', { name: /Google-managed service agents \(1\)/ }));
    const agentRow = within(google).getByTestId('access-member');
    expect(within(agentRow).getByTestId('access-caution').textContent).toBe(GOOGLE_AGENT_CAUTION);
    expect(blocked(within(agentRow).getByRole('button', { name: /Remove/ }))).toBe(false);

    // Owners can be changed and removed like anyone else (the server asks "Are you sure?").
    expect(blocked(within(rows[1]).getByRole<HTMLButtonElement>('button', { name: 'Remove this member' }))).toBe(false);
  });

  it('keeps the setup checklist and the raw bindings under a collapsed Advanced section', async () => {
    renderTab();
    await screen.findByRole('region', { name: 'Members' });
    expect(screen.queryByText(/Soldeck execution permissions|Grant missing roles/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Grant role' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Advanced: IAM bindings/ }));
    expect(screen.getByRole('button', { name: 'Grant role' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Revoke roles/owner' })).toBeTruthy();
  });

  it('shows the list read-only with the exact sentence when the Google account cannot change IAM', async () => {
    const reason = deniedReason('resourcemanager.projects.setIamPolicy');
    renderTab({}, baseIam, undefined, accessAnswer({ granted: allBut('resourcemanager.projects.setIamPolicy') }));
    const members = await screen.findByRole('region', { name: 'Members' });
    const add = within(members).getByRole<HTMLButtonElement>('button', { name: 'Add member' });
    await waitFor(() => expect(gatedReason(add)).toBe(reason));
    expect(blocked(add)).toBe(true);
    const change = within(members).getAllByRole<HTMLButtonElement>('button', { name: 'Change access for this member' })[0];
    expect(blocked(change)).toBe(true);
    expect(gatedReason(change)).toBe(reason);
  });

  it('shows the list read-only while the project is disconnected', async () => {
    renderTab({ disconnected: true });
    const members = await screen.findByRole('region', { name: 'Members' });
    const add = within(members).getByRole<HTMLButtonElement>('button', { name: 'Add member' });
    expect(blocked(add)).toBe(true);
    expect(gatedReason(add)).toBe('This project is disconnected. Reconnect it to change access.');
  });

  it('keeps every control enabled when Google could not be asked what the account can do', async () => {
    renderTab({}, baseIam, undefined, accessAnswer({ granted: [], error: 'Google did not answer.' }));
    const members = await screen.findByRole('region', { name: 'Members' });
    expect(await screen.findByText(/Soldeck could not ask Google what your account can do/)).toBeTruthy();
    expect(blocked(within(members).getByRole('button', { name: 'Add member' }))).toBe(false);
    expect(blocked(within(members).getAllByRole('button', { name: 'Change access for this member' })[0])).toBe(false);
  });

  it('shows what the account can do here, with a button to check again', async () => {
    renderTab({}, baseIam, undefined, accessAnswer({ granted: allBut('resourcemanager.projects.setIamPolicy') }));
    const strip = await screen.findByRole('region', { name: 'What your account can do here' });
    await waitFor(() => expect(within(strip).getAllByRole('listitem').length).toBeGreaterThan(0));
    const fetchMock = vi.mocked(fetch);
    await act(async () => { fireEvent.click(within(strip).getByRole('button', { name: 'Check my access again' })); });
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/access?refresh=1'))).toBe(true));
  });

  it('offers Owner as a choice and grants it as one role binding', async () => {
    const posts = renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Add member' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Member email'), { target: { value: 'carol@example.com' } });
    const owner = within(dialog).getByRole<HTMLInputElement>('radio', { name: /^Basic role: Owner/ });
    expect(owner.disabled).toBe(false);
    fireEvent.click(owner);
    expect(within(within(dialog).getByTestId('access-change-summary')).getByText('roles/owner')).toBeTruthy();
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Add member' })); });
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe('/api/cloud-targets/target-1/iam/bindings');
    expect(posts[0].body).toMatchObject({
      action: 'grant', member: 'user:carol@example.com', role: 'roles/owner', expectedEtag: 'etag-1',
      confirmation: { member: 'user:carol@example.com', role: 'roles/owner' },
    });
    expect(await screen.findByText(/Member now has GCP access: Owner/)).toBeTruthy();
  });

  it('asks "Are you sure?" when the server warns, then sends again with the accepted warning', async () => {
    const warning = { code: 'basic_role', message: 'Owner can do everything in this project.' };
    const posts = renderTab({}, baseIam, (_url, body) => ((body as { confirmOverrides?: string[] }).confirmOverrides
      ? Response.json({ status: 'succeeded', correlationId: 'corr-2' })
      : Response.json({ error: warning.message, code: 'confirmation_required', warnings: [warning] }, { status: 409 })));
    fireEvent.click(await screen.findByRole('button', { name: 'Add member' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Member email'), { target: { value: 'carol@example.com' } });
    fireEvent.click(within(dialog).getByRole('radio', { name: /^Basic role: Owner/ }));
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Add member' })); });
    const sure = await screen.findByRole('dialog', { name: 'Are you sure?' });
    expect(within(sure).getByText(warning.message)).toBeTruthy();
    await act(async () => { fireEvent.click(within(sure).getByRole('button', { name: 'Continue anyway' })); });
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1].body).toMatchObject({ role: 'roles/owner', confirmOverrides: ['basic_role'] });
    expect(await screen.findByText(/Member now has GCP access: Owner/)).toBeTruthy();
  });

  it('shows Google\'s refusal as sent', async () => {
    renderTab({}, baseIam, url => (url.endsWith('/iam/members')
      ? Response.json({ error: "Your Google account doesn't have resourcemanager.projects.setIamPolicy in Project.", code: 'gcp_permission_denied' }, { status: 403 })
      : Response.json(baseIam)));
    const people = within(await screen.findByRole('region', { name: 'Members' })).getByRole('region', { name: 'People, groups and other members' });
    const anaRow = within(people).getAllByTestId('access-member')[0];
    fireEvent.click(within(anaRow).getByRole('button', { name: 'Remove this member' }));
    const dialog = screen.getByRole('dialog');
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Remove member' })); });
    expect(await within(dialog).findByText("Your Google account doesn't have resourcemanager.projects.setIamPolicy in Project.")).toBeTruthy();
  });

  it('adds a member from an email and a preset with one confirmation', async () => {
    const posts = renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Add member' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Member email'), { target: { value: 'carol@example.com' } });
    fireEvent.click(within(dialog).getByRole('radio', { name: /^GCP access: Developer/ }));
    expect(within(dialog).queryByLabelText(/Protected Environment/)).toBeNull();
    const submit = within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Add member' });
    expect(submit.disabled).toBe(false);
    await act(async () => { fireEvent.click(submit); });

    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe('/api/cloud-targets/target-1/iam/members');
    expect(posts[0].body).toMatchObject({
      action: 'set_preset', member: 'user:carol@example.com', preset: 'developer', expectedEtag: 'etag-1',
      confirmation: { member: 'user:carol@example.com', preset: 'developer', grant: [...ACCESS_PRESETS.developer.roles].sort(), revoke: [] },
    });
    expect(posts[0].body).not.toHaveProperty('protectedEnvironmentConfirmations');
    expect(await screen.findByText(/Member now has GCP access: Developer/)).toBeTruthy();
  });

  it('lists a domain, everyone, a workload identity and a deleted account, and lets them be changed', async () => {
    const pool = 'principalSet://iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/ci/attribute.repo/acme';
    const gone = 'deleted:user:gone@example.com?uid=42';
    const iam: CloudTargetIam = { ...baseIam, policy: { ...baseIam.policy, data: { version: 3, etag: 'etag-1', bindings: [
      { role: 'roles/viewer', members: ['domain:example.com', 'allUsers', pool, gone] },
    ] } } };
    const posts = renderTab({}, iam);
    const people = within(await screen.findByRole('region', { name: 'Members' })).getByRole('region', { name: 'People, groups and other members' });
    const rows = within(people).getAllByTestId('access-member');
    expect(rows.map(revealedMemberName)).toEqual(['Anyone on the internet', 'example.com', 'gone@example.com', pool]);
    expect(people.textContent).not.toMatch(/console/i);
    expect(within(rows[0]).getByText('Everyone')).toBeTruthy();
    expect(within(rows[0]).getByTestId('access-caution').textContent).toBe('This is everyone on the internet, signed in or not.');
    expect(within(rows[1]).getByText('Domain')).toBeTruthy();
    expect(within(rows[3]).getByText('Workload identity')).toBeTruthy();
    expect(within(rows[3]).getByTestId('access-caution').textContent)
      .toBe('This is every identity whose attribute repo is "acme" in the workload identity pool "ci". They sign in through an identity provider outside Google, not with Google accounts.');
    for (const row of [rows[0], rows[1], rows[3]]) {
      await waitFor(() => expect(blocked(within(row).getByRole('button', { name: /^Change access/ }))).toBe(false));
      expect(blocked(within(row).getByRole('button', { name: /^Remove/ }))).toBe(false);
    }
    // A deleted account can only be removed.
    expect(within(rows[2]).getByText('Deleted account')).toBeTruthy();
    expect(within(rows[2]).queryByRole('button', { name: /^Change access/ })).toBeNull();
    fireEvent.click(within(rows[2]).getByRole('button', { name: 'Remove this member' }));
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove member' })); });
    expect(posts[0].body).toMatchObject({ action: 'remove', member: gone, confirmation: { member: gone, grant: [], revoke: ['roles/viewer'] } });
  });

  it('adds a domain, everyone and a workload identity from the Add member dialog', async () => {
    const warning = { code: 'public_access', message: 'Anyone on the internet, without signing in, gets roles/viewer in this project.' };
    const posts = renderTab({}, baseIam, (_url, body) => {
      const sent = body as { member: string; confirmOverrides?: string[] };
      return sent.member === 'allUsers' && !sent.confirmOverrides
        ? Response.json({ error: warning.message, code: 'confirmation_required', warnings: [warning] }, { status: 409 })
        : Response.json({ status: 'succeeded', correlationId: 'corr-3' });
    });
    const open = async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Add member' }));
      return screen.getByRole('dialog');
    };
    const submit = async (dialog: HTMLElement) => {
      const button = within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Add member' });
      expect(button.disabled).toBe(false);
      await act(async () => { fireEvent.click(button); });
    };

    // A domain: the field asks for a domain, not an email.
    let dialog = await open();
    expect(within(within(dialog).getByLabelText('Member type')).getAllByRole('option').map(option => option.textContent))
      .toEqual(['Person', 'Group', 'Service account', 'Domain', 'Everyone', 'Workload identity']);
    fireEvent.change(within(dialog).getByLabelText('Member type'), { target: { value: 'domain' } });
    fireEvent.change(within(dialog).getByLabelText('Member domain'), { target: { value: 'not a domain' } });
    expect(within(dialog).getByText('Enter a domain, for example example.com.')).toBeTruthy();
    expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Add member' }).disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText('Member domain'), { target: { value: 'example.com' } });
    expect(within(dialog).getByText('This is every account at example.com.')).toBeTruthy();
    await submit(dialog);
    expect(posts[0].body).toMatchObject({ action: 'set_preset', member: 'domain:example.com', preset: 'viewer' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // Everyone: a choice of two, the note in the dialog, then the server's "Are you sure?".
    dialog = await open();
    fireEvent.change(within(dialog).getByLabelText('Member type'), { target: { value: 'public' } });
    expect(within(within(dialog).getByLabelText('Who gets access')).getAllByRole('option').map(option => option.textContent))
      .toEqual(['Anyone on the internet', 'Anyone with a Google account']);
    expect(within(dialog).getByText('This is everyone on the internet, signed in or not.')).toBeTruthy();
    await submit(dialog);
    const sure = await screen.findByRole('dialog', { name: 'Are you sure?' });
    expect(within(sure).getByText(warning.message)).toBeTruthy();
    await act(async () => { fireEvent.click(within(sure).getByRole('button', { name: 'Continue anyway' })); });
    await waitFor(() => expect(posts).toHaveLength(3));
    expect(posts[2].body).toMatchObject({ member: 'allUsers', preset: 'viewer', confirmOverrides: ['public_access'] });
    expect(await screen.findByText(/Anyone on the internet now has GCP access: Viewer/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // A workload identity: the whole principal is typed. (The server's question is the next test.)
    const subject = 'principal://iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/ci/subject/repo';
    dialog = await open();
    fireEvent.change(within(dialog).getByLabelText('Member type'), { target: { value: 'federated' } });
    fireEvent.change(within(dialog).getByLabelText('Member principal'), { target: { value: subject } });
    await submit(dialog);
    expect(posts[3].body).toMatchObject({ action: 'set_preset', member: subject, preset: 'viewer' });
  });

  it('adds a workload identity: says who it is, shows the server\'s "Are you sure?", then sends again with external_identity', async () => {
    const wholePool = 'principalSet://iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/ci/*';
    const warning = {
      code: 'external_identity',
      message: 'Every identity that can sign in through the workload identity pool "ci" gets roles/viewer in this project. That is the whole pool: anyone its identity providers outside Google accept.',
    };
    const posts = renderTab({}, baseIam, (_url, body) => ((body as { confirmOverrides?: string[] }).confirmOverrides?.includes('external_identity')
      ? Response.json({ status: 'succeeded', correlationId: 'corr-4' })
      : Response.json({ error: `${warning.message} Confirm to continue.`, code: 'confirmation_required', warnings: [warning] }, { status: 409 })));
    fireEvent.click(await screen.findByRole('button', { name: 'Add member' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Member type'), { target: { value: 'federated' } });

    // Half-typed text is not a member yet: the hint, no note, nothing to send.
    fireEvent.change(within(dialog).getByLabelText('Member principal'), { target: { value: 'principalSet://iam.googleapis.com/' } });
    expect(within(dialog).getByText(/^Enter a principal that starts with principal:\/\/iam\.googleapis\.com\//)).toBeTruthy();
    expect(within(dialog).queryByText('Before you change this')).toBeNull();
    expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Add member' }).disabled).toBe(true);

    // The whole pool: the note says so before anything is sent.
    fireEvent.change(within(dialog).getByLabelText('Member principal'), { target: { value: wholePool } });
    expect(within(dialog).getByText('Before you change this')).toBeTruthy();
    expect(within(dialog).getByText('This is every identity that can sign in through the workload identity pool "ci". That is the whole pool: anyone its identity providers outside Google accept.')).toBeTruthy();

    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Add member' })); });
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe('/api/cloud-targets/target-1/iam/members');
    expect(posts[0].body).toMatchObject({ action: 'set_preset', member: wholePool, preset: 'viewer' });
    expect(posts[0].body).not.toHaveProperty('confirmOverrides');

    const sure = await screen.findByRole('dialog', { name: 'Are you sure?' });
    expect(within(sure).getByText(warning.message)).toBeTruthy();
    await act(async () => { fireEvent.click(within(sure).getByRole('button', { name: 'Continue anyway' })); });
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1].url).toBe('/api/cloud-targets/target-1/iam/members');
    expect(posts[1].body).toMatchObject({
      action: 'set_preset', member: wholePool, preset: 'viewer', confirmOverrides: ['external_identity'],
      confirmation: { member: wholePool, preset: 'viewer', grant: ['roles/viewer'], revoke: [] },
    });
    expect(await screen.findByText('Member now has GCP access: Viewer', { exact: false })).toBeTruthy();
  });

  it('cancelling the "Are you sure?" for a workload identity sends nothing more', async () => {
    const subject = 'principal://iam.googleapis.com/locations/global/workforcePools/staff/subject/ana@corp.example';
    const warning = { code: 'external_identity', message: 'The identity "ana@corp.example" from the workforce identity pool "staff" gets roles/viewer in this project.' };
    const posts = renderTab({}, baseIam, () =>
      Response.json({ error: warning.message, code: 'confirmation_required', warnings: [warning] }, { status: 409 }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add member' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Member type'), { target: { value: 'federated' } });
    fireEvent.change(within(dialog).getByLabelText('Member principal'), { target: { value: subject } });
    expect(within(dialog).getByText('This is the identity "ana@corp.example" from the workforce identity pool "staff". It signs in through an identity provider outside Google, not with a Google account.')).toBeTruthy();
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Add member' })); });
    const sure = await screen.findByRole('dialog', { name: 'Are you sure?' });
    await act(async () => { fireEvent.click(within(sure).getByRole('button', { name: 'Cancel' })); });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Are you sure?' })).toBeNull());
    expect(posts).toHaveLength(1);
    expect(screen.queryByText(/now has GCP access/)).toBeNull();
  });

  it('Grant role for a workload identity: the note, both warnings in one "Are you sure?", then both codes sent', async () => {
    const group = 'principalSet://iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/ci/group/deployers';
    const warnings = [
      { code: 'basic_role', message: 'Owner can do everything in this project, including deleting it and changing who has access.' },
      { code: 'external_identity', message: 'Every identity in the group "deployers" of the workload identity pool "ci" gets roles/owner in this project. They sign in through an identity provider outside Google, not with Google accounts.' },
    ];
    const posts = renderTab({}, baseIam, (url, body) => {
      if (!url.endsWith('/iam/bindings')) return Response.json(baseIam);
      const confirmed = (body as { confirmOverrides?: string[] }).confirmOverrides ?? [];
      const pending = warnings.filter(warning => !confirmed.includes(warning.code));
      return pending.length
        ? Response.json({ error: 'Confirm 2 warnings to continue.', code: 'confirmation_required', warnings: pending }, { status: 409 })
        : Response.json({ status: 'succeeded', correlationId: 'corr-5' });
    });
    await screen.findByRole('region', { name: 'Members' });
    fireEvent.click(screen.getByRole('button', { name: /Advanced: IAM bindings/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Grant role' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Principal member'), { target: { value: group } });
    fireEvent.change(within(dialog).getByLabelText('IAM role'), { target: { value: 'roles/owner' } });
    expect(within(dialog).getByText('Before you grant this')).toBeTruthy();
    expect(within(dialog).getByText('This is every identity in the group "deployers" of the workload identity pool "ci". They sign in through an identity provider outside Google, not with Google accounts.')).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText('Confirm principal'), { target: { value: group } });
    fireEvent.change(within(dialog).getByLabelText('Confirm role'), { target: { value: 'roles/owner' } });
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm grant' })); });

    const bindings = () => posts.filter(post => post.url.endsWith('/iam/bindings'));
    expect(bindings()).toHaveLength(1);
    expect(bindings()[0].body).toMatchObject({ action: 'grant', member: group, role: 'roles/owner', confirmation: { member: group, role: 'roles/owner' } });
    expect(bindings()[0].body).not.toHaveProperty('confirmOverrides');

    const sure = await screen.findByRole('dialog', { name: 'Are you sure?' });
    const listed = within(within(sure).getByRole('list', { name: 'Warnings' })).getAllByRole('listitem').map(item => item.textContent);
    expect(listed).toEqual(warnings.map(warning => warning.message));
    await act(async () => { fireEvent.click(within(sure).getByRole('button', { name: 'Continue anyway' })); });
    await waitFor(() => expect(bindings()).toHaveLength(2));
    expect(bindings()[1].body).toMatchObject({ action: 'grant', member: group, role: 'roles/owner', confirmOverrides: ['basic_role', 'external_identity'] });
  });

  it('changes a preset with the computed diff and removes with the listed roles', async () => {
    const posts = renderTab();
    const people = within(await screen.findByRole('region', { name: 'Members' })).getByRole('region', { name: 'People, groups and other members' });
    const rows = within(people).getAllByTestId('access-member');
    fireEvent.click(within(rows[2]).getByRole('button', { name: 'Change access for this member' }));
    let dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: /^GCP access: Viewer/ }));
    const extras = ACCESS_PRESETS.developer.roles.filter(role => role !== 'roles/viewer').sort();
    const summary = within(dialog).getByTestId('access-change-summary');
    for (const role of extras) expect(within(summary).getByText(role)).toBeTruthy();
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Change access' })); });
    expect(posts[0].body).toMatchObject({
      action: 'set_preset', member: 'group:team@example.com', preset: 'viewer',
      confirmation: { grant: [], revoke: extras },
    });

    fireEvent.click(within(rows[0]).getByRole('button', { name: 'Remove this member' }));
    dialog = screen.getByRole('dialog');
    expect(within(within(dialog).getByTestId('access-change-summary')).getByText('roles/viewer')).toBeTruthy();
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Remove member' })); });
    expect(posts[1].body).toMatchObject({ action: 'remove', member: 'user:ana@example.com', confirmation: { grant: [], revoke: ['roles/viewer'] } });
    expect(posts[1].body).not.toHaveProperty('preset');
  });

  it('reloads the policy and asks to confirm again on an etag conflict', async () => {
    const posts = renderTab({}, baseIam, url => url.endsWith('/iam/members')
      ? Response.json({ error: 'Project IAM policy changed. Refresh and retry.', code: 'etag_conflict' }, { status: 409 })
      : Response.json(baseIam));
    const people = within(await screen.findByRole('region', { name: 'Members' })).getByRole('region', { name: 'People, groups and other members' });
    const anaRow = within(people).getAllByTestId('access-member')[0];
    fireEvent.click(within(anaRow).getByRole('button', { name: 'Remove this member' }));
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove member' })); });
    expect(await screen.findByText(/Access changed in Google Cloud since this page loaded. The list was reloaded/)).toBeTruthy();
    expect(posts.map(post => post.url)).toEqual(['/api/cloud-targets/target-1/iam/members', '/api/cloud-targets/target-1/iam/check']);
  });

  it('says why a role can lead to Owner before granting it, and marks such roles in the list', async () => {
    const withAdmin: CloudTargetIam = { ...baseIam, policy: { ...baseIam.policy, data: { ...baseIam.policy.data!,
      bindings: [...baseIam.policy.data!.bindings, { role: 'roles/resourcemanager.projectIamAdmin', members: ['user:ana@example.com'] }] } } };
    renderTab({}, withAdmin);
    await screen.findByRole('region', { name: 'Members' });
    fireEvent.click(screen.getByRole('button', { name: /Advanced: IAM bindings/ }));
    const pill = await screen.findByText('Can raise its own access');
    expect(pill.getAttribute('title')).toContain('give itself any role, including Owner');
    fireEvent.click(screen.getByRole('button', { name: 'Grant role' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('IAM role'), { target: { value: 'roles/iam.serviceAccountKeyAdmin' } });
    expect(within(dialog).getByTestId('escalation-role-note').textContent)
      .toContain('can create keys for any service account in this project');
    fireEvent.change(within(dialog).getByLabelText('IAM role'), { target: { value: 'roles/run.admin' } });
    expect(within(dialog).queryByTestId('escalation-role-note')).toBeNull();
  });

  it('names the preset roles that let a member raise their own access before adding them', async () => {
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Add member' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Member email'), { target: { value: 'carol@example.com' } });
    fireEvent.click(within(dialog).getByRole('radio', { name: /^GCP access: Admin/ }));
    expect(within(dialog).getByTestId('escalation-role-notes').textContent).toContain('roles/iam.serviceAccountUser');
    fireEvent.click(within(dialog).getByRole('radio', { name: /^GCP access: Developer/ }));
    expect(within(dialog).queryByTestId('escalation-role-notes')).toBeNull();
  });
});
