// @vitest-environment jsdom
/**
 * "Set up Google Cloud for me" on the start page: a billing account chosen for the user, waiting for one
 * made on Google's page, skipping billing, the Terms of Service refusal and the automatic retry when the
 * user comes back, and never a second creation.
 */
import type { ReactElement } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AppRouterContext, type AppRouterInstance,
} from '../apps/web/node_modules/next/dist/shared/lib/app-router-context.shared-runtime';
import { AccountProjects, type AccountDiscovery } from '../apps/web/src/app/account-projects';
import {
  BILLING_WARNING, CreateProject, type BillingOption, type Creation, type CreationOptions,
} from '../apps/web/src/components/create-project-dialog';
import {
  APIS_CONFIRM_TEXT, APIS_FAILED_TEXT, APIS_UNCONFIRMED_TEXT, CHARGES_LINE, FirstTimeSetup, FOUND_PROJECTS_TEXT,
  FREE_TRIAL_CONDITIONAL_TEXT, FREE_TRIAL_ENDS_TEXT, ID_TAKEN_NOTE, KEEP_OPEN_TEXT,
  NOT_TURNED_ON_TEXT, NO_BILLING_TEXT, OWNED_TITLE, SETUP_BUTTON, SETUP_SENTENCE, TERMS_AGAIN,
  TERMS_APIS_TEXT, TERMS_RETURN_AUTO, TERMS_RETURN_MANUAL, TERMS_TEXT, UNKNOWN_TITLE, type SetupExistingProject,
} from '../apps/web/src/components/first-time-setup';
import { RETURN_RETRY_GAP_MS, RETURN_RETRY_MAX, SETUP_APIS_BILLING_LINE, SETUP_APIS_LINE } from '../apps/web/src/lib/first-time-setup';
import { resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { SensitiveProvider } from '../apps/web/src/components/sensitive';
import { ViewerContext } from '../apps/web/src/components/started-by';
import { ALL_CHECKED_PERMISSIONS, summarizeProjectAccess, type GcpProjectAccess } from '../packages/core/src/gcp-permissions';
import {
  GOOGLE_CLOUD_BILLING_CREATE_URL, GOOGLE_CLOUD_FREE_TRIAL_DOCS_URL, GOOGLE_CLOUD_FREE_TRIAL_URL, GOOGLE_CLOUD_TERMS_URL,
  PROJECT_ID_OWNED_MESSAGE, PROJECT_ID_TAKEN_MESSAGE, TERMS_NOT_ACCEPTED_MESSAGE,
} from '../packages/core/src/project-creation';

const mockRouter: AppRouterInstance = {
  back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), bfcacheId: 'test-bfcache',
};

/** The signed-in account the app shell would provide (null: not known). */
let viewer: string | null = null;
const VIEWER = 'new.user@example.com';
const AS_VIEWER = `authuser=${encodeURIComponent(VIEWER)}`;
const ACCOUNT_NOTE = `Make sure Google shows you signed in as ${VIEWER} on that page.`;

function renderWithRouter(ui: ReactElement) {
  return render(
    <AppRouterContext.Provider value={mockRouter}>
      <ViewerContext.Provider value={viewer}>
        <SensitiveProvider initialPreferences={{ hideSensitive: false }}>{ui}</SensitiveProvider>
      </ViewerContext.Provider>
    </AppRouterContext.Provider>,
  );
}

const CLOUD_TARGET_ID = '33333333-3333-4333-8333-333333333333';
const A = 'billingAccounts/0A0A0A-0A0A0A-0A0A0A';
const B = 'billingAccounts/0B0B0B-0B0B0B-0B0B0B';
const account = (name: string, displayName: string, overrides: Partial<BillingOption> = {}): BillingOption =>
  ({ name, displayName, open: true, selectable: true, reason: null, ...overrides });

function options(billingAccounts: BillingOption[] = [], overrides: Partial<CreationOptions> = {}): CreationOptions {
  return { account: 'you@example.com', parents: [], noOrganization: true, billingAccounts, notes: [], billingNote: null, ...overrides };
}

function creation(overrides: Partial<Creation> = {}): Creation {
  return {
    id: 'run-1', projectId: 'soldeck-project-444444', displayName: 'Soldeck project', parent: null, parentName: 'No organisation',
    billingAccount: null, billingAccountName: null, status: 'running', step: 'creating', billing: 'none', billingReason: null,
    error: null, cloudTargetId: null, note: null, startedAt: '2026-12-17T10:00:00.000Z', finishedAt: null, ...overrides,
  };
}
const succeeded = (overrides: Partial<Creation> = {}) =>
  creation({ status: 'succeeded', step: 'adding', project: 'created', cloudTargetId: CLOUD_TARGET_ID, ...overrides });
const refusedForTerms = (id: string) => creation({
  id, status: 'failed', project: 'not_created', error: { kind: 'terms', message: TERMS_NOT_ACCEPTED_MESSAGE, field: null },
});

interface Call { url: string; method: string; body?: Record<string, unknown> }

/** An options answer that arrives `delay` ms after it was asked for. */
interface Slow { delay: number; answer: CreationOptions | Response }

/**
 * The APIs of the project the setup ends with. `on`: the ones on (the setup turns the others on).
 * `refuse`: Soldeck's answer to turning `serviceName` on, or null to turn it on.
 */
interface ApisScript {
  on?: string[]; refuse?: (serviceName: string) => Response | null;
  /** Answered 503 `unknown` (Google did not confirm), though Google did turn them on. */
  onButUnconfirmed?: string[];
  /** Each enable request answers after this many ms. */
  delay?: number;
}

const TERMS_URL = 'https://console.developers.google.com/terms/cloud';
/** Soldeck's answer when Google wants its terms accepted before turning an API on (gcp-service-usage.ts). */
const termsRefusal = (serviceName: string) => Response.json({
  error: `Google Cloud needs you to accept its terms once before APIs can be turned on. Open Google's terms page (${TERMS_URL}), accept them, then try again.`,
  code: 'terms_not_accepted', details: { serviceName, termsUrl: TERMS_URL },
}, { status: 400 });
const billingRefusal = (serviceName: string) => Response.json({
  error: 'Billing is turned off for soldeck-project-444444, or it has no billing account.', code: 'billing_required', details: { serviceName },
}, { status: 400 });
const NEEDS_BILLING = ['run.googleapis.com', 'sqladmin.googleapis.com', 'secretmanager.googleapis.com'];
const ALL_APIS = ['serviceusage.googleapis.com', 'cloudresourcemanager.googleapis.com', 'storage.googleapis.com', ...NEEDS_BILLING];

/**
 * Soldeck's own API. `options`: the answers of the options endpoint in order (the last repeats).
 * `outcomes`: per POST, what its creation comes to once polled (billing linked when one was asked
 * for). `current`: the account's latest creation (read each time). `post: 'lost'`: the POST's answer
 * never arrives (the request fails). `gone`: creations Soldeck answers 404 for. `apis`: see ApisScript.
 */
function stubApi(script: {
  options?: Array<CreationOptions | Response | Slow>; outcomes?: Array<(id: string) => Creation>; current?: Creation | null | (() => Creation | null);
  post?: 'lost'; gone?: string[]; apis?: ApisScript;
  /** The project's access answer (`GET /api/cloud-targets/<id>/access`); none: Soldeck does not know. */
  access?: GcpProjectAccess;
} = {}) {
  const calls: Call[] = [];
  let optionReads = 0;
  let posts = 0;
  const ends = new Map<string, Creation>();
  const on = new Set(script.apis?.on ?? []);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method, ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) as Record<string, unknown> } : {}) });
    if (/^\/api\/cloud-targets\/[\w-]+\/access$/.test(url) && script.access) {
      return Response.json({ project: { cloudTargetId: CLOUD_TARGET_ID, projectId: 'p', name: 'p' }, access: script.access });
    }
    if (/^\/api\/cloud-targets\/[\w-]+\/apis$/.test(url)) {
      return Response.json({ services: [...on].map(serviceName => ({ serviceName, title: serviceName, state: 'ENABLED' })), complete: true });
    }
    if (/^\/api\/cloud-targets\/[\w-]+\/apis\/enable$/.test(url)) {
      const serviceName = String(calls.at(-1)!.body!.serviceName);
      if (script.apis?.delay) await new Promise(resolve => setTimeout(resolve, script.apis!.delay));
      if (script.apis?.onButUnconfirmed?.includes(serviceName)) {
        on.add(serviceName);
        return Response.json({ status: 'unknown', serviceName, correlationId: 'c-1' }, { status: 503 });
      }
      const refused = script.apis?.refuse?.(serviceName) ?? null;
      if (refused) return refused;
      on.add(serviceName);
      return Response.json({ status: 'succeeded', serviceName, correlationId: 'c-1' });
    }
    if (url === '/api/account/project-creation/options') {
      const list = script.options ?? [options()];
      const entry = list[Math.min(optionReads++, list.length - 1)]!;
      const slow = 'delay' in entry ? entry : null;
      if (slow) await new Promise(resolve => setTimeout(resolve, slow.delay));
      const answer = slow ? slow.answer : entry as CreationOptions | Response;
      return answer instanceof Response ? answer.clone() : Response.json(answer);
    }
    if (url === '/api/account/project-creation' && method === 'GET') {
      return Response.json({ creation: (typeof script.current === 'function' ? script.current() : script.current) ?? null });
    }
    if (url === '/api/account/project-creation' && method === 'POST' && script.post === 'lost') throw new TypeError('Failed to fetch');
    const cancelled = method === 'DELETE' ? /^\/api\/account\/project-creation\?id=(.+)$/.exec(url)?.[1] : undefined;
    if (cancelled) {
      return Response.json({ creation: creation({ id: decodeURIComponent(cancelled), status: 'failed', project: 'not_created',
        error: { kind: 'cancelled', message: 'You cancelled this creation before Soldeck asked Google. Nothing was created.', field: null } }) });
    }
    if (url === '/api/account/project-creation' && method === 'POST') {
      const id = `run-${++posts}`;
      const body = calls.at(-1)!.body!;
      const outcome = (script.outcomes ?? [])[posts - 1] ?? ((runId: string) => succeeded({ id: runId }));
      const end = outcome(id);
      ends.set(id, end.status === 'succeeded' && end.billing === 'none' && body.billingAccount ? { ...end, billing: 'linked' } : end);
      return Response.json({ creation: creation({ id, projectId: String(body.projectId), billingAccount: (body.billingAccount as string | null) ?? null }) }, { status: 202 });
    }
    const polled = /^\/api\/account\/project-creation\?id=(.+)$/.exec(url)?.[1];
    if (polled && script.gone?.includes(decodeURIComponent(polled))) return Response.json({ error: 'Not found.' }, { status: 404 });
    if (polled) {
      // A creation started elsewhere (`current`) is polled as it now is.
      const now = typeof script.current === 'function' ? script.current() : script.current;
      return Response.json({ creation: ends.get(decodeURIComponent(polled)) ?? (now?.id === decodeURIComponent(polled) ? now : undefined) });
    }
    if (url.startsWith('/api/account/discovery')) return Response.json(emptyDiscovery, { status: method === 'POST' ? 202 : 200 });
    return Response.json({});
  }));
  return {
    calls,
    posts: () => calls.filter(call => call.url === '/api/account/project-creation' && call.method === 'POST'),
    enables: () => calls.filter(call => call.url.endsWith('/apis/enable')).map(call => String(call.body!.serviceName)),
    apisOn: () => [...on].sort(),
    optionReads: () => calls.filter(call => call.url === '/api/account/project-creation/options').length,
    discoveryRefreshes: () => calls.filter(call => call.url === '/api/account/discovery/check?refresh=1').length,
  };
}

const emptyDiscovery: AccountDiscovery = {
  account: 'you@example.com', organizations: [], folders: [], noOrganization: true, notes: [], projects: [],
  summary: { total: 0, full: 0, partial: 0, readOnly: 0, none: 0, unknown: 0, unchecked: 0 },
  check: { running: false, checked: 0, total: 0, error: null },
};

/** Lets the stubbed requests answer and React render, then lets `ms` pass (a poll every 1.5 s). */
async function settle(ms = 0) {
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

async function openSetup(props: Partial<Parameters<typeof FirstTimeSetup>[0]> = {}) {
  renderWithRouter(<FirstTimeSetup prominent onEditDetails={() => {}} {...props} />);
  await settle();
  fireEvent.click(screen.getByRole('button', { name: SETUP_BUTTON }));
  await settle();
  return screen.getByRole('dialog');
}

/** The user comes back to Soldeck's tab from Google's page. */
async function comeBack() {
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  viewer = null;
  resetProjectAccessCache();
  window.localStorage.clear();
  vi.spyOn(Math, 'random').mockReturnValue(0.42);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the start page of an account with no project', () => {
  it('shows the setup button with one sentence; with projects it is a small "Guided setup" button', async () => {
    stubApi();
    renderWithRouter(<AccountProjects />);
    await settle();
    const panel = screen.getByTestId('first-time-setup');
    expect(within(panel).getByRole('button', { name: SETUP_BUTTON })).toBeTruthy();
    expect(panel.textContent).toContain(SETUP_SENTENCE);
    expect(screen.queryByRole('button', { name: 'Guided setup' })).toBeNull();
  });

  it('a user with projects reaches it from the "Create project" area', async () => {
    const full = summarizeProjectAccess('my-sandbox', ALL_CHECKED_PERMISSIONS, 'you@example.com');
    const withProject: AccountDiscovery = {
      ...emptyDiscovery,
      projects: [{ projectId: 'my-sandbox', projectNumber: '4', displayName: 'My sandbox', parent: null, access: full, managed: null }],
      summary: { ...emptyDiscovery.summary, total: 1, full: 1 },
    };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/account/discovery')) return Response.json(withProject);
      if (url === '/api/account/project-creation') return Response.json({ creation: null });
      return Response.json(options());
    }));
    renderWithRouter(<AccountProjects />);
    await settle();
    expect(screen.queryByTestId('first-time-setup')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Guided setup' }));
    await settle();
    expect(within(screen.getByRole('dialog')).getByText('Set up billing first')).toBeTruthy();
  });
});

describe('billing', () => {
  it('one open billing account is chosen; one click creates the project with it and opens the project', async () => {
    const api = stubApi({ options: [options([account(A, 'My billing account'), account(B, 'Closed one', { open: false, selectable: false })])] });
    const dialog = await openSetup();
    const summary = within(dialog).getByTestId('setup-summary');
    expect(summary.textContent).toContain('Soldeck project');
    expect(summary.textContent).toContain('soldeck-project-444444');
    expect(summary.textContent).toContain('Linked to My billing account');
    expect(summary.textContent).toContain('No organisation');
    expect(summary.textContent).toContain('europe-west1 (Belgium)');
    // Only one account can be used, so there is nothing to change; its ID and who pays are shown.
    expect(within(summary).queryByRole('button', { name: 'Change' })).toBeNull();
    expect(summary.textContent).toContain('0A0A0A-0A0A0A-0A0A0A');
    expect(summary.textContent).toContain(CHARGES_LINE);
    expect(within(summary).getByRole('button', { name: 'Create it without billing' })).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Create my project' }));
    await settle();
    expect(api.posts().map(call => call.body)).toEqual([{
      displayName: 'Soldeck project', projectId: 'soldeck-project-444444', parent: null, billingAccount: A, defaultRegion: 'europe-west1',
    }]);
    await settle(1600);
    expect(mockRouter.push).toHaveBeenCalledWith(`/projects/${CLOUD_TARGET_ID}`);
  });

  it('several: the user picks one, and can change it in the summary', async () => {
    const api = stubApi({ options: [options([account(A, 'Personal'), account(B, 'Company')])] });
    const dialog = await openSetup();
    expect(within(dialog).getByText('Choose a billing account')).toBeTruthy();
    expect((within(dialog).getByRole('button', { name: 'Continue' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole('radio', { name: /Company/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));
    expect(within(dialog).getByTestId('setup-summary').textContent).toContain('Linked to Company');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Change' }));
    fireEvent.click(within(dialog).getByRole('radio', { name: /Personal/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create my project' }));
    await settle();
    expect(api.posts()[0]!.body!.billingAccount).toBe(A);
  });

  it('none: explains, links to the free trial as the signed-in account, looks again by itself and moves on when the account appears', async () => {
    viewer = VIEWER;
    const api = stubApi({ options: [options(), options(), options([account(A, 'My Billing Account')])] });
    const dialog = await openSetup();
    expect(within(dialog).getByTestId('no-billing-text').textContent).toBe(NO_BILLING_TEXT);
    const trialEnds = within(dialog).getByTestId('free-trial-ends-note');
    expect(trialEnds.textContent).toContain(FREE_TRIAL_ENDS_TEXT);
    expect(within(trialEnds).getByRole('link', { name: /Google's free trial details/ }).getAttribute('href')).toBe(GOOGLE_CLOUD_FREE_TRIAL_DOCS_URL);
    const trial = within(dialog).getByRole('link', { name: /Open Google's free trial page/ });
    expect(trial.getAttribute('href')).toBe(`${GOOGLE_CLOUD_FREE_TRIAL_URL}?${AS_VIEWER}`);
    expect(trial.getAttribute('target')).toBe('_blank');
    expect(within(dialog).getByRole('link', { name: /Make a billing account instead/ }).getAttribute('href'))
      .toBe(`${GOOGLE_CLOUD_BILLING_CREATE_URL}?${AS_VIEWER}`);
    expect(within(dialog).getByTestId('google-account-note').textContent).toBe(ACCOUNT_NOTE);
    expect(within(dialog).getByTestId('billing-wait').textContent).toContain('looks for your new billing account by itself');
    expect(api.optionReads()).toBe(1);

    // Every 5 seconds while the page shows.
    await settle(5_000);
    expect(api.optionReads()).toBe(2);
    expect(within(dialog).getByText('Set up billing first')).toBeTruthy();
    // Coming back from Google's page looks at once.
    await comeBack();
    expect(within(dialog).getByTestId('setup-summary').textContent).toContain('Linked to My Billing Account');
    expect(within(dialog).getByText(/Soldeck found your billing account/)).toBeTruthy();
    // It stops looking once it moved on.
    const reads = api.optionReads();
    await settle(30_000);
    expect(api.optionReads()).toBe(reads);
    expect(api.posts()).toEqual([]);
  });

  it('none: does not look while the page is hidden, and stops looking by itself after about 12 minutes', async () => {
    const api = stubApi({ options: [options()] });
    const dialog = await openSetup();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    await settle(60_000);
    expect(api.optionReads()).toBe(1);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    await settle(13 * 60_000);
    const reads = api.optionReads();
    expect(within(dialog).getByTestId('billing-wait').textContent).toContain('stopped looking by itself');
    await settle(10 * 60_000);
    expect(api.optionReads()).toBe(reads);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Check now' }));
    await settle();
    expect(api.optionReads()).toBe(reads + 1);
  });

  it('skip for now: the project is created without billing, with the warning shown first', async () => {
    const api = stubApi({ options: [options()] });
    const dialog = await openSetup();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Skip for now: create the project without billing' }));
    const summary = within(dialog).getByTestId('setup-summary');
    expect(summary.textContent).toContain('No billing account for now.');
    expect(summary.textContent).toContain(BILLING_WARNING);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create my project' }));
    await settle();
    expect(api.posts()[0]!.body!.billingAccount).toBeNull();
  });

  it('billing accounts that could not be listed: says so instead of "you have none"', async () => {
    const note = 'Soldeck could not list your billing accounts: Google Cloud did not answer. Try again in a minute.';
    stubApi({ options: [options([], { notes: [note], billingNote: note })] });
    const dialog = await openSetup();
    expect(within(dialog).getByText('Soldeck could not check your billing accounts.')).toBeTruthy();
    expect(within(dialog).getByText(note)).toBeTruthy();
  });

  it('the options cannot be read: a plain sentence, Try again, or go on without billing', async () => {
    stubApi({ options: [Response.json({ error: 'Soldeck could not ask Google Cloud where a project can be created. Try again in a minute.' }, { status: 503 })] });
    const dialog = await openSetup();
    expect(within(dialog).getByRole('alert').textContent).toBe('Soldeck could not ask Google Cloud where a project can be created. Try again in a minute.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue without billing' }));
    expect(within(dialog).getByTestId('setup-summary').textContent).toContain('No billing account for now.');
  });
});

describe("Google's Terms of Service", () => {
  it('refused for the terms: the step says what to do; coming back from the console tries again once and finishes', async () => {
    const api = stubApi({ options: [options([account(A, 'My billing account')])], outcomes: [refusedForTerms, id => succeeded({ id })] });
    const dialog = await openSetup();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create my project' }));
    await settle(1600);
    expect(within(dialog).getByText("Accept Google Cloud's terms")).toBeTruthy();
    expect(within(dialog).getByTestId('terms-text').textContent).toBe(TERMS_TEXT);
    // Coming back without having opened Google's page asks Google nothing.
    await comeBack();
    expect(api.posts()).toHaveLength(1);

    const console = within(dialog).getByRole('link', { name: /Open Google's terms page/ });
    // No signed-in email known here: the link is Google's own, unchanged, and no account sentence.
    expect(console.getAttribute('href')).toBe(GOOGLE_CLOUD_TERMS_URL);
    expect(within(dialog).queryByTestId('google-account-note')).toBeNull();
    expect(console.getAttribute('target')).toBe('_blank');
    fireEvent.click(console);
    // Focus and visibility both fire on the way back: one retry, not two.
    await comeBack();
    expect(api.posts()).toHaveLength(2);
    expect(api.posts()[1]!.body).toEqual(api.posts()[0]!.body);
    await settle(1600);
    expect(mockRouter.push).toHaveBeenCalledWith(`/projects/${CLOUD_TARGET_ID}`);
    await comeBack();
    expect(api.posts()).toHaveLength(2);
  });

  it('"I\'ve accepted them, continue" tries again; still refused, it says so', async () => {
    const api = stubApi({
      options: [options()], outcomes: [refusedForTerms, refusedForTerms, id => succeeded({ id })],
      apis: { refuse: serviceName => (NEEDS_BILLING.includes(serviceName) ? billingRefusal(serviceName) : null) },
    });
    const dialog = await openSetup();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Skip for now: create the project without billing' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create my project' }));
    await settle(1600);
    expect(within(dialog).queryByText(TERMS_AGAIN)).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: "I've accepted them, continue" }));
    // The step moves on at once: there is no button left for a second click.
    expect(within(dialog).queryByRole('button', { name: "I've accepted them, continue" })).toBeNull();
    await settle(1600);
    expect(api.posts()).toHaveLength(2);
    expect(within(dialog).getByText(TERMS_AGAIN)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: "I've accepted them, continue" }));
    await settle(1600);
    expect(api.posts()).toHaveLength(3);
    // Created without billing: the APIs that need it wait, said plainly, and the project is one click away.
    expect(within(dialog).getByText('Your project is ready')).toBeTruthy();
    expect(within(dialog).getByTestId('setup-billing-wait')).toBeTruthy();
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  it('"Create project" shows the plain message and a link to Google\'s terms page instead of "Google did not accept this project"', async () => {
    viewer = VIEWER;
    stubApi({ options: [options()], outcomes: [refusedForTerms] });
    renderWithRouter(<CreateProject />);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));
    await settle();
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Project name'), { target: { value: 'My shop' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));
    await settle();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create project' }));
    await settle(1600);
    const alert = within(dialog).getByRole('alert');
    expect(alert.textContent).toContain(TERMS_NOT_ACCEPTED_MESSAGE);
    expect(within(alert).getByRole('link', { name: /Open Google's terms page/ }).getAttribute('href')).toBe(`${GOOGLE_CLOUD_TERMS_URL}?${AS_VIEWER}`);
    expect(within(alert).getByTestId('google-account-note').textContent).toBe(ACCOUNT_NOTE);
  });
});

describe('the project', () => {
  it('a running creation is followed, never started again', async () => {
    const api = stubApi({ current: creation({ id: 'run-0' }) });
    const dialog = await openSetup();
    expect(within(dialog).getByText('Creating your project')).toBeTruthy();
    expect(api.optionReads()).toBe(0);
    expect(api.posts()).toEqual([]);
  });

  it('a taken ID: a new one is proposed, nothing is retried without a click', async () => {
    const taken = (id: string) => creation({ id, status: 'failed', project: 'not_created', error: { kind: 'id_taken', message: PROJECT_ID_TAKEN_MESSAGE, field: 'projectId' } });
    // The first six digits make the first ID, the next six the second.
    let draws = 0;
    vi.spyOn(Math, 'random').mockImplementation(() => (draws++ < 6 ? 0.42 : 0.71));
    const api = stubApi({ options: [options([account(A, 'Mine')])], outcomes: [taken] });
    const dialog = await openSetup();
    const first = within(dialog).getByTestId('setup-summary').textContent;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create my project' }));
    await settle(1600);
    expect(within(dialog).getByText(ID_TAKEN_NOTE)).toBeTruthy();
    const second = within(dialog).getByTestId('setup-summary').textContent;
    expect(second).toContain('soldeck-project-777777');
    expect(second).not.toBe(first);
    expect(api.posts()).toHaveLength(1);
  });

  it('"Edit details" opens the "Create project" form with what the setup chose', async () => {
    stubApi({ options: [options([account(A, 'My billing account')])] });
    renderWithRouter(<AccountProjects />);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: SETUP_BUTTON }));
    await settle();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Edit details' }));
    await settle();
    const form = screen.getByRole('dialog');
    expect(within(form).getByText('Create project', { selector: 'h2' })).toBeTruthy();
    expect((within(form).getByLabelText('Project name') as HTMLInputElement).value).toBe('Soldeck project');
    expect((within(form).getByLabelText('Project ID') as HTMLInputElement).value).toBe('soldeck-project-444444');
    const billing = within(form).getAllByRole('radio').find(radio => (radio as HTMLInputElement).value === A) as HTMLInputElement;
    expect(billing.checked).toBe(true);
    // The ID still follows the name, as in the form.
    fireEvent.change(within(form).getByLabelText('Project name'), { target: { value: 'My shop' } });
    expect((within(form).getByLabelText('Project ID') as HTMLInputElement).value).toBe('my-shop-444444');
  });
});

describe('the review findings', () => {
  const refusedFor = (kind: string, message: string, project: Creation['project'] = 'not_created') =>
    (id: string) => creation({ id, status: 'failed', project, error: { kind, message, field: kind.startsWith('id_') ? 'projectId' : null } });

  it('1. overlapping reads: one at a time; the summary and the request always name the same billing account', async () => {
    const api = stubApi({ options: [options(), { delay: 1_000, answer: options([account(A, 'Mine')]) }, options()] });
    const dialog = await openSetup();
    // Focus and visibility both fire on the way back: one read, not two.
    await comeBack();
    expect(api.optionReads()).toBe(2);
    await settle(1_000);
    const summary = within(dialog).getByTestId('setup-summary');
    expect(summary.textContent).toContain('Linked to Mine');
    // Back at Soldeck again: the summary is not a waiting step, so nothing is read and nothing changes.
    await comeBack();
    await settle(30_000);
    expect(api.optionReads()).toBe(2);
    expect(summary.textContent).toContain('Linked to Mine');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create my project' }));
    await settle();
    expect(api.posts()[0]!.body!.billingAccount).toBe(A);
  });

  it('1. a newer read wins: the answer of the read it replaced is dropped', async () => {
    const api = stubApi({ options: [options(), { delay: 3_000, answer: options([account(A, 'Late')]) }, options()] });
    const dialog = await openSetup();
    await comeBack();
    // "Check now" replaces the automatic read that is on its way.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Check now' }));
    await settle(3_000);
    expect(api.optionReads()).toBe(3);
    expect(within(dialog).getByText('Set up billing first')).toBeTruthy();
    expect(within(dialog).queryByTestId('setup-summary')).toBeNull();
  });

  it('P3. closing and reopening while loading: the late first answer does not pull the user to the summary', async () => {
    stubApi({ options: [{ delay: 2_000, answer: options([account(A, 'Mine')]) }, options()] });
    renderWithRouter(<FirstTimeSetup prominent onEditDetails={() => {}} />);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: SETUP_BUTTON }));
    await settle();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await settle();
    fireEvent.click(screen.getByRole('button', { name: SETUP_BUTTON }));
    await settle(2_000);
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Set up billing first')).toBeTruthy();
    expect(within(dialog).queryByTestId('setup-summary')).toBeNull();
  });

  it('P3. "Check now" waits only for a check the user asked for, not for the automatic ones', async () => {
    stubApi({ options: [options(), { delay: 3_000, answer: options() }] });
    const dialog = await openSetup();
    await settle(5_000);
    const check = within(dialog).getByRole('button', { name: 'Check now' }) as HTMLButtonElement;
    expect(check.disabled).toBe(false);
    fireEvent.click(check);
    expect((within(dialog).getByRole('button', { name: 'Checking…' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('7. a check that fails says so in the billing step', async () => {
    stubApi({ options: [options(), Response.json({ error: 'Google Cloud did not answer. Try again in a minute.' }, { status: 503 })] });
    const dialog = await openSetup();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Check now' }));
    await settle();
    expect(within(dialog).getByTestId('billing-check-error').textContent).toBe('Google Cloud did not answer. Try again in a minute.');
  });

  it('2. Soldeck does not know: says so, sends the user to the list of projects, and offers no plain retry', async () => {
    const lookForProjects = vi.fn();
    const api = stubApi({ options: [options()], outcomes: [refusedFor('unknown', 'Google did not answer for 30 minutes.', 'unknown')] });
    const dialog = await openSetup({ onLookForProjects: lookForProjects });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Skip for now: create the project without billing' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create my project' }));
    await settle(1_600);
    expect(within(dialog).getByText(UNKNOWN_TITLE)).toBeTruthy();
    expect(within(dialog).queryByText('The project was not created')).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Try again' })).toBeNull();
    lookForProjects.mockClear();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Check my projects' }));
    expect(lookForProjects).toHaveBeenCalledTimes(1);
    expect(api.posts()).toHaveLength(1);
  });

  it('2. the account\'s own project has the ID: no new ID is picked, the user checks the list', async () => {
    const api = stubApi({ options: [options()], outcomes: [refusedFor('id_owned', PROJECT_ID_OWNED_MESSAGE)] });
    const dialog = await openSetup();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Skip for now: create the project without billing' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create my project' }));
    await settle(1_600);
    expect(within(dialog).getByText(OWNED_TITLE)).toBeTruthy();
    expect(within(dialog).getByText(PROJECT_ID_OWNED_MESSAGE)).toBeTruthy();
    expect(within(dialog).queryByText(ID_TAKEN_NOTE)).toBeNull();
    expect(within(dialog).queryByRole('button', { name: /Create my project|Try again/ })).toBeNull();
    expect(api.posts()).toHaveLength(1);
  });

  it('2. the answer to "create" is lost: the creation is looked for and followed, never sent again', async () => {
    const api = stubApi({ options: [options()], post: 'lost', current: null });
    const dialog = await openSetup();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Skip for now: create the project without billing' }));
    // The answer is lost and the server shows no creation for it.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create my project' }));
    await settle();
    expect(within(dialog).getByText(UNKNOWN_TITLE)).toBeTruthy();
    expect(api.posts()).toHaveLength(1);
  });

  it('2. a lost answer for a creation the server has: followed to its end', async () => {
    let latest: Creation | null = null;
    stubApi({ options: [options()], post: 'lost', current: () => latest });
    const dialog = await openSetup();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Skip for now: create the project without billing' }));
    const projectId = within(dialog).getByTestId('setup-summary').querySelector('.font-mono')!.textContent!;
    const flaky = vi.mocked(fetch);
    const original = flaky.getMockImplementation()!;
    flaky.mockImplementation(async (input, init) => {
      const result = original(input, init);
      // The POST reached the server before the connection dropped.
      if (String(input) === '/api/account/project-creation' && init?.method === 'POST') latest = succeeded({ id: 'run-9', projectId });
      return result;
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create my project' }));
    await settle();
    expect(within(dialog).getByText('Your project is ready')).toBeTruthy();
  });

  it('7. lost track while following (404): Soldeck does not know, instead of waiting forever', async () => {
    stubApi({ options: [options()], gone: ['run-1'] });
    const dialog = await openSetup();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Skip for now: create the project without billing' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create my project' }));
    await settle(1_600);
    expect(within(dialog).getByText(UNKNOWN_TITLE)).toBeTruthy();
  });

  it('3. closed while creating: the result is not marked as seen, a line on the page shows it, and Show opens the terms step', async () => {
    stubApi({ options: [options()], outcomes: [refusedForTerms] });
    const dialog = await openSetup();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Skip for now: create the project without billing' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create my project' }));
    await settle();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await settle();
    expect(screen.getByTestId('setup-status').textContent).toContain('Creating project');
    await settle(1_600);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('setup-status').textContent).toContain('Terms of Service');
    // "Create project" still shows it after a reload until it was seen here.
    expect(window.localStorage.getItem('soldeck-project-creation-dismissed')).not.toBe('run-1');
    fireEvent.click(within(screen.getByTestId('setup-status')).getByRole('button', { name: 'Show' }));
    await settle();
    expect(within(screen.getByRole('dialog')).getByText("Accept Google Cloud's terms")).toBeTruthy();
    expect(window.localStorage.getItem('soldeck-project-creation-dismissed')).toBe('run-1');
    expect(screen.queryByTestId('setup-status')).toBeNull();
  });

  it('3. created while the window is closed: the list is read again at once, and the page stays put', async () => {
    const onCreated = vi.fn();
    stubApi({ options: [options()], outcomes: [id => succeeded({ id, billing: 'not_linked', billingReason: 'No permission.' })] });
    const dialog = await openSetup({ onCreated });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Skip for now: create the project without billing' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create my project' }));
    await settle();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await settle(1_600);
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(mockRouter.push).not.toHaveBeenCalled();
    expect(screen.getByTestId('setup-status').textContent).toContain('was created');
  });

  it('5. coming back from the same console tab tries again, 10 seconds apart, at most 5 times; then asks for Continue', async () => {
    const api = stubApi({ options: [options()], outcomes: Array.from({ length: 8 }, () => refusedForTerms) });
    const dialog = await openSetup();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Skip for now: create the project without billing' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create my project' }));
    await settle(1_600);
    fireEvent.click(within(dialog).getByRole('link', { name: /Open Google's terms page/ }));
    expect(within(dialog).getByTestId('terms-return').textContent).toBe(TERMS_RETURN_AUTO);
    await comeBack();
    await settle(1_600);
    expect(api.posts()).toHaveLength(2);
    // Back again at once: too soon.
    await comeBack();
    expect(api.posts()).toHaveLength(2);
    for (let attempt = 3; attempt <= RETURN_RETRY_MAX + 1; attempt++) {
      await settle(RETURN_RETRY_GAP_MS);
      await comeBack();
      await settle(1_600);
      expect(api.posts()).toHaveLength(attempt);
    }
    expect(within(dialog).getByTestId('terms-return').textContent).toBe(TERMS_RETURN_MANUAL);
    await settle(RETURN_RETRY_GAP_MS);
    await comeBack();
    expect(api.posts()).toHaveLength(RETURN_RETRY_MAX + 1);
  });

  it('6. a creation started after the page opened (another tab, "Create project") is followed when the setup opens', async () => {
    let current: Creation | null = null;
    const api = stubApi({ current: () => current });
    renderWithRouter(<FirstTimeSetup prominent onEditDetails={() => {}} />);
    await settle();
    current = creation({ id: 'run-elsewhere' });
    fireEvent.click(screen.getByRole('button', { name: SETUP_BUTTON }));
    await settle();
    expect(within(screen.getByRole('dialog')).getByText('Creating your project')).toBeTruthy();
    expect(api.optionReads()).toBe(0);
    expect(api.posts()).toEqual([]);
  });

  it('6. one started while the summary showed: followed instead of a second creation', async () => {
    let current: Creation | null = null;
    const api = stubApi({ options: [options()], current: () => current });
    const dialog = await openSetup();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Skip for now: create the project without billing' }));
    current = creation({ id: 'run-elsewhere' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create my project' }));
    await settle();
    expect(within(dialog).getByText('Creating your project')).toBeTruthy();
    expect(api.posts()).toEqual([]);
  });

  it('7. a waiting creation says why, and can be cancelled while Soldeck has not asked Google', async () => {
    const waitingRun = creation({ id: 'run-0', step: 'queued', cancellable: true, waiting: 'Your Google sign-in has ended. Sign in again to continue.' });
    const api = stubApi({ options: [options()], current: waitingRun });
    const dialog = await openSetup();
    expect(within(dialog).getByTestId('creation-waiting').textContent).toBe('Your Google sign-in has ended. Sign in again to continue.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel creation' }));
    await settle();
    expect(api.calls.some(call => call.method === 'DELETE')).toBe(true);
    // Back to the start of the setup, saying what happened.
    expect(within(dialog).getByText(/Nothing was created/)).toBeTruthy();
    expect(within(dialog).getByText('Set up billing first')).toBeTruthy();
    expect(api.posts()).toEqual([]);
  });

  it('8. a project the account already has (the free trial\'s "My First Project") is offered instead of a new one', async () => {
    const onUseProject = vi.fn(async () => {});
    const existing: SetupExistingProject[] = [{ projectId: 'my-first-project-1a2b3', displayName: 'My First Project' }];
    stubApi({ options: [options([account(A, 'Mine')])] });
    const dialog = await openSetup({ projects: existing, onUseProject });
    expect(within(dialog).getByTestId('setup-existing-projects').textContent).toContain('my-first-project-1a2b3');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Use My First Project' }));
    await settle();
    expect(onUseProject).toHaveBeenCalledWith('my-first-project-1a2b3', 'europe-west1');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('8. on the start page the setup reads the project list again when it opens and when billing appears', async () => {
    const api = stubApi({ options: [options(), options([account(A, 'Mine')])] });
    renderWithRouter(<AccountProjects />);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: SETUP_BUTTON }));
    await settle();
    expect(api.discoveryRefreshes()).toBe(1);
    await settle(5_000);
    expect(within(screen.getByRole('dialog')).getByTestId('setup-summary')).toBeTruthy();
    expect(api.discoveryRefreshes()).toBe(2);
  });
});

describe('turning on the APIs Soldeck needs', () => {
  it('the summary says the click also turns the APIs on, and that without billing Google refuses some (an expectation)', async () => {
    stubApi({ options: [options()] });
    const dialog = await openSetup();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Skip for now: create the project without billing' }));
    const summary = within(dialog).getByTestId('setup-summary');
    expect(within(summary).getByTestId('setup-apis-line').textContent).toBe(
      'Soldeck will also turn on the Google Cloud APIs it needs: Service Usage, Cloud Resource Manager, Cloud Storage, Cloud Run, Cloud SQL and Secret Manager.');
    expect(SETUP_APIS_LINE).toBe(within(summary).getByTestId('setup-apis-line').textContent);
    expect(within(summary).getByTestId('setup-apis-billing').textContent).toBe(SETUP_APIS_BILLING_LINE);
  });

  it('create → Google wants its terms on the first API → accept (as the signed-in account) → the APIs are turned on → the project opens', async () => {
    viewer = VIEWER;
    let termsAccepted = false;
    const api = stubApi({
      options: [options([account(A, 'My billing account')])],
      apis: { refuse: serviceName => (termsAccepted ? null : termsRefusal(serviceName)) },
    });
    const dialog = await openSetup();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create my project' }));
    await settle(1600);
    // The project was created; Google refused the first API, so nothing else was asked.
    expect(api.posts()).toHaveLength(1);
    expect(api.enables()).toEqual(['serviceusage.googleapis.com']);
    expect(within(dialog).getByText("Accept Google Cloud's terms")).toBeTruthy();
    expect(within(dialog).getByTestId('terms-text').textContent).toBe(TERMS_APIS_TEXT);
    const link = within(dialog).getByRole('link', { name: /Open Google's terms page/ });
    // The browser may be signed in to another Google account: the link names this one, and so does the sentence.
    expect(link.getAttribute('href')).toBe(`${TERMS_URL}?${AS_VIEWER}`);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(within(dialog).getByTestId('google-account-note').textContent).toBe(ACCOUNT_NOTE);

    termsAccepted = true;
    fireEvent.click(link);
    await comeBack();
    await settle();
    // Asked again from the API Google refused; the project is not created a second time.
    expect(api.posts()).toHaveLength(1);
    expect(api.enables()).toEqual(['serviceusage.googleapis.com', ...ALL_APIS]);
    expect(api.apisOn()).toEqual([...ALL_APIS].sort());
    expect(mockRouter.push).toHaveBeenCalledWith(`/projects/${CLOUD_TARGET_ID}`);
    // The project card is checked again, so it shows the APIs as on.
    expect(api.calls.some(call => call.url === `/api/cloud-targets/${CLOUD_TARGET_ID}` && call.method === 'POST')).toBe(true);
    await comeBack();
    expect(api.enables()).toHaveLength(ALL_APIS.length + 1);
  });

  it('no billing: the APIs that need none are turned on, the others wait for billing (not an error); "Turn them on now" asks only for those', async () => {
    const api = stubApi({ options: [options()], apis: { refuse: serviceName => (NEEDS_BILLING.includes(serviceName) ? billingRefusal(serviceName) : null) } });
    const dialog = await openSetup();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Skip for now: create the project without billing' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create my project' }));
    await settle(1600);
    // Google is asked for every API; the ones it refuses without billing wait for billing.
    expect(api.enables()).toEqual(ALL_APIS);
    expect(within(dialog).getByText('Your project is ready')).toBeTruthy();
    const lines = within(dialog).getByTestId('setup-apis').textContent;
    expect(lines).toContain('Cloud Storage turned on');
    expect(lines).toContain('Cloud Run waits for billing');
    const wait = within(dialog).getByTestId('setup-billing-wait');
    expect(wait.textContent).toContain('Cloud Run, Cloud SQL and Secret Manager turn on once the project has billing.');
    expect(within(wait).getByRole('link', { name: 'Open Cost & Billing' }).getAttribute('href')).toContain(`/projects/${CLOUD_TARGET_ID}`);
    expect(within(dialog).queryByText(APIS_FAILED_TEXT)).toBeNull();
    expect(within(dialog).queryByTestId('free-trial-ready-note')).toBeNull();
    expect(mockRouter.push).not.toHaveBeenCalled();
    expect(within(dialog).getByRole('link', { name: 'Open project' }).getAttribute('href')).toBe(`/projects/${CLOUD_TARGET_ID}`);

    // Again: the APIs already on are skipped; Google still wants billing for the others.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Turn them on now' }));
    await settle();
    expect(api.enables().slice(ALL_APIS.length)).toEqual(NEEDS_BILLING);
    expect(within(dialog).getByTestId('setup-billing-wait')).toBeTruthy();
    expect(api.posts()).toHaveLength(1);
  });

  it('another refusal: said with Google\'s reason; the other APIs are still turned on', async () => {
    stubApi({
      options: [options([account(A, 'Mine')])],
      apis: { refuse: serviceName => (serviceName === 'sqladmin.googleapis.com'
        ? Response.json({ error: "Your Google account doesn't have serviceusage.services.enable.", code: 'permission_denied' }, { status: 403 }) : null) },
    });
    const dialog = await openSetup();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create my project' }));
    await settle(1600);
    const lines = within(dialog).getByTestId('setup-apis').textContent;
    expect(lines).toContain('Cloud SQL not turned on');
    expect(lines).toContain("Your Google account doesn't have serviceusage.services.enable.");
    expect(lines).toContain('Secret Manager turned on');
    const trialReady = within(dialog).getByTestId('free-trial-ready-note');
    expect(trialReady.textContent).toContain(FREE_TRIAL_CONDITIONAL_TEXT);
    expect(within(trialReady).getByRole('link', { name: /Google's free trial details/ }).getAttribute('href')).toBe(GOOGLE_CLOUD_FREE_TRIAL_DOCS_URL);
    expect(within(dialog).getByText(APIS_FAILED_TEXT)).toBeTruthy();
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  it('"Use" an existing project: added, nothing turned on; the APIs that are off are listed and turned on only on "Turn them on"', async () => {
    const existing: SetupExistingProject[] = [{ projectId: 'my-first-project-1a2b3', displayName: 'My First Project' }];
    const api = stubApi({ options: [options([account(A, 'Mine')])], apis: { on: ['serviceusage.googleapis.com', 'storage.googleapis.com'] } });
    const dialog = await openSetup({ projects: existing, onUseProject: async () => CLOUD_TARGET_ID });
    // What "Use" does is said next to it.
    expect(within(dialog).getByTestId('setup-existing-projects').textContent).toContain(FOUND_PROJECTS_TEXT);
    expect(FOUND_PROJECTS_TEXT).toContain('turns them on only if you ask');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Use My First Project' }));
    await settle();
    expect(api.enables()).toEqual([]);
    const offer = within(dialog).getByTestId('setup-apis-offer');
    expect(offer.textContent).toContain('APIs that are off in My First Project: Cloud Resource Manager, Cloud Run, Cloud SQL and Secret Manager.');
    expect(within(dialog).getByText('My First Project was added to Soldeck')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Turn them on' }));
    await settle();
    expect(api.enables()).toEqual(['cloudresourcemanager.googleapis.com', ...NEEDS_BILLING]);
    expect(api.posts()).toHaveLength(0);
    expect(mockRouter.push).toHaveBeenCalledWith(`/projects/${CLOUD_TARGET_ID}`);
  });

  it('"Use" then "Not now": nothing is turned on, the window closes, and the project stays added', async () => {
    const existing: SetupExistingProject[] = [{ projectId: 'prod-1', displayName: 'prod' }];
    const api = stubApi({ options: [options()], apis: { on: [] } });
    const onUseProject = vi.fn(async () => CLOUD_TARGET_ID);
    const dialog = await openSetup({ projects: existing, onUseProject });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Use prod' }));
    await settle();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Not now' }));
    await settle(5_000);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.enables()).toEqual([]);
    expect(onUseProject).toHaveBeenCalledTimes(1);
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  it('"Use" a project where the account may not turn APIs on: no offer to turn them on, said why', async () => {
    const existing: SetupExistingProject[] = [{ projectId: 'prod-1', displayName: 'prod' }];
    const readOnly = summarizeProjectAccess('prod-1', ['resourcemanager.projects.get', 'serviceusage.services.list'], 'you@example.com');
    const api = stubApi({ options: [options()], apis: { on: [] }, access: readOnly });
    const dialog = await openSetup({ projects: existing, onUseProject: async () => CLOUD_TARGET_ID });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Use prod' }));
    await settle();
    expect(within(dialog).getByTestId('setup-apis-denied').textContent).toContain("Your Google account doesn't have serviceusage.services.enable in prod.");
    expect(within(dialog).queryByRole('button', { name: 'Turn them on' })).toBeNull();
    expect(within(dialog).getByRole('link', { name: 'Open project' }).getAttribute('href')).toBe(`/projects/${CLOUD_TARGET_ID}`);
    expect(api.enables()).toEqual([]);
  });

  it('closed while the APIs are turned on: a line on the page says so, then the terms, and Show opens the terms step', async () => {
    const api = stubApi({ options: [options([account(A, 'Mine')])], apis: { refuse: termsRefusal } });
    const dialog = await openSetup();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create my project' }));
    await settle();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await settle(1600);
    expect(screen.getByTestId('setup-status').textContent).toContain('Google wants its terms accepted before Soldeck can turn on APIs in Soldeck project.');
    fireEvent.click(within(screen.getByTestId('setup-status')).getByRole('button', { name: 'Show' }));
    await settle();
    expect(within(screen.getByRole('dialog')).getByTestId('terms-text').textContent).toBe(TERMS_APIS_TEXT);
    // Opening it showed the step as it was: nothing was asked again.
    expect(api.enables()).toEqual(['serviceusage.googleapis.com']);
    expect(api.posts()).toHaveLength(1);
  });
});

describe('the second review of the APIs step', () => {
  const unconfirmed = (serviceName: string) => Response.json({ status: 'unknown', serviceName, correlationId: 'c-1' }, { status: 503 });
  const mapsTerms = (serviceName: string) => Response.json({
    error: 'Google needs you to accept its "maps" terms once before APIs can be turned on. Open Google\'s terms page (https://console.developers.google.com/terms/maps), accept them, then try again.',
    code: 'terms_not_accepted', details: { serviceName, termsUrl: 'https://console.developers.google.com/terms/maps', tosId: 'maps' },
  }, { status: 400 });

  async function createWith(apis: ApisScript, more: Parameters<typeof stubApi>[0] = {}) {
    const api = stubApi({ options: [options([account(A, 'Mine')])], apis, ...more });
    const dialog = await openSetup();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create my project' }));
    await settle(1600);
    return { api, dialog };
  }

  it('3. Google did not confirm: read again, "did not confirm" (not "did not turn on every API"), and one it did turn on shows as on', async () => {
    const { api, dialog } = await createWith({
      refuse: serviceName => (serviceName === 'sqladmin.googleapis.com' ? unconfirmed(serviceName) : null),
      onButUnconfirmed: ['run.googleapis.com'],
    });
    const lines = within(dialog).getByTestId('setup-apis').textContent;
    expect(lines).toContain('Cloud SQL: Google did not confirm it is on');
    expect(lines).toContain('Cloud Run turned on');
    expect(lines).not.toContain('still turning it on');
    expect(within(dialog).getByTestId('setup-apis-unconfirmed').textContent).toBe(APIS_UNCONFIRMED_TEXT);
    expect(within(dialog).queryByText(APIS_FAILED_TEXT)).toBeNull();
    // The list was read twice: before asking, and once more before the end.
    expect(api.calls.filter(call => call.url === `/api/cloud-targets/${CLOUD_TARGET_ID}/apis`)).toHaveLength(2);
    expect(within(dialog).getByRole('button', { name: 'Turn them on now' })).toBeTruthy();
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  it('10. a protected environment\'s confirmation: "needs your confirmation" with the APIs tab, not a Google failure, and not asked again', async () => {
    const { api, dialog } = await createWith({
      refuse: () => Response.json({
        error: 'Confirm to continue.', code: 'confirmation_required',
        warnings: [{ code: 'protected_environment', message: 'This project runs a Protected Environment.' }],
      }, { status: 409 }),
    });
    expect(api.enables()).toEqual(['serviceusage.googleapis.com']);
    expect(within(dialog).getByTestId('setup-apis').textContent).toContain('Secret Manager waits for your confirmation');
    const confirm = within(dialog).getByTestId('setup-apis-confirm');
    expect(confirm.textContent).toContain(APIS_CONFIRM_TEXT);
    expect(within(confirm).getByRole('link', { name: 'Open the APIs tab' }).getAttribute('href')).toBe(`/projects/${CLOUD_TARGET_ID}?tab=apis`);
    expect(within(dialog).queryByText(APIS_FAILED_TEXT)).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Turn them on now' })).toBeNull();
  });

  it('2. the creating step says to keep the page open (the APIs are turned on from it)', async () => {
    stubApi({ options: [options([account(A, 'Mine')])] });
    const dialog = await openSetup();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create my project' }));
    await settle();
    expect(within(dialog).getByTestId('creation-running-note').textContent).toContain(KEEP_OPEN_TEXT);
    expect(within(dialog).getByTestId('creation-running-note').textContent).not.toContain('close this window or the browser');
  });

  it('2. reloaded after the creation finished: its end, with "Turn on the APIs Soldeck needs"; no new summary, no redirect', async () => {
    const api = stubApi({ current: succeeded({ id: 'run-before-reload', billing: 'linked' }) });
    const dialog = await openSetup();
    expect(within(dialog).getByText('Your project is ready')).toBeTruthy();
    expect(within(dialog).getByTestId('setup-apis-not-on').textContent).toBe(NOT_TURNED_ON_TEXT);
    expect(within(dialog).queryByTestId('setup-summary')).toBeNull();
    expect(api.optionReads()).toBe(0);
    expect(mockRouter.push).not.toHaveBeenCalled();
    expect(api.enables()).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Turn on the APIs Soldeck needs' }));
    await settle();
    expect(api.enables()).toEqual(ALL_APIS);
    expect(mockRouter.push).toHaveBeenCalledWith(`/projects/${CLOUD_TARGET_ID}`);
  });

  it('2. reopened while a creation with billing runs (reload): followed to its end without skipping the APIs button', async () => {
    const id = 'run-elsewhere';
    let current: Creation = creation({ id, billing: 'pending', billingAccount: A });
    const api = stubApi({ current: () => current });
    const dialog = await openSetup();
    expect(within(dialog).getByText('Creating your project')).toBeTruthy();
    current = succeeded({ id, billing: 'linked' });
    await settle(1600);
    expect(within(dialog).getByText('Your project is ready')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Turn on the APIs Soldeck needs' })).toBeTruthy();
    expect(mockRouter.push).not.toHaveBeenCalled();
    expect(api.enables()).toEqual([]);
  });

  it('2. a finished creation already shown is not shown again: opening starts over', async () => {
    window.localStorage.setItem('soldeck-project-creation-dismissed', 'run-seen');
    stubApi({ current: succeeded({ id: 'run-seen' }), options: [options()] });
    const dialog = await openSetup();
    expect(within(dialog).getByText('Set up billing first')).toBeTruthy();
  });

  it('6. unmounted mid-way (browser Back): no API asked after it, and no late redirect', async () => {
    const api = stubApi({ options: [options([account(A, 'Mine')])], apis: { delay: 1_000 } });
    const dialog = await openSetup();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create my project' }));
    await settle(1_600);
    await settle(1_000);
    const asked = api.enables().length;
    expect(asked).toBeGreaterThan(0);
    expect(asked).toBeLessThan(ALL_APIS.length);
    cleanup();
    await settle(20_000);
    expect(api.enables()).toHaveLength(asked);
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  it('5. stopped at the terms on the APIs: says the project was created, offers Open project, and the page line stays after it was seen', async () => {
    const { api, dialog } = await createWith({ refuse: termsRefusal });
    expect(within(dialog).getByTestId('terms-project').textContent).toContain('Your project “Soldeck project” was created.');
    expect(within(dialog).getByRole('link', { name: 'Open project' }).getAttribute('href')).toBe(`/projects/${CLOUD_TARGET_ID}`);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await settle();
    expect(screen.getByTestId('setup-status').textContent).toContain('Google wants its terms accepted');
    // Reopened: back on the terms step, nothing asked again by opening it.
    fireEvent.click(screen.getByRole('button', { name: SETUP_BUTTON }));
    await settle();
    expect(within(screen.getByRole('dialog')).getByTestId('terms-text').textContent).toBe(TERMS_APIS_TEXT);
    expect(api.enables()).toEqual(['serviceusage.googleapis.com']);
    expect(api.posts()).toHaveLength(1);
  });

  it('4. other terms (maps): the step\'s title and text name them and link their page', async () => {
    const { dialog } = await createWith({ refuse: mapsTerms });
    expect(within(dialog).getByText('Accept Google\'s "maps" terms')).toBeTruthy();
    expect(within(dialog).getByTestId('terms-text').textContent).toContain('its "maps" terms');
    expect(within(dialog).getByTestId('terms-text').textContent).not.toContain('Google Cloud Terms');
    expect(within(dialog).getByRole('link', { name: /Open Google's terms page/ }).getAttribute('href')).toBe('https://console.developers.google.com/terms/maps');
  });
});
