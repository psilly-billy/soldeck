import { afterEach, expect, test, vi } from 'vitest';
import { OverrideRequiredError, requireOverrides, splitConfirmOverrides, type OverridableWarning } from '../packages/core/src/overrides';
import { authErrorResponse } from '../apps/web/src/auth';
import {
  ApiError, deniedMessage, errorMessage, isOverrideCancelled, overrideWarnings, sendWithOverrides,
} from '../apps/web/src/lib/api';
import { setOverrideConfirmHandler } from '../apps/web/src/lib/override-confirmation';

const systemWarning: OverridableWarning = { code: 'system_resource', message: 'This bucket is part of Soldeck itself.' };
const inUseWarning: OverridableWarning = { code: 'in_use', message: 'Two services still use this database.' };

let unregister: (() => void) | null = null;
afterEach(() => {
  unregister?.();
  unregister = null;
  vi.unstubAllGlobals();
});

test('every route error mapper answers an overridable warning with 409 confirmation_required', async () => {
  const response = authErrorResponse(new OverrideRequiredError([systemWarning, inUseWarning]))!;
  expect(response.status).toBe(409);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual({
    error: expect.stringContaining('Confirm 2 warnings'),
    code: 'confirmation_required',
    warnings: [systemWarning, inUseWarning],
  });

  // A domain error carrying the same code and warnings is answered the same way.
  const domain = Object.assign(new Error('This bucket is part of Soldeck itself. Confirm to continue.'), {
    code: 'confirmation_required', warnings: [systemWarning],
  });
  const mapped = authErrorResponse(domain)!;
  expect(mapped.status).toBe(409);
  expect(await mapped.json()).toEqual({ error: domain.message, code: 'confirmation_required', warnings: [systemWarning] });

  expect(authErrorResponse(new Error('other'))).toBeNull();
});

test('splitConfirmOverrides splits the accepted codes off the body for strict validators', () => {
  const { body, confirmed } = splitConfirmOverrides({ name: 'db', confirmOverrides: ['in_use', 'bogus', 7, 'in_use'] });
  expect(body).toEqual({ name: 'db' });
  expect([...confirmed]).toEqual(['in_use']);
  expect(() => requireOverrides(confirmed, [inUseWarning])).not.toThrow();
  expect(() => requireOverrides(confirmed, [inUseWarning, systemWarning])).toThrow(OverrideRequiredError);

  expect(splitConfirmOverrides({ name: 'db' })).toEqual({ body: { name: 'db' }, confirmed: new Set() });
  expect(splitConfirmOverrides(['x'])).toEqual({ body: ['x'], confirmed: new Set() });
  expect(splitConfirmOverrides(null)).toEqual({ body: null, confirmed: new Set() });
});

function confirmationResponse(...warnings: OverridableWarning[]) {
  return Response.json(new OverrideRequiredError(warnings).toBody(), { status: 409 });
}

test('sendWithOverrides asks once for all warnings and re-sends with confirmOverrides', async () => {
  const bodies: unknown[] = [];
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    return body.confirmOverrides ? Response.json({ ok: true }) : confirmationResponse(systemWarning, inUseWarning);
  });
  vi.stubGlobal('fetch', fetchMock);
  const asked: OverridableWarning[][] = [];
  unregister = setOverrideConfirmHandler(async warnings => {
    asked.push([...warnings]);
    return true;
  });

  await expect(sendWithOverrides('/api/things/1', { name: 'db' }, { method: 'DELETE' })).resolves.toEqual({ ok: true });
  expect(asked).toEqual([[systemWarning, inUseWarning]]);
  expect(bodies).toEqual([{ name: 'db' }, { name: 'db', confirmOverrides: ['system_resource', 'in_use'] }]);
  expect(fetchMock.mock.calls.every(([, init]) => init?.method === 'DELETE')).toBe(true);
});

test('a confirmation the page already asked for travels with the first request and survives a retry', async () => {
  const bodies: { confirmOverrides?: string[] }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    return body.confirmOverrides?.includes('in_use') ? Response.json({ ok: true }) : confirmationResponse(inUseWarning);
  }));
  const asked: OverridableWarning[][] = [];
  unregister = setOverrideConfirmHandler(async warnings => {
    asked.push([...warnings]);
    return true;
  });

  await expect(sendWithOverrides('/api/things/1', { serviceId: 's', confirmOverrides: ['permanent_delete'] }, { method: 'DELETE' }))
    .resolves.toEqual({ ok: true });
  // Asked only about the new warning, and the delete confirmation is still there on the retry.
  expect(asked).toEqual([[inUseWarning]]);
  expect(bodies).toEqual([
    { serviceId: 's', confirmOverrides: ['permanent_delete'] },
    { serviceId: 's', confirmOverrides: ['permanent_delete', 'in_use'] },
  ]);
});

test('Cancel rejects with a recognisable cancelled error and sends nothing more', async () => {
  const fetchMock = vi.fn(async () => confirmationResponse(systemWarning));
  vi.stubGlobal('fetch', fetchMock);
  unregister = setOverrideConfirmHandler(async () => false);
  const error = await sendWithOverrides('/api/things/1', { name: 'db' }).catch(failure => failure);
  expect(isOverrideCancelled(error)).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(isOverrideCancelled(new Error('x'))).toBe(false);
});

test('a second, different warning is asked about too, then all accepted codes are sent', async () => {
  const bodies: Array<{ confirmOverrides?: string[] }> = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    bodies.push(body);
    const accepted = new Set(body.confirmOverrides ?? []);
    if (!accepted.has('system_resource')) return confirmationResponse(systemWarning);
    if (!accepted.has('in_use')) return confirmationResponse(inUseWarning);
    return Response.json({ done: true });
  }));
  const handler = vi.fn(async () => true);
  unregister = setOverrideConfirmHandler(handler);
  // No body: the confirmation travels as { confirmOverrides } alone.
  await expect(sendWithOverrides('/api/things/1')).resolves.toEqual({ done: true });
  expect(handler).toHaveBeenCalledTimes(2);
  expect(bodies).toEqual([{}, { confirmOverrides: ['system_resource'] }, { confirmOverrides: ['system_resource', 'in_use'] }]);
});

test('a server that keeps asking about accepted warnings, or no dialog, surfaces the 409 instead of looping', async () => {
  const fetchMock = vi.fn(async () => confirmationResponse(systemWarning));
  vi.stubGlobal('fetch', fetchMock);
  unregister = setOverrideConfirmHandler(async () => true);
  const looping = await sendWithOverrides('/api/things/1', {}).catch(failure => failure);
  expect(looping).toBeInstanceOf(ApiError);
  expect(overrideWarnings(looping)).toEqual([systemWarning]);
  expect(fetchMock).toHaveBeenCalledTimes(2);

  unregister();
  unregister = null;
  const noDialog = await sendWithOverrides('/api/things/1', {}).catch(failure => failure);
  expect(noDialog).toMatchObject({ status: 409, code: 'confirmation_required' });
});

test('other errors pass through untouched', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Name is required.' }, { status: 400 })));
  const error = await sendWithOverrides('/api/things/1', {}).catch(failure => failure);
  expect(error).toMatchObject({ status: 400, message: 'Name is required.' });
  expect(overrideWarnings(error)).toBeNull();
});

test("Google's runtime refusal is shown as the server sent it", () => {
  const refusal = new ApiError("Your Google account doesn't have run.services.update in Shop.", 403, {
    error: "Your Google account doesn't have run.services.update in Shop.", code: 'gcp_permission_denied',
    permission: 'run.services.update', project: 'Shop',
  });
  expect(deniedMessage(refusal)).toBe("Your Google account doesn't have run.services.update in Shop.");
  expect(errorMessage(refusal, 'fallback')).toBe("Your Google account doesn't have run.services.update in Shop.");
  const bare = new ApiError('', 403, { error: '', code: 'gcp_permission_denied', permission: 'storage.buckets.delete', project: 'Shop' });
  expect(deniedMessage(bare)).toBe("Your Google account doesn't have storage.buckets.delete in Shop.");
  expect(deniedMessage(new ApiError('Nope', 403, { error: 'Nope' }))).toBeNull();
});
