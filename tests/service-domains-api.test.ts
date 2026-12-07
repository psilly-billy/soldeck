import { randomUUID } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { createServiceDomainHandlers } from '../apps/web/src/service-domains-api';
import { ServiceDomainError } from '../packages/core/src/service-domains';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src';

afterEach(() => vi.unstubAllEnvs());

test('acts as the signed-in account, validates strict JSON, preserves confirmations and returns no-store responses', async () => {
  const id = randomUUID();
  const params = Promise.resolve({ origin: 'managed', id, domain: 'example.test' });
  const result = { outcome: 'accepted', correlationId: 'ref', domain: 'example.test', uid: 'uid' } as const;
  const service = {
    list: vi.fn().mockResolvedValue({ mappings: [], complete: true }),
    create: vi.fn().mockResolvedValue(result),
    delete: vi.fn().mockResolvedValue(result),
  };
  const handlers = createServiceDomainHandlers(async actor => {
    expect(actor).toEqual({ actor: 'you@example.com', googleEmail: 'you@example.com', organizationId: DEFAULT_ORGANIZATION_ID });
    return service;
  });
  const request = (method: string, body?: object, type = 'application/json') =>
    new Request('http://localhost/api/services/managed/' + id + '/domains', {
      method,
      headers: { 'Content-Type': type },
      body: body && JSON.stringify(body),
    });

  const read = await handlers.GET(request('GET'), { params });
  expect(read.status).toBe(200);
  expect(read.headers.get('cache-control')).toBe('no-store');
  expect((await handlers.POST(request('POST', {}), { params })).status).toBe(400);
  expect((await handlers.POST(request('POST', {}, 'text/plain'), { params })).status).toBe(415);
  const create = { domain: 'example.test', confirmed: true, confirmationText: ' prod ' };
  expect((await handlers.POST(request('POST', { ...create, forceOverride: true }), { params })).status).toBe(400);
  expect((await handlers.POST(request('POST', create), { params })).status).toBe(201);
  expect(service.create).toHaveBeenCalledExactlyOnceWith('managed', id, { ...create, confirmOverrides: new Set() });

  const remove = { domainConfirmation: 'example.test', expectedUid: 'uid', confirmationText: ' prod ' };
  const deletion = await handlers.DELETE(request('DELETE', remove), { params });
  expect(deletion.status).toBe(202);
  expect(deletion.headers.get('cache-control')).toBe('no-store');
  expect(service.delete).toHaveBeenCalledExactlyOnceWith('managed', id, 'example.test', { ...remove, confirmOverrides: new Set() });
  service.delete.mockRejectedValueOnce(new ServiceDomainError('submission_unknown', 'Timed out', 'ref'));
  const failure = await handlers.DELETE(request('DELETE', remove), { params });
  expect(failure.status).toBe(502);
  expect(await failure.json()).toMatchObject({ code: 'submission_unknown', correlationId: 'ref' });
});
