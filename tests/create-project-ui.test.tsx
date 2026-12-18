// @vitest-environment jsdom
import type { ReactElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AppRouterContext, type AppRouterInstance,
} from '../apps/web/node_modules/next/dist/shared/lib/app-router-context.shared-runtime';
import { ALL_CHECKED_PERMISSIONS, summarizeProjectAccess } from '../packages/core/src/gcp-permissions';
import { AccountProjects, type AccountDiscovery } from '../apps/web/src/app/account-projects';
import {
  BILLING_WARNING, CreateProject, type Creation, type CreationOptions,
} from '../apps/web/src/components/create-project-dialog';
import { resetProjectAccessCache } from '../apps/web/src/components/project-access';
import {
  UNKNOWN_OUTCOME_MESSAGE, WAITING_FOR_GOOGLE, WAITING_FOR_WORKER,
} from '../packages/db/src/project-creation';
import { SensitiveProvider } from '../apps/web/src/components/sensitive';

const mockRouter: AppRouterInstance = {
  back: vi.fn(),
  forward: vi.fn(),
  refresh: vi.fn(),
  push: vi.fn(),
  replace: vi.fn(),
  prefetch: vi.fn(),
  bfcacheId: 'test-bfcache',
};

/** `hide: false` shows values plainly, as with "Hide sensitive details" turned off in Settings. */
function renderWithRouter(ui: ReactElement, hide = false) {
  return render(
    <AppRouterContext.Provider value={mockRouter}>
      <SensitiveProvider initialPreferences={{ hideSensitive: hide }}>{ui}</SensitiveProvider>
    </AppRouterContext.Provider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  resetProjectAccessCache();
  window.localStorage.clear();
  // The suggested ID ends in six random digits: make them 444444.
  vi.spyOn(Math, 'random').mockReturnValue(0.42);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

interface Call { url: string; method: string; body?: Record<string, unknown> }

const CLOUD_TARGET_ID = '33333333-3333-4333-8333-333333333333';
const RUN_ID = '44444444-4444-4444-8444-444444444444';
const BILLING = 'billingAccounts/012345-6789AB-CDEF01';

const organisationOptions: CreationOptions = {
  account: 'you@example.com',
  parents: [
    { name: 'organizations/123456789012', displayName: 'example.com', kind: 'organization', depth: 0, selectable: true, reason: null },
    { name: 'folders/10', displayName: 'Shop', kind: 'folder', depth: 1, selectable: true, reason: null },
    {
      name: 'folders/20', displayName: 'Prod', kind: 'folder', depth: 2, selectable: false,
      reason: "Your Google account doesn't have resourcemanager.projects.create in Prod.",
    },
  ],
  noOrganization: false,
  billingAccounts: [
    { name: BILLING, displayName: 'My billing account', open: true, selectable: true, reason: null },
    {
      name: 'billingAccounts/111111-222222-333333', displayName: 'Company billing', open: true, selectable: false,
      reason: "Your Google account doesn't have billing.resourceAssociate in Company billing.",
    },
    {
      name: 'billingAccounts/0000AA-0000AA-0000AA', displayName: 'Old account', open: false, selectable: false,
      reason: 'This billing account is closed, so it cannot be used.',
    },
  ],
  notes: [],
};

const personalOptions: CreationOptions = { account: 'you@example.com', parents: [], noOrganization: true, billingAccounts: [], notes: [] };

function creation(overrides: Partial<Creation> = {}): Creation {
  return {
    id: RUN_ID, projectId: 'my-shop-444444', displayName: 'My shop', parent: null, parentName: 'No organisation',
    billingAccount: null, billingAccountName: null, status: 'running', step: 'creating', billing: 'none', billingReason: null,
    error: null, cloudTargetId: null, note: null, startedAt: '2026-12-07T10:00:00.000Z', finishedAt: null,
    ...overrides,
  };
}

/** A fake of Soldeck's own API: options, the current creation, the POST and the polls. */
function stubApi(script: {
  options?: CreationOptions | Response;
  /** `GET /api/account/project-creation` when the page opens. */
  current?: Creation | null;
  onCreate?: (body: Record<string, unknown>) => Response;
  /** `GET ?id=` answers, in order; the last one repeats. */
  polls?: Creation[];
} = {}) {
  const calls: Call[] = [];
  let poll = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const call: Call = { url, method, ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) as Record<string, unknown> } : {}) };
    calls.push(call);
    if (url === '/api/account/project-creation/options') {
      return script.options instanceof Response ? script.options.clone() : Response.json(script.options ?? personalOptions);
    }
    if (url === '/api/account/project-creation' && method === 'GET') return Response.json({ creation: script.current ?? null });
    if (url === '/api/account/project-creation' && method === 'POST') {
      return script.onCreate?.(call.body!) ?? Response.json({ creation: creation(call.body as Partial<Creation>) }, { status: 202 });
    }
    if (url.startsWith('/api/account/project-creation?id=')) {
      const polls = script.polls ?? [creation({ status: 'succeeded', step: 'adding', cloudTargetId: CLOUD_TARGET_ID })];
      return Response.json({ creation: polls[Math.min(poll++, polls.length - 1)] });
    }
    return Response.json({});
  }));
  return calls;
}

async function openDialog() {
  fireEvent.click(await screen.findByRole('button', { name: 'Create project' }));
  return screen.findByRole('dialog');
}

function typeName(dialog: HTMLElement, value: string) {
  fireEvent.change(within(dialog).getByLabelText('Project name'), { target: { value } });
}

const idInput = (dialog: HTMLElement) => within(dialog).getByLabelText('Project ID') as HTMLInputElement;

async function toSummary(dialog: HTMLElement) {
  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' })); });
  return within(dialog).findByTestId('creation-summary');
}

describe('Create project: the form', () => {
  it('suggests the project ID from the name as you type, and stops once you edit the ID', async () => {
    stubApi();
    renderWithRouter(<CreateProject />);
    const dialog = await openDialog();
    expect(idInput(dialog).value).toBe('');
    typeName(dialog, 'My');
    expect(idInput(dialog).value).toBe('my-444444');
    typeName(dialog, "My shop's API!");
    expect(idInput(dialog).value).toBe('my-shop-s-api-444444');
    expect(within(dialog).getByText('6 to 30 lower-case letters, digits and hyphens. It cannot be changed later.')).toBeTruthy();

    fireEvent.change(idInput(dialog), { target: { value: 'shop-api-prod' } });
    typeName(dialog, 'Something else');
    expect(idInput(dialog).value).toBe('shop-api-prod');
  });

  it("checks the name and the ID against Google's rules before the summary", async () => {
    const calls = stubApi();
    renderWithRouter(<CreateProject />);
    const dialog = await openDialog();
    typeName(dialog, 'abc');
    fireEvent.change(idInput(dialog), { target: { value: 'Abcdef-' } });
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' })); });
    expect(within(dialog).getByText('Use 4 to 30 characters.')).toBeTruthy();
    expect(within(dialog).getByText('Start with a lower-case letter.')).toBeTruthy();
    expect(within(dialog).getByLabelText('Project name').getAttribute('aria-invalid')).toBe('true');
    expect(idInput(dialog).getAttribute('aria-invalid')).toBe('true');
    expect(within(dialog).queryByTestId('creation-summary')).toBeNull();

    typeName(dialog, 'Shop_prod');
    expect(within(dialog).getByText('Use only letters, digits, spaces, hyphens, single quotes and exclamation marks.')).toBeTruthy();
    fireEvent.change(idInput(dialog), { target: { value: 'shop-prod-' } });
    expect(within(dialog).getByText('Do not end with a hyphen.')).toBeTruthy();
    expect(calls.some(call => call.method === 'POST')).toBe(false);
  });

  it('with no organisation the only place is "No organisation", and billing defaults to "None for now"', async () => {
    stubApi({ options: personalOptions });
    renderWithRouter(<CreateProject />);
    const dialog = await openDialog();
    await waitFor(() => expect(within(dialog).queryByText(/Asking Google where/)).toBeNull());
    const place = within(dialog).getByRole('group', { name: 'Where it goes' });
    expect(within(place).getAllByRole('radio')).toHaveLength(1);
    expect((within(place).getByRole('radio', { name: 'No organisation' }) as HTMLInputElement).checked).toBe(true);
    expect(within(place).getByText('The project belongs to your Google account directly.')).toBeTruthy();
    const billing = within(dialog).getByRole('group', { name: 'Billing account (optional)' });
    expect((within(billing).getByRole('radio', { name: 'None for now' }) as HTMLInputElement).checked).toBe(true);
    expect(within(billing).getByText(BILLING_WARNING)).toBeTruthy();
  });

  it('lists organisations and folders; a place or billing account is disabled only when Google would refuse, with the reason', async () => {
    stubApi({ options: organisationOptions });
    renderWithRouter(<CreateProject />);
    const dialog = await openDialog();
    const place = within(dialog).getByRole('group', { name: 'Where it goes' });
    const organisation = await within(place).findByRole('radio', { name: 'example.com' }) as HTMLInputElement;
    // The first organisation the account may create projects in is chosen to begin with.
    await waitFor(() => expect(organisation.checked).toBe(true));
    expect((within(place).getByRole('radio', { name: 'Shop' }) as HTMLInputElement).disabled).toBe(false);
    const prod = within(place).getByRole('radio', { name: 'Prod' }) as HTMLInputElement;
    expect(prod.disabled).toBe(true);
    const reason = within(place).getByText("Your Google account doesn't have resourcemanager.projects.create in Prod.");
    expect(prod.getAttribute('aria-describedby')).toBe(reason.id);
    expect((within(place).getByRole('radio', { name: 'No organisation' }) as HTMLInputElement).disabled).toBe(false);

    const billing = within(dialog).getByRole('group', { name: 'Billing account (optional)' });
    expect((within(billing).getByRole('radio', { name: /My billing account/ }) as HTMLInputElement).disabled).toBe(false);
    expect((within(billing).getByRole('radio', { name: /Company billing/ }) as HTMLInputElement).disabled).toBe(true);
    expect(within(billing).getByText("Your Google account doesn't have billing.resourceAssociate in Company billing.")).toBeTruthy();
    expect((within(billing).getByRole('radio', { name: /Old account/ }) as HTMLInputElement).disabled).toBe(true);
    expect(within(billing).getByText('This billing account is closed, so it cannot be used.')).toBeTruthy();
  });

  it('when the options cannot be read nothing is disabled: the project can still be created', async () => {
    const calls = stubApi({ options: Response.json({ error: 'Soldeck could not ask Google Cloud where a project can be created. Try again in a minute.' }, { status: 503 }) });
    renderWithRouter(<CreateProject />);
    const dialog = await openDialog();
    expect(await within(dialog).findByText('Soldeck could not ask Google Cloud where a project can be created. Try again in a minute.')).toBeTruthy();
    expect(within(dialog).getByText('You can still create the project. Google decides whether it is allowed.')).toBeTruthy();
    typeName(dialog, 'My shop');
    await toSummary(dialog);
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Create project' })); });
    expect(calls.find(call => call.method === 'POST')?.body).toMatchObject({ projectId: 'my-shop-444444', parent: null, billingAccount: null });
  });
});

describe('Create project: summary, progress and result', () => {
  it('shows exactly what will be created, creates it once, shows progress and opens the new project', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const onCreated = vi.fn();
    const calls = stubApi({
      options: organisationOptions,
      polls: [
        creation({ step: 'linking_billing', billing: 'pending', billingAccount: BILLING, billingAccountName: 'My billing account' }),
        creation({ status: 'succeeded', step: 'adding', billing: 'linked', billingAccount: BILLING, billingAccountName: 'My billing account', cloudTargetId: CLOUD_TARGET_ID }),
      ],
    });
    renderWithRouter(<CreateProject account="you@example.com" onCreated={onCreated} />);
    const dialog = await openDialog();
    typeName(dialog, 'My shop');
    await within(dialog).findByRole('radio', { name: 'Shop' });
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Shop' }));
    fireEvent.click(within(dialog).getByRole('radio', { name: /My billing account/ }));
    fireEvent.change(within(dialog).getByLabelText(/Default region for new services/), { target: { value: 'us-central1' } });

    const summary = await toSummary(dialog);
    expect(within(dialog).getByText('Create this project?')).toBeTruthy();
    expect(summary.textContent).toContain('My shop');
    expect(summary.textContent).toContain('my-shop-444444');
    expect(summary.textContent).toContain('The project ID cannot be changed later.');
    expect(summary.textContent).toContain('Shop');
    expect(summary.textContent).toContain('Linked to My billing account');
    expect(summary.textContent).toContain('012345-6789AB-CDEF01');
    expect(summary.textContent).toContain('Soldeck manages the new project.');
    expect(summary.textContent).toContain('Nothing else is created: no bucket, and no APIs are turned on.');
    expect(summary.textContent).toContain('you@example.com');
    // No typed confirmation: creating a project is not destructive.
    expect(within(dialog).queryByRole('textbox')).toBeNull();
    // Nothing has been asked of Google yet.
    expect(calls.some(call => call.method === 'POST')).toBe(false);

    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Create project' })); });
    expect(calls.filter(call => call.method === 'POST')).toEqual([{
      url: '/api/account/project-creation', method: 'POST',
      body: { displayName: 'My shop', projectId: 'my-shop-444444', parent: 'folders/10', billingAccount: BILLING, defaultRegion: 'us-central1' },
    }]);
    expect(window.localStorage.getItem('soldeck-default-region')).toBe('us-central1');

    const steps = await within(dialog).findByTestId('creation-steps');
    expect(steps.textContent).toContain('Creating the project in Google Cloud');
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    await waitFor(() => expect(steps.textContent).toContain('Linking the billing account'));
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    await waitFor(() => expect(mockRouter.push).toHaveBeenCalledWith(`/projects/${CLOUD_TARGET_ID}`));
    expect(steps.textContent).toContain('Billing account linked');
    expect(steps.textContent).toContain('Added to Soldeck');
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(calls.filter(call => call.method === 'POST')).toHaveLength(1);
  });

  it('without billing the summary says so plainly', async () => {
    stubApi();
    renderWithRouter(<CreateProject />);
    const dialog = await openDialog();
    typeName(dialog, 'My shop');
    const summary = await toSummary(dialog);
    expect(summary.textContent).toContain('No organisation. The project belongs to your Google account directly.');
    expect(summary.textContent).toContain('No billing account for now.');
    expect(summary.textContent).toContain(BILLING_WARNING);
    // "Back" returns to the form with everything still there.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Back' }));
    expect((within(dialog).getByLabelText('Project name') as HTMLInputElement).value).toBe('My shop');
    expect(idInput(dialog).value).toBe('my-shop-444444');
  });

  it('ID taken: the message is on the ID field, the dialog stays open and the inputs are kept', async () => {
    const taken = 'That project ID is already taken. Project IDs are unique across all of Google Cloud. Try another one.';
    const calls = stubApi({
      options: organisationOptions,
      onCreate: body => Response.json({
        error: taken, code: 'project_id_taken', kind: 'id_taken', field: 'projectId',
        creation: creation({ ...(body as Partial<Creation>), status: 'failed', error: { message: taken, kind: 'id_taken', field: 'projectId' } }),
      }, { status: 409 }),
    });
    renderWithRouter(<CreateProject />);
    const dialog = await openDialog();
    typeName(dialog, 'My shop');
    await within(dialog).findByRole('radio', { name: 'Shop' });
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Shop' }));
    fireEvent.click(within(dialog).getByRole('radio', { name: /My billing account/ }));
    await toSummary(dialog);
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Create project' })); });

    expect(await within(dialog).findByText(taken)).toBeTruthy();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(idInput(dialog).getAttribute('aria-invalid')).toBe('true');
    expect(idInput(dialog).getAttribute('aria-describedby')).toBe(within(dialog).getByText(taken).id);
    expect((within(dialog).getByLabelText('Project name') as HTMLInputElement).value).toBe('My shop');
    expect(idInput(dialog).value).toBe('my-shop-444444');
    expect((within(dialog).getByRole('radio', { name: 'Shop' }) as HTMLInputElement).checked).toBe(true);
    expect((within(dialog).getByRole('radio', { name: /My billing account/ }) as HTMLInputElement).checked).toBe(true);
    expect(mockRouter.push).not.toHaveBeenCalled();

    // Another ID can be tried straight away; the message goes when the ID changes.
    fireEvent.change(idInput(dialog), { target: { value: 'my-shop-prod-1' } });
    expect(within(dialog).queryByText(taken)).toBeNull();
    await toSummary(dialog);
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Create project' })); });
    expect(calls.filter(call => call.method === 'POST').map(call => call.body?.projectId)).toEqual(['my-shop-444444', 'my-shop-prod-1']);
  });

  it("a refusal Google sends later (for example the project limit) is shown in Google's words, back on the form", async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const reason = 'Google will not create another project for now: a project limit is reached. Google said: You have exceeded your allotted project quota.';
    stubApi({ polls: [creation({ status: 'failed', error: { message: reason, kind: 'quota', field: null } })] });
    renderWithRouter(<CreateProject />);
    const dialog = await openDialog();
    typeName(dialog, 'My shop');
    await toSummary(dialog);
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Create project' })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    // The dialog goes back to the form by itself, with the reason and everything that was entered.
    const nameField = await within(dialog).findByLabelText('Project name') as HTMLInputElement;
    expect(nameField.value).toBe('My shop');
    expect(within(dialog).getByText(reason)).toBeTruthy();
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  it("permission denied on the place is shown under \"Where it goes\", as Google said it", async () => {
    const reason = "Your Google account doesn't have resourcemanager.projects.create on organizations/123456789012.";
    stubApi({
      options: organisationOptions,
      onCreate: () => Response.json({ error: reason, code: 'gcp_permission_denied', kind: 'permission', field: 'parent' }, { status: 403 }),
    });
    renderWithRouter(<CreateProject />);
    const dialog = await openDialog();
    typeName(dialog, 'My shop');
    await toSummary(dialog);
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Create project' })); });
    const place = within(dialog).getByRole('group', { name: 'Where it goes' });
    expect(await within(place).findByText(reason)).toBeTruthy();
  });

  it('created but billing not linked: says why, says billing can be linked later, and waits for the user', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const reason = "Your Google account doesn't have billing.resourceAssociate on billingAccounts/012345-6789AB-CDEF01.";
    stubApi({
      options: organisationOptions,
      polls: [creation({
        status: 'succeeded', step: 'adding', billing: 'not_linked', billingReason: reason, billingAccount: BILLING,
        billingAccountName: 'My billing account', cloudTargetId: CLOUD_TARGET_ID,
      })],
    });
    renderWithRouter(<CreateProject />);
    const dialog = await openDialog();
    typeName(dialog, 'My shop');
    await within(dialog).findByRole('radio', { name: /My billing account/ });
    fireEvent.click(within(dialog).getByRole('radio', { name: /My billing account/ }));
    await toSummary(dialog);
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Create project' })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });

    expect(await within(dialog).findByText('Project created, billing not linked')).toBeTruthy();
    expect(within(dialog).getByText(reason)).toBeTruthy();
    expect(within(dialog).getByText(/You can link a billing account to this project later\./)).toBeTruthy();
    expect(within(dialog).getByRole('link', { name: 'Open project' }).getAttribute('href')).toBe(`/projects/${CLOUD_TARGET_ID}`);
    expect(mockRouter.push).not.toHaveBeenCalled();
  });
});

describe('Create project: a reload or a second tab', () => {
  it('picks up the creation that is running on the server and never starts a second one', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const calls = stubApi({
      current: creation(),
      polls: [creation({ status: 'succeeded', step: 'adding', cloudTargetId: CLOUD_TARGET_ID })],
    });
    const onCreated = vi.fn();
    renderWithRouter(<CreateProject onCreated={onCreated} />);
    const status = await screen.findByTestId('creation-status');
    expect(status.textContent).toContain('Creating project My shop…');

    fireEvent.click(within(status).getByRole('button', { name: 'Show progress' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Creating the project')).toBeTruthy();
    expect(within(dialog).getByTestId('creation-steps').textContent).toContain('Creating the project in Google Cloud');

    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(await within(dialog).findByText('Project created')).toBeTruthy();
    expect(within(dialog).getByRole('link', { name: 'Open project' }).getAttribute('href')).toBe(`/projects/${CLOUD_TARGET_ID}`);
    expect(onCreated).toHaveBeenCalledTimes(1);
    // This tab did not start it, so it does not move the user away, and it sent no POST.
    expect(mockRouter.push).not.toHaveBeenCalled();
    expect(calls.some(call => call.method === 'POST')).toBe(false);
  });

  it('shows the result of a creation that finished while the page was away, until it is dismissed', async () => {
    const reason = 'Google will not create another project for now: a project limit is reached.';
    stubApi({ current: creation({ status: 'failed', finishedAt: '2026-12-07T10:01:00.000Z', error: { message: reason, kind: 'quota', field: null } }) });
    const first = renderWithRouter(<CreateProject />);
    const status = await screen.findByTestId('creation-status');
    expect(status.getAttribute('role')).toBe('alert');
    expect(status.textContent).toContain(`Project My shop was not created. ${reason}`);
    fireEvent.click(within(status).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('creation-status')).toBeNull();

    // Dismissed stays dismissed after another reload.
    first.unmount();
    renderWithRouter(<CreateProject />);
    await screen.findByRole('button', { name: 'Create project' });
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId('creation-status')).toBeNull();
  });
});

describe('Create project: cancelling before Google is asked', () => {
  it('offers Cancel while Soldeck has not asked Google, and shows the creation ended with nothing created', async () => {
    const cancelledMessage = 'You cancelled the creation before Soldeck asked Google. Nothing was created in Google Cloud.';
    const waiting = creation({ step: 'queued', cancellable: true, waiting: 'Waiting for the background worker to start.' });
    const calls: Call[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method });
      if (url === '/api/account/project-creation' && method === 'GET') return Response.json({ creation: waiting });
      if (url === `/api/account/project-creation?id=${RUN_ID}` && method === 'DELETE') {
        return Response.json({ creation: creation({
          step: 'queued', status: 'failed', cancellable: false, project: 'not_created', finishedAt: '2026-12-07T10:01:00.000Z',
          error: { message: cancelledMessage, kind: 'cancelled', field: null },
        }) });
      }
      if (url.startsWith('/api/account/project-creation?id=')) return Response.json({ creation: waiting });
      return Response.json({});
    }));
    renderWithRouter(<CreateProject />);
    const status = await screen.findByTestId('creation-status');
    fireEvent.click(within(status).getByRole('button', { name: 'Show progress' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Until Soldeck asks Google, you can cancel it');
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel creation' })); });
    expect(calls.filter(call => call.method === 'DELETE').map(call => call.url)).toEqual([`/api/account/project-creation?id=${RUN_ID}`]);
    expect(await within(dialog).findByText('The project was not created')).toBeTruthy();
    expect(dialog.textContent).toContain(cancelledMessage);
    expect(within(dialog).queryByRole('button', { name: 'Cancel creation' })).toBeNull();
  });

  it('offers no Cancel once Soldeck has asked Google', async () => {
    stubApi({ current: creation({ step: 'creating', cancellable: false }), polls: [creation({ step: 'creating', cancellable: false })] });
    renderWithRouter(<CreateProject />);
    fireEvent.click(within(await screen.findByTestId('creation-status')).getByRole('button', { name: 'Show progress' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByRole('button', { name: 'Cancel creation' })).toBeNull();
  });
});

describe('the start page', () => {
  it('offers "Create project" next to the list of projects, and reads the list again after a creation', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const full = summarizeProjectAccess('my-sandbox', ALL_CHECKED_PERMISSIONS, 'you@example.com');
    const discovery: AccountDiscovery = {
      account: 'you@example.com', organizations: [], folders: [], noOrganization: true, notes: [],
      projects: [{ projectId: 'my-sandbox', projectNumber: '4', displayName: 'My sandbox', parent: null, access: full, managed: null }],
      summary: { total: 1, full: 1, partial: 0, readOnly: 0, none: 0, unknown: 0, unchecked: 0 },
      check: { running: false, checked: 1, total: 1, error: null },
    };
    const calls: Call[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method });
      if (url.startsWith('/api/account/discovery')) return Response.json(discovery, { status: method === 'POST' ? 202 : 200 });
      if (url === '/api/account/project-creation/options') return Response.json(personalOptions);
      if (url === '/api/account/project-creation' && method === 'GET') return Response.json({ creation: null });
      if (url === '/api/account/project-creation' && method === 'POST') return Response.json({ creation: creation() }, { status: 202 });
      if (url.startsWith('/api/account/project-creation?id=')) {
        return Response.json({ creation: creation({ status: 'succeeded', step: 'adding', cloudTargetId: CLOUD_TARGET_ID }) });
      }
      return Response.json({});
    }));
    renderWithRouter(<AccountProjects />);
    await screen.findByTestId('access-summary');
    const dialog = await openDialog();
    typeName(dialog, 'My shop');
    const summary = await toSummary(dialog);
    expect(summary.textContent).toContain('you@example.com');
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Create project' })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    await waitFor(() => expect(mockRouter.push).toHaveBeenCalledWith(`/projects/${CLOUD_TARGET_ID}`));
    // The list was read when the page opened and again once the project existed.
    expect(calls.filter(call => call.url === '/api/account/discovery/check')).toHaveLength(2);
    expect(mockRouter.refresh).toHaveBeenCalled();
    // Creating a project never goes through "choose an existing project".
    expect(calls.some(call => call.url.startsWith('/api/cloud-targets'))).toBe(false);
  });
});

describe('Create project: hiding sensitive details', () => {
  it('blurs organisation and billing account names and IDs until each is clicked, and a choice can still be made', async () => {
    stubApi({ options: organisationOptions });
    renderWithRouter(<CreateProject />, true);
    const dialog = await openDialog();
    await within(dialog).findAllByRole('radio');
    expect(dialog.querySelector('[data-sensitive-value]')).toBeNull();
    const hidden = within(dialog).getAllByRole('button', { name: 'Hidden billing account name. Press Enter to show.' });
    fireEvent.click(hidden[0]!);
    expect(dialog.querySelector('[data-sensitive-value]')?.textContent).toBe('My billing account');
    // Showing a name does not choose it; the radio still does.
    const radios = within(dialog).getAllByRole('radio') as HTMLInputElement[];
    const billingRadio = radios.find(radio => radio.value === BILLING)!;
    expect(billingRadio.checked).toBe(false);
    fireEvent.click(billingRadio);
    expect(billingRadio.checked).toBe(true);
  });
});

describe('Create project: a creation the worker carries', () => {
  it('a creation queued before the worker runs says it waits for the worker, and shows no step as started', async () => {
    stubApi({ current: creation({ step: 'queued', waiting: WAITING_FOR_WORKER }), polls: [creation({ step: 'queued', waiting: WAITING_FOR_WORKER })] });
    renderWithRouter(<CreateProject />);
    const status = await screen.findByTestId('creation-status');
    expect(status.textContent).toContain(`Creating project My shop… ${WAITING_FOR_WORKER}`);
    fireEvent.click(within(status).getByRole('button', { name: 'Show progress' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByTestId('creation-waiting').textContent).toBe(WAITING_FOR_WORKER);
    expect(within(dialog).getAllByLabelText('Not started')).toHaveLength(2);
    expect(within(dialog).queryByLabelText('In progress')).toBeNull();
    expect(within(dialog).getByText(/You can close this window or the browser/)).toBeTruthy();
  });

  it('opened again after the browser was closed: follows the running creation to its end without starting another', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const calls = stubApi({
      current: creation({ step: 'creating', waiting: WAITING_FOR_GOOGLE }),
      polls: [
        creation({ step: 'adding', project: 'created' }),
        creation({ status: 'succeeded', step: 'adding', project: 'created', cloudTargetId: CLOUD_TARGET_ID, finishedAt: '2026-12-07T10:02:00.000Z' }),
      ],
    });
    renderWithRouter(<CreateProject />);
    const status = await screen.findByTestId('creation-status');
    expect(status.textContent).toContain(WAITING_FOR_GOOGLE);
    fireEvent.click(within(status).getByRole('button', { name: 'Show progress' }));
    const dialog = await screen.findByRole('dialog');
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(within(dialog).getByTestId('creation-steps').textContent).toContain('Google created the project');
    expect(within(dialog).queryByTestId('creation-waiting')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(await within(dialog).findByText('Project created')).toBeTruthy();
    expect(calls.some(call => call.method === 'POST')).toBe(false);
  });

  it('when Soldeck does not know whether Google created the project, it says that, not "was not created"', async () => {
    stubApi({ current: creation({
      status: 'failed', project: 'unknown', finishedAt: '2026-12-07T10:31:00.000Z',
      error: { message: UNKNOWN_OUTCOME_MESSAGE, kind: 'unknown', field: null },
    }) });
    renderWithRouter(<CreateProject />);
    const status = await screen.findByTestId('creation-status');
    expect(status.textContent).toContain(`Soldeck does not know whether project My shop was created. ${UNKNOWN_OUTCOME_MESSAGE}`);
    expect(status.textContent).not.toContain('was not created');
  });

  it('a creation started here that Google refuses later goes back to the form with the reason on its field', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    stubApi({
      onCreate: body => Response.json({ creation: creation({ ...(body as Partial<Creation>), step: 'queued' }) }, { status: 202 }),
      polls: [creation({
        status: 'failed', project: 'not_created', finishedAt: '2026-12-07T10:00:05.000Z',
        error: { message: 'That project ID is already taken. Project IDs are unique across all of Google Cloud. Try another one.', kind: 'id_taken', field: 'projectId' },
      })],
    });
    renderWithRouter(<CreateProject />);
    const dialog = await openDialog();
    typeName(dialog, 'My shop');
    await toSummary(dialog);
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Create project' })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(await within(dialog).findByText(/That project ID is already taken/)).toBeTruthy();
    expect(idInput(dialog).getAttribute('aria-invalid')).toBe('true');
  });
});
