// @vitest-environment jsdom
/**
 * The two pieces of page that end a stuck state with one action:
 * - Settings, "Projects you can no longer reach": the IDs of projects this account reached before, a
 *   count only for records no account ever reached, and a disconnect by the typed project ID. What
 *   happened stays on screen after the last one is gone.
 * - A project without an environment: the page writes nothing, and a button creates the default environment.
 */
import type { ReactElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AppRouterContext, type AppRouterInstance,
} from '../apps/web/node_modules/next/dist/shared/lib/app-router-context.shared-runtime';
import { UnreachableProjects } from '../apps/web/src/components/unreachable-projects';
import { ProjectWithoutEnvironment } from '../apps/web/src/components/project-without-environment';

const mockRouter: AppRouterInstance = {
  back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), bfcacheId: 'test-bfcache',
};

function renderWithRouter(ui: ReactElement) {
  return render(<AppRouterContext.Provider value={mockRouter}>{ui}</AppRouterContext.Provider>);
}

interface Call { url: string; method: string; body?: unknown }
function stubFetch(handler: (call: Call) => Response) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      url: String(input), method: init?.method ?? 'GET',
      ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) } : {}),
    };
    calls.push(call);
    return handler(call);
  }));
  return calls;
}

beforeEach(() => { vi.clearAllMocks(); });
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Projects you can no longer reach', () => {
  it('lists the IDs this account reached before, counts the others, and disconnects one by the project ID typed', async () => {
    const calls = stubFetch(() => Response.json({ outcome: 'disconnected', message: 'Disconnected. Soldeck no longer manages that project. Nothing changed in Google Cloud.' }));
    renderWithRouter(<UnreachableProjects projectIds={['example-lost-0001']} neverReached={1} />);
    expect(screen.getByRole('heading', { name: /Projects you can no longer reach \(2\)/ })).toBeTruthy();
    const panel = screen.getByTestId('unreachable-projects');
    expect(panel.textContent).toContain('Soldeck stores 2 projects that Google Cloud no longer shows to your account.');
    expect(panel.textContent).toContain('Nothing changes in Google Cloud');
    expect(screen.getByTestId('unreachable-project-ids').textContent).toBe('example-lost-0001');
    expect(screen.getByTestId('unreachable-never-reached').textContent).toMatch(/^One was added by an older Soldeck without access.*does not show its project ID/);

    const input = screen.getByLabelText('Project ID');
    fireEvent.change(input, { target: { value: 'Not An ID' } });
    await act(async () => { fireEvent.submit(input.closest('form')!); });
    expect(screen.getByRole('alert').textContent).toMatch(/Type a Google Cloud project ID/);
    expect(calls).toEqual([]);

    fireEvent.change(input, { target: { value: ' example-lost-0001 ' } });
    await act(async () => { fireEvent.submit(input.closest('form')!); });
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('example-lost-0001: Disconnected. Soldeck no longer manages that project. Nothing changed in Google Cloud.'));
    expect(calls).toEqual([{ url: '/api/cloud-targets/unreachable/disconnect', method: 'POST', body: { projectId: 'example-lost-0001' } }]);
    expect(mockRouter.refresh).toHaveBeenCalled();
  });

  it('keeps saying what happened after the last one is gone and the page sends none', async () => {
    stubFetch(() => Response.json({ outcome: 'removed_from_your_list', message: 'Removed from your list. Another Google account that uses this Soldeck can still reach the project, so Soldeck keeps managing it for that account. Nothing changed in Google Cloud.' }));
    const view = renderWithRouter(<UnreachableProjects projectIds={['example-shared-0003']} neverReached={0} />);
    const input = screen.getByLabelText('Project ID');
    fireEvent.change(input, { target: { value: 'example-shared-0003' } });
    await act(async () => { fireEvent.submit(input.closest('form')!); });
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Removed from your list/));
    // router.refresh() renders the page again: no project left.
    view.rerender(<AppRouterContext.Provider value={mockRouter}><UnreachableProjects projectIds={[]} neverReached={0} /></AppRouterContext.Provider>);
    expect(screen.getByRole('status').textContent).toMatch(/^example-shared-0003: Removed from your list/);
    expect(screen.queryByLabelText('Project ID')).toBeNull();
  });

  it('shows nothing when there is nothing to show', () => {
    renderWithRouter(<UnreachableProjects projectIds={[]} neverReached={0} />);
    expect(screen.queryByTestId('unreachable-projects')).toBeNull();
  });

  it("shows the server's sentence when the ID names none of them", async () => {
    stubFetch(() => Response.json({
      error: 'None of the projects you can no longer reach has this project ID. Check the spelling and try again.',
      code: 'unreachable_project_not_found',
    }, { status: 404 }));
    renderWithRouter(<UnreachableProjects projectIds={[]} neverReached={1} />);
    expect(screen.queryByTestId('unreachable-project-ids')).toBeNull();
    const input = screen.getByLabelText('Project ID');
    fireEvent.change(input, { target: { value: 'example-typo-0001' } });
    await act(async () => { fireEvent.submit(input.closest('form')!); });
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/None of the projects you can no longer reach/));
  });
});

describe('A project without an environment', () => {
  const TARGET = '11111111-2222-4333-8444-555555555555';

  it('creates the default environment on click, then opens it', async () => {
    const calls = stubFetch(() => Response.json({ id: 'env-new' }, { status: 201 }));
    renderWithRouter(<ProjectWithoutEnvironment cloudTargetId={TARGET} projectName="Shop" query={{ tab: 'activity' }} />);
    expect(calls).toEqual([]);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Create the default environment' })); });
    expect(calls).toEqual([{
      url: `/api/cloud-targets/${TARGET}/environments`, method: 'POST',
      body: { name: 'default', protectionTier: 'standard', reviewChanges: true },
    }]);
    expect(mockRouter.push).toHaveBeenCalledWith(`/projects/${TARGET}/environments/env-new?tab=activity`);
  });

  it('uses another name when "default" is taken', async () => {
    let first = true;
    const calls = stubFetch(() => {
      if (first) {
        first = false;
        return Response.json({ error: 'An Environment with this name already exists in this Application.' }, { status: 409 });
      }
      return Response.json({ id: 'env-2' }, { status: 201 });
    });
    renderWithRouter(<ProjectWithoutEnvironment cloudTargetId={TARGET} projectName="Shop" />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Create the default environment' })); });
    expect(calls.map(call => (call.body as { name: string }).name)).toEqual(['default', 'default-11111111']);
    expect(mockRouter.push).toHaveBeenCalledWith(`/projects/${TARGET}/environments/env-2`);
  });
});
