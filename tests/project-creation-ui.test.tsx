// @vitest-environment jsdom
/**
 * The Create project dialog follows a creation that Soldeck's worker carries: waiting for the worker,
 * waiting for Google, the outcome Soldeck does not know, and a page opened again after the browser
 * was closed. (The form itself is covered by create-project-ui.test.tsx.)
 */
import type { ReactElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AppRouterContext, type AppRouterInstance,
} from '../apps/web/node_modules/next/dist/shared/lib/app-router-context.shared-runtime';
import {
  CreateProject, type Creation, type CreationOptions,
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
