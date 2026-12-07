import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { handleOwnershipRequest } from '../apps/web/src/resource-adoption-api';
import { OwnershipRequestError } from '../packages/db/src/resource-adoption';

afterEach(() => vi.unstubAllEnvs());

it('enforces media type, returns no-store ownership responses and validates confirmation', async () => {
  const id = randomUUID();
  const service = vi.fn(async () => ({
    list: vi.fn(async () => []),
    read: vi.fn(async () => { throw new OwnershipRequestError('Ownership change not found.', 404); }),
    adopt: vi.fn(), claim: vi.fn(), release: vi.fn(), transition: vi.fn(),
  }));
  function request(body?: string, type?: string) {
    const headers = new Headers();
    if (type) headers.set('content-type', type);
    return new Request('http://localhost/api/ownership-changes/' + id, { headers, body, method: body === undefined ? 'GET' : 'POST' });
  }
  expect((await handleOwnershipRequest('confirm', id, request('{}', 'application/json'), service)).status).toBe(400);
  expect((await handleOwnershipRequest('confirm', id, request('{}', 'text/plain'), service)).status).toBe(415);
  expect((await handleOwnershipRequest('confirm', id, request('{}', 'application/json'), service)).status).toBe(400);
  expect((await handleOwnershipRequest('read', id, request(), service)).status).toBe(404);
  const history = await handleOwnershipRequest('list', id, request(), service);
  expect(history.status).toBe(200);
  expect(history.headers.get('cache-control')).toBe('no-store');
  expect(await history.json()).toEqual({ changes: [] });
});
