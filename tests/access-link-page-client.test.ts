// @vitest-environment jsdom
/**
 * An open page whose browser is no longer linked to Soldeck (cookies cleared, or the key replaced
 * with `pnpm access-link --reset`) loads itself again, so the server can show what to do.
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ApiError, errorMessage, fetchJson } from '../apps/web/src/lib/api';
import { accessLinkRequiredIn, fetchWhenFree, setPageReload } from '../apps/web/src/lib/change-queue';

const NOT_LINKED = { error: 'This browser is not linked to Soldeck.', code: 'access_link_required' };
let reload: ReturnType<typeof vi.fn<() => void>>;
let restore: () => void;

function answer(status: number, body: unknown) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })));
}

beforeEach(() => {
  reload = vi.fn<() => void>();
  restore = setPageReload(reload);
});

afterEach(() => {
  restore();
  vi.unstubAllGlobals();
});

test('a 401 access_link_required answer reloads the page, once', async () => {
  answer(401, NOT_LINKED);
  const response = await fetchWhenFree('/api/cloud-targets');
  expect(response.status).toBe(401);
  // The answer stays readable for the caller.
  expect(await response.json()).toEqual(NOT_LINKED);
  expect(reload).toHaveBeenCalledTimes(1);
  await fetchWhenFree('/api/applications');
  await expect(fetchJson('/api/applications')).rejects.toMatchObject({ status: 401, code: 'access_link_required' });
  expect(reload).toHaveBeenCalledTimes(1);
});

test('other answers do not reload the page', async () => {
  for (const [status, body] of [
    [200, { ok: true }], [401, { error: 'Sign in.', code: 'sign_in_required' }], [401, null], [403, NOT_LINKED], [500, { error: 'x' }],
  ] as [number, unknown][]) {
    answer(status, body);
    const response = await fetchWhenFree('/api/anything');
    expect(await accessLinkRequiredIn(response), `${status}`).toBe(false);
  }
  expect(reload).not.toHaveBeenCalled();
});

test('an error the server did not foresee is shown with the id to look for in the terminal', async () => {
  answer(500, { error: 'Install request failed. Try again.', code: 'internal_error', requestId: 'AbC123_-' });
  const error = await fetchJson('/api/install').catch((failure: unknown) => failure) as ApiError;
  expect(error).toBeInstanceOf(ApiError);
  expect(error.requestId).toBe('AbC123_-');
  expect(errorMessage(error, 'fallback')).toBe('Install request failed. Try again. The terminal where Soldeck runs shows why (request AbC123_-).');
  // Anything that does not look like an id is not shown.
  expect(new ApiError('x', 500, { requestId: '<img src=x>' }).requestId).toBeUndefined();
  expect(errorMessage(new ApiError('Name is taken.', 409, { error: 'Name is taken.' }), 'fallback')).toBe('Name is taken.');
});
