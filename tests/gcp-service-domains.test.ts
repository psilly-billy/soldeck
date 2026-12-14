import { expect, test, vi } from 'vitest';
import { GcpServiceDomainsAdapter } from '../packages/gcp/src/gcp-service-domains';
import { FakeServiceDomainsAdapter, FAKE_SERVICE_DOMAIN_READY_MS, FAKE_SERVICE_DOMAIN_REMOVAL_MS } from '../packages/gcp/src/fakes/gcp-service-domains';

const target = { organizationId: 'org', projectId: 'test-project', region: 'us-central1', serviceName: 'backend' };
const collection = 'https://us-central1-run.googleapis.com/apis/domains.cloudrun.com/v1/namespaces/test-project/domainmappings';
const resource = (name: string, routeName = 'backend', observedGeneration = 2, reason?: string) => ({
  metadata: { name, uid: 'uid', generation: '2' },
  spec: { routeName },
  status: {
    observedGeneration,
    conditions: [
      { type: 'Ready', status: reason ? 'False' : 'True', reason },
      { type: 'CertificateProvisioned', status: 'True' },
    ],
    resourceRecords: [{ name: 'www', type: 'CNAME', rrdata: 'ghs.googlehosted.com.' }],
  },
});

function gcp() {
  const fetchImpl = vi.fn<typeof fetch>();
  const adapter = new GcpServiceDomainsAdapter({
    fetchImpl, now: () => 0, getAccessToken: async () => 'token',
  });
  return { adapter, fetchImpl };
}

test('reads all pages, filters exact service, checks generation and preserves conditions and records', async () => {
  const { adapter, fetchImpl } = gcp();
  fetchImpl.mockResolvedValueOnce(Response.json({
    metadata: { continue: 'next/+ token' }, items: [
      resource('www.example.test'), resource('other.example.test', 'backend-other'),
      resource('stale.example.test', 'backend', 1),
    ],
  }));
  fetchImpl.mockResolvedValueOnce(Response.json({
    unreachable: ['offline'], items: [
      resource('failed.example.test', 'backend', 2, 'DomainNotVerified'),
      resource('wait.example.test', 'backend', 2, 'WaitingForDNSRecords'),
      { ...resource('unknown.example.test'), status: {} },
    ],
  }));
  const result = await adapter.list(target);
  expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([collection, collection + '?continue=next%2F%2B%20token']);
  expect(result.complete).toBe(false);
  expect(result.observedAt).toBe('1970-01-01T00:00:00.000Z');
  expect(result.mappings.map(mapping => [mapping.domain, mapping.state])).toEqual([
    ['www.example.test', 'ready'], ['stale.example.test', 'pending'], ['failed.example.test', 'failed'],
    ['wait.example.test', 'pending'], ['unknown.example.test', 'unknown'],
  ]);
  expect(result.mappings[0]).toMatchObject({
    uid: 'uid', generation: 2, observedGeneration: 2,
    conditions: [{ type: 'Ready' }, { type: 'CertificateProvisioned' }],
    records: [{ name: 'www', type: 'CNAME' }],
  });

  fetchImpl.mockResolvedValueOnce(Response.json({ metadata: { continue: 'next' }, items: [resource('example.test')] }));
  fetchImpl.mockRejectedValueOnce(new Error('network'));
  expect(await adapter.list(target)).toMatchObject({ complete: false, mappings: [{ domain: 'example.test' }] });
});

test('sends an automatic create and checks route and UID before an empty DELETE', async () => {
  const { adapter, fetchImpl } = gcp();
  fetchImpl.mockResolvedValueOnce(Response.json(resource('example.test')));
  await adapter.create(target, ' Example.Test ');
  const [url, post] = fetchImpl.mock.calls[0];
  expect(url).toBe(collection);
  expect(post?.method).toBe('POST');
  expect(JSON.parse(String(post?.body))).toEqual({
    apiVersion: 'domains.cloudrun.com/v1', kind: 'DomainMapping',
    metadata: { namespace: 'test-project', name: 'example.test' },
    spec: { routeName: 'backend', certificateMode: 'AUTOMATIC' },
  });

  fetchImpl.mockResolvedValueOnce(Response.json(resource('example.test', 'other')));
  await expect(adapter.delete(target, 'example.test', 'uid')).rejects.toMatchObject({ status: 409 });
  fetchImpl.mockResolvedValueOnce(Response.json(resource('example.test')));
  await expect(adapter.delete(target, 'example.test', 'stale')).rejects.toMatchObject({ status: 409 });
  expect(fetchImpl).toHaveBeenCalledTimes(3);

  fetchImpl.mockResolvedValueOnce(Response.json(resource('example.test')));
  fetchImpl.mockResolvedValueOnce(new Response(null, { status: 204 }));
  await adapter.delete(target, 'example.test', 'uid');
  expect(fetchImpl.mock.calls.slice(3).map(([url, init]) => [url, init?.method, init?.body]))
    .toEqual([[collection + '/example.test', 'GET', undefined], [collection + '/example.test', 'DELETE', undefined]]);
});

test('distinguishes verification and throttling from a submission timeout without retry', async () => {
  const { adapter, fetchImpl } = gcp();
  fetchImpl.mockResolvedValueOnce(Response.json({
    error: { details: [{ reason: 'DOMAIN_NOT_VERIFIED' }] },
  }, { status: 403 }));
  await expect(adapter.create(target, 'example.test')).rejects.toMatchObject({ status: 422, code: 'domain_unverified' });
  fetchImpl.mockResolvedValueOnce(new Response(null, { status: 429 }));
  await expect(adapter.create(target, 'example.test')).rejects.toMatchObject({ status: 503 });
  fetchImpl.mockRejectedValueOnce(new DOMException('Timed out', 'TimeoutError'));
  await expect(adapter.create(target, 'example.test')).rejects.toMatchObject({ status: 502, code: 'submission_unknown' });
  fetchImpl.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(adapter.create(target, 'example.test')).rejects.toMatchObject({ status: 502, code: 'submission_unknown' });
  // A read is tried again after 503 (transient-read.ts): four answers in all, then it says what could not be read.
  for (let i = 0; i < 4; i += 1) fetchImpl.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(adapter.list(target)).rejects.toMatchObject({ status: 503, code: 'unavailable', message: expect.stringContaining('Wait a minute') });
  fetchImpl.mockResolvedValueOnce(Response.json({ error: { status: 'UNIMPLEMENTED', message: 'Not supported' } }, { status: 501 }));
  await expect(adapter.list(target)).rejects.toMatchObject({ status: 422, code: 'unsupported_region' });
  expect(fetchImpl).toHaveBeenCalledTimes(9);
});

test('fake readiness and removal follow the injected clock with target-scoped reads', async () => {
  let now = 0;
  const adapter = new FakeServiceDomainsAdapter(() => now);
  const apex = await adapter.create(target, 'example.test');
  const sub = await adapter.create(target, 'www.example.test');
  expect(apex.records.map(record => record.type)).toEqual(['A', 'AAAA']);
  expect(sub.records.map(record => record.type)).toEqual(['CNAME']);
  expect((await adapter.list(target)).mappings.map(mapping => mapping.state)).toEqual(['pending', 'pending']);
  expect((await adapter.list(target)).mappings.map(mapping => mapping.state)).toEqual(['pending', 'pending']);
  expect((await adapter.list({ ...target, serviceName: 'another-service' })).mappings).toEqual([]);
  expect((await adapter.list({ ...target, organizationId: 'other-org' })).mappings).toEqual([]);
  now += FAKE_SERVICE_DOMAIN_READY_MS;
  expect((await adapter.list(target)).mappings.map(mapping => mapping.state)).toEqual(['ready', 'ready']);
  await adapter.delete(target, apex.domain, apex.uid!);
  expect((await adapter.list(target)).mappings[0].state).toBe('deleting');
  now += FAKE_SERVICE_DOMAIN_REMOVAL_MS;
  expect((await adapter.list(target)).mappings.map(mapping => mapping.domain)).toEqual([sub.domain]);
});
