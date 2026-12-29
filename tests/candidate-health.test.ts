import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { candidateHealthTag, parseCandidateHealthPath, type CandidateHealthTarget } from '../packages/core/src/candidate-health';
import { GcpCandidateHealthAdapter, NOT_FROM_THE_INTERNET } from '../packages/gcp/src/gcp-candidate-health';
import type { GcpFetch } from '../packages/gcp/src/gcp-token-provider';
import { userCredentials } from '../packages/gcp/src/gcp-user-credentials';

// The signed-in account: one access token for the Cloud Run API, and an identity token for calling the revision.
beforeEach(() => {
  vi.spyOn(userCredentials, 'getAccessToken').mockResolvedValue('control-token');
  vi.spyOn(userCredentials, 'getIdToken').mockImplementation(async requested => {
    expect(requested).toBe(audience);
    return 'invocation-token';
  });
});
afterEach(() => { vi.restoreAllMocks(); });

const deploymentId = '04eef06a-31bf-400d-95c2-530261d38396';
const target: CandidateHealthTarget = {
  deploymentId, resourceId: 'resource', projectId: 'soldeck-example', region: 'europe-west1',
  serviceName: 'hello', revision: 'hello-candidate', tag: candidateHealthTag(deploymentId),
};
const audience = 'https://hello-abcd-ew.a.run.app';
const endpoint = 'https://' + target.tag + '---hello-abcd-ew.a.run.app';

function fake(options: { httpStatus?: number; tagUri?: string; revision?: string; changeDuringCheck?: boolean; ingress?: string } = {}) {
  let reads = 0;
  const fetchImpl = vi.fn<GcpFetch>(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('https://run.googleapis.com/')) {
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer control-token');
      reads += 1;
      expect(url).toBe('https://run.googleapis.com/v2/projects/soldeck-example/locations/europe-west1/services/hello');
      const allocation = { revision: options.revision ?? target.revision, tag: target.tag, percent: 0 };
      return Response.json({
        name: 'projects/123456789012/locations/europe-west1/services/hello', etag: options.changeDuringCheck ? 'etag-' + reads : 'etag',
        uri: audience, traffic: [allocation], trafficStatuses: [{ ...allocation, uri: options.tagUri ?? endpoint }],
        ...(options.ingress ? { ingress: options.ingress } : {}),
      });
    }
    expect(url).toBe(endpoint + '/ready');
    expect(init?.redirect).toBe('manual');
    expect(init?.method).toBe('GET');
    expect(new Headers(init?.headers).get('X-Serverless-Authorization')).toBe('Bearer invocation-token');
    return new Response(null, { status: options.httpStatus ?? 204, headers: { Location: 'https://unrelated.example' } });
  });
  return { fetchImpl, adapter: new GcpCandidateHealthAdapter({ fetchImpl }) };
}

it.each(['//other.invalid', '/%2f%2fother.invalid', '/a/../b', '/status?key=foo', 'https://example.test/health', '/a#fragment'])(
  'rejects an untrusted health path %s', path => expect(() => parseCandidateHealthPath(path)).toThrow(),
);

it('uses the stable Service audience and verifies the zero-traffic revision before and after the request', async () => {
  const { adapter, fetchImpl } = fake();
  await expect(adapter.check(target, '/ready')).resolves.toMatchObject({
    status: 'healthy', httpStatus: 204, revision: target.revision, deploymentId, path: '/ready',
  });
  expect(fetchImpl.mock.calls.filter(([url]) => String(url).startsWith(endpoint))).toHaveLength(1);
});

it.each([
  { tagUri: 'https://malicious.example' }, { tagUri: 'https://tag---another-service.run.app' }, { revision: 'wrong-revision' },
])('never mints or sends an invocation token for mismatching Cloud Run routing', async options => {
  const { adapter, fetchImpl } = fake(options);
  await expect(adapter.check(target, '/ready')).resolves.toMatchObject({ status: 'unavailable' });
  expect(userCredentials.getIdToken).not.toHaveBeenCalled();
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it.each([
  { input: { httpStatus: 403 }, status: 'denied' },
  { input: { httpStatus: 404 }, status: 'unavailable' },
  { input: { httpStatus: 302 }, status: 'unhealthy' },
  { input: { changeDuringCheck: true }, status: 'unavailable' },
])('reports $status when the response or routing cannot verify health', async ({ input, status }) => {
  const { adapter, fetchImpl } = fake(input);
  await expect(adapter.check(target, '/ready')).resolves.toMatchObject({ status });
  expect(fetchImpl.mock.calls.filter(([url]) => String(url).startsWith(endpoint))).toHaveLength(1);
  expect(fetchImpl.mock.calls.some(([url]) => String(url).includes('unrelated.example'))).toBe(false);
});

it.each(['INGRESS_TRAFFIC_INTERNAL_ONLY', 'INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER'])(
  'does not call the run.app address of a service that refuses requests from the internet (%s)', async ingress => {
    const { adapter, fetchImpl } = fake({ ingress });
    await expect(adapter.check(target, '/ready')).resolves.toMatchObject({ status: 'unavailable', detail: NOT_FROM_THE_INTERNET });
    expect(userCredentials.getIdToken).not.toHaveBeenCalled();
    expect(fetchImpl.mock.calls.some(([url]) => String(url).startsWith(endpoint))).toBe(false);
  },
);

it('tests a service that accepts all traffic as before', async () => {
  const { adapter } = fake({ ingress: 'INGRESS_TRAFFIC_ALL' });
  await expect(adapter.check(target, '/ready')).resolves.toMatchObject({ status: 'healthy' });
});
