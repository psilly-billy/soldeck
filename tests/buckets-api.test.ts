import { existsSync } from 'node:fs';
import { afterEach, expect, test, vi } from 'vitest';
import { bucketsRoute } from '../apps/web/src/buckets-api';
import { BucketError } from '../packages/core/src';
import { bucketAdmin, bucketMetadata } from './bucket-fixtures';

const context = (origin: string) => ({ params: Promise.resolve({ origin, id: 'resource-id' }) });
const request = () => new Request('http://localhost/api/buckets/external/resource-id');

function setup() {
  const get = vi.fn(async () => ({
    detail: vi.fn(),
    observe: vi.fn(),
  }));
  return { get, route: bucketsRoute(get) };
}

afterEach(() => vi.unstubAllEnvs());

test('routes pass actor and bucket origin to the backend without caching', async () => {
  const { get, route } = setup();
  const detail = vi.fn().mockResolvedValue({ bucketName: 'artifacts' });
  const observe = vi.fn().mockResolvedValue({ identity: bucketMetadata().identity });
  get.mockResolvedValue({ detail, observe });

  const detailResponse = await route.detail(request(), context('managed'));
  expect(detailResponse.status).toBe(200);
  expect(detailResponse.headers.get('cache-control')).toBe('no-store');
  expect(await detailResponse.json()).toEqual({ bucketName: 'artifacts' });
  expect(detail).toHaveBeenCalledWith('managed', 'resource-id');
  // The actor is the signed-in Google account.
  expect(get).toHaveBeenCalledWith({ actor: 'you@example.com', googleEmail: 'you@example.com', organizationId: bucketAdmin.organizationId });
  expect((await route.observe(request(), context('external'))).status).toBe(200);
  expect(observe).toHaveBeenCalledWith('external', 'resource-id');
});

test('rejects unsupported origins', async () => {
  const { get, route } = setup();
  const unknown = await route.detail(request(), context('elsewhere'));
  expect(unknown.status).toBe(404);
  expect(await unknown.json()).toEqual({ code: 'not_found', error: 'Bucket was not found.' });
  expect((await route.observe(request(), context('elsewhere'))).status).toBe(404);
  expect(get).not.toHaveBeenCalled();
});

test('returns stable error envelopes for bucket errors', async () => {
  const { get, route } = setup();
  get.mockResolvedValue({
    detail: vi.fn(),
    observe: vi.fn().mockRejectedValue(new BucketError('target_disconnected', 'Connect the project first.')),
  });
  const conflict = await route.observe(request(), context('external'));
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toEqual({ code: 'target_disconnected', error: 'Connect the project first.' });
});

test('a bucket Soldeck did not create is deleted only through the shared delete path', () => {
  // The older bucket-only route counted its own tick as the "Soldeck did not create this" answer.
  // It is gone: `POST /api/external-resources/{id}/delete` asks every warning in one confirmation.
  expect(bucketsRoute()).not.toHaveProperty('deleteExternal');
  expect(existsSync('apps/web/src/app/api/buckets/external')).toBe(false);
  expect(existsSync('apps/web/src/app/api/external-resources/[id]/delete/route.ts')).toBe(true);
});
