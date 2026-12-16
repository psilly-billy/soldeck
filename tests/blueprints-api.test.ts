import { randomUUID } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { getBlueprintSetups, launchBlueprint, listBlueprints, previewBlueprint, retryBlueprintSetup } from '../apps/web/src/blueprints-api';
import {
  BlueprintError, InvalidConfirmationError, type BlueprintLaunchResponse, type BlueprintPreviewResponse,
} from '../packages/core/src';

afterEach(() => vi.unstubAllEnvs());

test('catalog, preview and launch accept any signed-in account and validate input', async () => {
  const request = (body?: string, mediaType = 'application/json') => new Request('http://127.0.0.1:3000', {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': mediaType },
    body,
  });
  const catalog = await listBlueprints(request());
  expect(catalog.status).toBe(200);
  expect(catalog.headers.get('cache-control')).toBe('no-store');
  expect((await catalog.json()).blueprints).toHaveLength(9);

  const environmentId = randomUUID();
  const preview = { blueprintId: 'scheduled-etl', params: { stackPrefix: 'demo' } };
  const launch = { ...preview, requestId: randomUUID() };
  const get = vi.fn(async () => ({
    previewBlueprint: vi.fn(async () => ({ canLaunch: false }) as BlueprintPreviewResponse),
    launchBlueprint: vi.fn(async () => ({ replayed: false }) as BlueprintLaunchResponse),
  }));
  expect((await previewBlueprint(environmentId, request(JSON.stringify(preview)), get)).status).toBe(200);
  get.mockClear();
  expect(await (await launchBlueprint(environmentId, request('{'), get)).json()).toMatchObject({ code: 'invalid_json' });
  expect((await launchBlueprint(environmentId, request('{}', 'text/plain'), get)).status).toBe(415);
  expect((await launchBlueprint(environmentId, request(JSON.stringify({ ...launch, image: 'image' })), get)).status).toBe(400);
  expect(get).not.toHaveBeenCalled();
  expect((await launchBlueprint(environmentId, request(JSON.stringify(launch)), get)).status).toBe(202);
  get.mockRejectedValueOnce(new BlueprintError('request_conflict', 'Conflict.', 409));
  const conflict = await launchBlueprint(environmentId, request(JSON.stringify(launch)), get);
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toEqual({ error: 'Conflict.', code: 'request_conflict' });
});


test('launch passes the Public confirmation through and reports a missing one as a 400', async () => {
  const request = (body: unknown) => new Request('http://127.0.0.1:3000', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const launch = vi.fn(async (): Promise<BlueprintLaunchResponse> => {
    throw new InvalidConfirmationError('Confirm that anyone on the internet can open this service without signing in before making it Public.');
  });
  const get = vi.fn(async () => ({ previewBlueprint: vi.fn(), launchBlueprint: launch }));
  const body = { blueprintId: 'web-app-postgres', params: { stackPrefix: 'demo', exposure: 'public' }, requestId: randomUUID(), confirmPublicAccess: false };
  const response = await launchBlueprint(randomUUID(), request(body), get);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ code: 'public_access_confirmation_required' });
  expect(launch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ confirmPublicAccess: false, params: expect.objectContaining({ exposure: 'public' }) }));
});

test('the setup list reads; "Try setup again" takes a JSON body and answers 202, or the plain refusal', async () => {
  const request = (body?: string) => new Request('http://127.0.0.1:3000', body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body,
  });
  const retry = vi.fn(async () => ({ state: 'pending' }) as never);
  const get = vi.fn(async () => ({ blueprintSetups: vi.fn(async () => ({ setups: [] })), retryBlueprintSetup: retry }));
  const listed = await getBlueprintSetups(randomUUID(), request(), get);
  expect(listed.status).toBe(200);
  expect(await listed.json()).toEqual({ setups: [] });
  const launchId = randomUUID();
  expect((await retryBlueprintSetup(randomUUID(), request(JSON.stringify({ launchId })), get)).status).toBe(202);
  expect(retry).toHaveBeenCalledWith(expect.any(String), { launchId });
  expect(await (await retryBlueprintSetup(randomUUID(), request('{'), get)).json()).toMatchObject({ code: 'invalid_json' });
  retry.mockRejectedValueOnce(new BlueprintError('setup_not_retryable', 'There is nothing to try again yet.', 409));
  const refused = await retryBlueprintSetup(randomUUID(), request(JSON.stringify({ launchId })), get);
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ error: 'There is nothing to try again yet.', code: 'setup_not_retryable' });
});
