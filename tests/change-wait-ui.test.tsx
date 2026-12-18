// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { ChangeWaitHost, WaitingForChangeNotice } from '../apps/web/src/components/change-wait';
import { OverrideDialogHost } from '../apps/web/src/components/override-dialog';
import { errorMessage, isOverrideCancelled, sendJson, sendWithOverrides } from '../apps/web/src/lib/api';
import { fetchWhenFree, isWaitingStopped, WaitingStoppedError } from '../apps/web/src/lib/change-queue';
import { OverrideRequiredError } from '../packages/core/src/overrides';
import type { WaitingForChangeBody } from '../packages/core/src/waiting-for-change';

let pathname = '/projects/example';
vi.mock('next/navigation', () => ({ usePathname: () => pathname }));
vi.mock('../apps/web/node_modules/next/navigation.js', () => ({ usePathname: () => pathname }));

const href = '/projects/11111111-1111-4111-8111-111111111111/environments/22222222-2222-4222-8222-222222222222?tab=activity';
const waiting: WaitingForChangeBody = {
  error: 'Waiting for the change that adds the database orders-db to finish in Shop.',
  code: 'waiting_for_change', retryAfterSeconds: 0.05, projectName: 'Shop',
  waitingFor: { kind: 'change', id: 'c1', label: 'the change that adds the database orders-db', href, projectName: 'Shop' },
};
const busy = () => Response.json(waiting, { status: 409 });

/** A fetch that answers `waiting_for_change` until `free()` is called, then `answer`. */
function queuedFetch(answer: () => Response) {
  let open = false;
  const bodies: unknown[] = [];
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    bodies.push(init?.body ? JSON.parse(String(init.body)) : null);
    return open ? answer() : busy();
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, bodies, free: () => { open = true; } };
}

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.unstubAllGlobals();
  pathname = '/projects/example';
});

test('the notice says what the action waits for, links to it and is announced', () => {
  render(<WaitingForChangeNotice waiting={waiting} />);
  const status = screen.getByRole('status');
  expect(status.textContent).toBe('Waiting for the change that adds the database orders-db (opens in a new tab) to finish in Shop.');
  const link = within(status).getByRole('link', { name: /the change that adds the database orders-db/ });
  expect(link.getAttribute('href')).toBe(href);
  expect(link.getAttribute('target')).toBe('_blank');
});

test('without a known change it says "another change", with no link', () => {
  render(<WaitingForChangeNotice waiting={{ ...waiting, waitingFor: null }} />);
  const status = screen.getByRole('status');
  expect(status.textContent).toBe('Waiting for another change to finish in Shop.');
  expect(within(status).queryByRole('link')).toBeNull();
});

test('without a mounted notice the 409 is returned as is, with the full sentence', async () => {
  const { fetchMock } = queuedFetch(() => Response.json({ ok: true }));
  const error = await sendJson('/api/x', { a: 1 }).then(() => null, failure => failure as Error);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(errorMessage(error, 'fallback')).toBe(waiting.error);
});

test('shows the sentence, keeps sending the same request, and carries on by itself when the change is done', async () => {
  vi.useFakeTimers();
  render(<ChangeWaitHost />);
  const { fetchMock, bodies, free } = queuedFetch(() => Response.json({ status: 'succeeded' }));
  let result: Promise<unknown> | null = null;
  act(() => { result = sendJson('/api/cloud-targets/t/iam/members', { requestId: 'r1', member: 'user:ana@example.com' }); });
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });

  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByText('Waiting for another change')).toBeTruthy();
  expect(within(dialog).getByRole('status').textContent).toContain('Waiting for the change that adds the database orders-db');
  expect(within(dialog).getByRole('link', { name: /orders-db/ }).getAttribute('href')).toBe(href);
  expect(within(dialog).getByText(/Nothing has been changed yet/)).toBeTruthy();
  const stop = within(dialog).getByRole('button', { name: 'Stop waiting' });
  await act(async () => { await vi.advanceTimersByTimeAsync(20); });
  expect(document.activeElement).toBe(stop);

  // It retries on its own while the dialog stays open.
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(3);
  free();
  await act(async () => { await vi.advanceTimersByTimeAsync(50); });
  await expect(result).resolves.toEqual({ status: 'succeeded' });
  expect(screen.queryByRole('dialog')).toBeNull();
  // Every attempt was the same request (same request id).
  expect(new Set(bodies.map(body => JSON.stringify(body))).size).toBe(1);
  const calls = fetchMock.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(fetchMock).toHaveBeenCalledTimes(calls);
});

test('Stop waiting stops the retries; callers treat it like Cancel', async () => {
  vi.useFakeTimers();
  render(<ChangeWaitHost />);
  const { fetchMock } = queuedFetch(() => Response.json({ ok: true }));
  let result: Promise<unknown> | null = null;
  act(() => { result = sendWithOverrides('/api/x', { a: 1 }); });
  const settled = result!.then(() => null, failure => failure as unknown);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  const dialog = screen.getByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Stop waiting' }));
  const error = await settled;
  expect(error).toBeInstanceOf(WaitingStoppedError);
  expect(isWaitingStopped(error)).toBe(true);
  expect(isOverrideCancelled(error)).toBe(true);
  expect((error as Error).message).toBe('Stopped waiting. Nothing was changed.');
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(screen.queryByRole('dialog')).toBeNull();
  const calls = fetchMock.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  expect(fetchMock).toHaveBeenCalledTimes(calls);
});

test('Escape stops waiting', async () => {
  render(<ChangeWaitHost />);
  queuedFetch(() => Response.json({ ok: true }));
  let first: Promise<unknown> | null = null;
  act(() => { first = fetchWhenFree('/api/x', { method: 'POST' }); });
  fireEvent.keyDown(await screen.findByRole('dialog'), { key: 'Escape' });
  await expect(first).rejects.toBeInstanceOf(WaitingStoppedError);
});

test('leaving the page stops waiting: an action never happens after its page is gone', async () => {
  vi.useFakeTimers();
  const { rerender } = render(<ChangeWaitHost />);
  const { fetchMock } = queuedFetch(() => Response.json({ ok: true }));
  let second: Promise<unknown> | null = null;
  act(() => { second = fetchWhenFree('/api/x', { method: 'POST' }); });
  const rejected = expect(second).rejects.toBeInstanceOf(WaitingStoppedError);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  screen.getByRole('dialog');
  pathname = '/activity';
  rerender(<ChangeWaitHost />);
  await rejected;
  const calls = fetchMock.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  expect(fetchMock).toHaveBeenCalledTimes(calls);
});

test('the caller\'s abort signal stops the wait as an abort', async () => {
  render(<ChangeWaitHost />);
  queuedFetch(() => Response.json({ ok: true }));
  const controller = new AbortController();
  let result: Promise<unknown> | null = null;
  act(() => { result = fetchWhenFree('/api/x', { method: 'POST', signal: controller.signal }); });
  await screen.findByRole('dialog');
  act(() => controller.abort());
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

test('an "Are you sure?" that comes after the wait is still asked, and its answer is sent', async () => {
  render(<><OverrideDialogHost /><ChangeWaitHost /></>);
  let open = false;
  const bodies: Array<Record<string, unknown>> = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    if (!open) return busy();
    return body.confirmOverrides
      ? Response.json({ status: 'succeeded' })
      : Response.json(new OverrideRequiredError([{ code: 'basic_role', message: 'Owner is a basic role.' }]).toBody(), { status: 409 });
  }));
  let result: Promise<unknown> | null = null;
  act(() => { result = sendWithOverrides('/api/x', { requestId: 'r1' }); });
  expect(within(await screen.findByRole('dialog')).getByText('Waiting for another change')).toBeTruthy();
  open = true;
  const confirm = await screen.findByText('Are you sure?');
  expect(confirm).toBeTruthy();
  expect(screen.getByText('Owner is a basic role.')).toBeTruthy();
  // Nothing was sent as confirmed before the user answered.
  expect(bodies.some(body => body.confirmOverrides)).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Continue anyway' }));
  await expect(result).resolves.toEqual({ status: 'succeeded' });
  expect(bodies.at(-1)).toEqual({ requestId: 'r1', confirmOverrides: ['basic_role'] });
});

test('any other answer is passed through untouched', async () => {
  render(<ChangeWaitHost />);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Project changed. Refresh and retry.', code: 'target_changed' }, { status: 409 })));
  const response = await fetchWhenFree('/api/x', { method: 'POST' });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: 'target_changed' });
  expect(screen.queryByRole('dialog')).toBeNull();
});
