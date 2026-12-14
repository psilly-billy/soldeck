// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import {
  ProjectAccessProvider, resetProjectAccessCache, useProjectAccess, type ProjectAccessState, type ProjectAccessTarget,
} from '../apps/web/src/components/project-access';
import { GatedButton } from '../apps/web/src/components/ui/gated-button';
import { gateReason } from '../apps/web/src/lib/gates';
import { summarizeProjectAccess } from '../packages/core/src/gcp-permissions';

const TARGET = '11111111-1111-4111-8111-111111111111';

function answer(granted: string[], error?: string) {
  const access = summarizeProjectAccess('shop-prod', granted, 'you@example.com');
  return { project: { cloudTargetId: TARGET, projectId: 'shop-prod', name: 'Shop' }, access: error ? { ...access, error } : access };
}

let latest: ProjectAccessState | null = null;
function Probe({ target, permission = 'run.services.update' }: { target?: ProjectAccessTarget; permission?: string }) {
  const state = useProjectAccess(target);
  latest = state;
  return <GatedButton reason={state.gate(permission)}>Deploy</GatedButton>;
}

afterEach(() => {
  cleanup();
  resetProjectAccessCache();
  vi.unstubAllGlobals();
  latest = null;
});

test('gates on the GCP permission, with a neutral reason while checking', async () => {
  let resolve: (response: Response) => void = () => undefined;
  const fetchMock = vi.fn((_url: string) => new Promise<Response>(done => { resolve = done; }));
  vi.stubGlobal('fetch', fetchMock);
  render(<ProjectAccessProvider cloudTargetId={TARGET}><Probe /><Probe permission="run.services.list" /></ProjectAccessProvider>);

  const buttons = await screen.findAllByRole('button', { name: 'Deploy' });
  expect(buttons[0]!.closest('[title]')?.getAttribute('title')).toBe('Checking what your Google account can do…');
  // One request for every component on the page.
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0]![0]).toBe(`/api/cloud-targets/${TARGET}/access`);

  await act(async () => resolve(Response.json(answer(['run.services.list']))));
  await waitFor(() => expect(latest?.loading).toBe(false));
  const [deploy, list] = screen.getAllByRole('button', { name: 'Deploy' });
  expect(deploy!.closest('[title]')?.getAttribute('title')).toBe("Your Google account doesn't have run.services.update in Shop.");
  expect(list!.closest('[data-gated]')).toBeNull();
  expect(latest?.project).toBe('Shop');
});

test('a project name passed in wins, and refresh asks Google again', async () => {
  const fetchMock = vi.fn(async (url: string) => Response.json(answer(url.includes('refresh=1') ? ['run.services.update'] : [])));
  vi.stubGlobal('fetch', fetchMock);
  render(<Probe target={{ cloudTargetId: TARGET, project: 'Shop (production)' }} />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Deploy' }).closest('[title]')?.getAttribute('title'))
    .toBe("Your Google account doesn't have run.services.update in Shop (production)."));
  await act(async () => latest!.refresh());
  expect(fetchMock.mock.calls.at(-1)![0]).toBe(`/api/cloud-targets/${TARGET}/access?refresh=1`);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Deploy' }).closest('[data-gated]')).toBeNull());
});

test('an answer without the project names it "this project" instead of crashing', async () => {
  const { access } = answer([]);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ access })));
  render(<ProjectAccessProvider cloudTargetId={TARGET}><Probe /></ProjectAccessProvider>);
  await waitFor(() => expect(latest?.loading).toBe(false));
  expect(latest?.project).toBe('this project');
  expect(screen.getByRole('button', { name: 'Deploy' }).closest('[title]')?.getAttribute('title'))
    .toBe("Your Google account doesn't have run.services.update in this project.");
});

test('nothing is gated when Google could not be asked, the request failed, or there is no project', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(answer([], 'Google Cloud could not be reached.'))));
  render(<Probe target={{ cloudTargetId: TARGET }} />);
  await waitFor(() => expect(latest?.access?.error).toBe('Google Cloud could not be reached.'));
  expect(screen.getByRole('button', { name: 'Deploy' }).closest('[data-gated]')).toBeNull();
  cleanup();
  resetProjectAccessCache();

  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Server error.' }, { status: 500 })));
  render(<Probe target={{ cloudTargetId: TARGET }} />);
  await waitFor(() => expect(latest?.error).toBe('Server error.'));
  expect(screen.getByRole('button', { name: 'Deploy' }).closest('[data-gated]')).toBeNull();
  cleanup();

  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  render(<Probe />);
  expect(screen.getByRole('button', { name: 'Deploy' }).closest('[data-gated]')).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
});

test('gateReason has no role-based reasons: only disconnected, a missing permission, or loading', () => {
  expect(gateReason({ action: 'delete this bucket' })).toBeNull();
  expect(gateReason({ action: 'deploy', disconnected: true })).toBe('Reconnect this GCP project from Projects to deploy.');
  expect(gateReason({ access: summarizeProjectAccess('p', [], 'a'), permission: 'storage.buckets.delete', project: 'Shop' }))
    .toBe("Your Google account doesn't have storage.buckets.delete in Shop.");
  expect(gateReason({ access: summarizeProjectAccess('p', [], 'a'), permission: ['run.jobs.run', 'run.jobs.update'], project: 'Shop' }))
    .toBe("Your Google account doesn't have run.jobs.run, run.jobs.update in Shop.");
  expect(gateReason({ access: null, permission: 'x', project: 'Shop', loading: true })).toBe('Checking what your Google account can do…');
  expect(gateReason({ access: { granted: [], error: 'offline' }, permission: 'x', project: 'Shop' })).toBeNull();
  expect(gateReason({ access: summarizeProjectAccess('p', [], 'a'), project: 'Shop' })).toBeNull();
});

test('an answer that arrives after the cache was reset is dropped, so the next test asks again', async () => {
  let resolveFirst: (response: Response) => void = () => undefined;
  const fetchMock = vi.fn((_url: string) => new Promise<Response>(done => { resolveFirst = done; }));
  vi.stubGlobal('fetch', fetchMock);
  const { unmount } = render(<Probe target={{ cloudTargetId: TARGET }} />);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  unmount();

  // Reset (the next test starts) while the first request is still on its way; then it answers.
  resetProjectAccessCache();
  await act(async () => resolveFirst(Response.json(answer(['run.services.update']))));

  // The old answer did not fill the cache: the next page sends its own request.
  render(<Probe target={{ cloudTargetId: TARGET }} />);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(latest?.loading).toBe(true);
});
