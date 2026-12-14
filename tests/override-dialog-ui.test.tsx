// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { OverrideDialogHost } from '../apps/web/src/components/override-dialog';
import { requestOverrideConfirmation } from '../apps/web/src/lib/override-confirmation';
import { isOverrideCancelled, sendWithOverrides } from '../apps/web/src/lib/api';
import { OverrideRequiredError, type OverridableWarning } from '../packages/core/src/overrides';

const systemWarning: OverridableWarning = { code: 'system_resource', message: 'This bucket is part of Soldeck itself.' };
const inUseWarning: OverridableWarning = { code: 'in_use', message: 'Two services still use this database.' };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('without a mounted dialog nothing is asked', () => {
  expect(requestOverrideConfirmation([systemWarning])).toBeNull();
});

test('one warning: its message is the description, Cancel has focus and cancels', async () => {
  render(<OverrideDialogHost />);
  let answer: Promise<boolean> | null = null;
  act(() => {
    answer = requestOverrideConfirmation([systemWarning]);
  });
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByText('Are you sure?')).toBeTruthy();
  expect(within(dialog).getByText(systemWarning.message)).toBeTruthy();
  const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
  await waitFor(() => expect(document.activeElement).toBe(cancel));
  fireEvent.click(cancel);
  await expect(answer).resolves.toBe(false);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

test('several warnings are listed in one dialog; Continue anyway confirms', async () => {
  render(<OverrideDialogHost />);
  let answer: Promise<boolean> | null = null;
  act(() => {
    answer = requestOverrideConfirmation([systemWarning, inUseWarning]);
  });
  const dialog = await screen.findByRole('dialog');
  const list = within(dialog).getByRole('list', { name: 'Warnings' });
  expect(within(list).getAllByRole('listitem').map(item => item.textContent)).toEqual([systemWarning.message, inUseWarning.message]);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Continue anyway' }));
  await expect(answer).resolves.toBe(true);
});

test('Escape cancels', async () => {
  render(<OverrideDialogHost />);
  let answer: Promise<boolean> | null = null;
  act(() => {
    answer = requestOverrideConfirmation([inUseWarning]);
  });
  const dialog = await screen.findByRole('dialog');
  fireEvent.keyDown(dialog, { key: 'Escape' });
  await expect(answer).resolves.toBe(false);
});

test('end to end: sendWithOverrides opens the dialog and re-sends after Continue anyway', async () => {
  const bodies: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    return body.confirmOverrides
      ? Response.json({ deleted: true })
      : Response.json(new OverrideRequiredError([systemWarning]).toBody(), { status: 409 });
  }));
  render(<OverrideDialogHost />);
  // Set inside act(); a promise from the start, so TypeScript does not narrow it to null.
  let result: Promise<unknown> = Promise.resolve(null);
  act(() => {
    result = sendWithOverrides('/api/buckets/1', { confirmation: 'logs' }, { method: 'DELETE' });
  });
  fireEvent.click(await screen.findByRole('button', { name: 'Continue anyway' }));
  await expect(result).resolves.toEqual({ deleted: true });
  expect(bodies).toEqual([{ confirmation: 'logs' }, { confirmation: 'logs', confirmOverrides: ['system_resource'] }]);

  act(() => {
    result = sendWithOverrides('/api/buckets/1', { confirmation: 'logs' }, { method: 'DELETE' }).catch(error => error);
  });
  // A new request in the same page: this time the server is asked without confirmations again.
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
  expect(isOverrideCancelled(await result)).toBe(true);
});
