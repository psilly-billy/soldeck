import { describe, expect, it, vi } from 'vitest';
import type { OpenTofuEnvironment } from '../packages/core/src/managed-resources';
import {
  readOwnedRuntimeBindings, reconcileOwnedRuntimeBindings, reconcileRuntimeCloudSqlIamMembers, workloadRuntimeServiceAccountEmail,
} from '../packages/gcp/src/runtime-iam-reconciler';
import { cloudSqlRuntimeUserPort, type DesiredRuntimeSqlUser } from '../packages/gcp/src/runtime-sql-user-reconciler';
import { GcsStructuralArtifactStore } from '../packages/gcp/src/structural-artifact-store';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import { readWithRetry, TRANSIENT_READ_DELAYS_MS } from '../packages/gcp/src/transient-read';
import { readLiveServiceEnv } from '../apps/worker/src/service-env';

// The follow-up step after an apply reads the project IAM policy, Cloud SQL users and its own
// records. A quota answer (429) or a brief server error (5xx) on such a read is tried again after a
// short, bounded wait, instead of failing the step.

const env: OpenTofuEnvironment = {
  organizationId: 'org-1', environmentId: 'env-1', projectId: 'example-project', region: 'europe-west1',
  changeId: 'chg-1', resourceId: 'svc-a',
};
const member = 'serviceAccount:' + workloadRuntimeServiceAccountEmail(env.organizationId, env.environmentId, 'service', 'svc-a', env.projectId);
const role = 'roles/cloudsql.instanceUser';

function iamFetch(readAnswers: number[]) {
  const answers = [...readAnswers];
  return vi.fn<typeof fetch>(async url => {
    if (String(url).endsWith(':getIamPolicy')) {
      const status = answers.shift();
      if (status !== undefined) return new Response('{"error":{}}', { status });
      return Response.json({ version: 3, etag: 'etag', bindings: [] });
    }
    return Response.json({});
  });
}
const reads = (fetchImpl: ReturnType<typeof iamFetch>) => fetchImpl.mock.calls.filter(([url]) => String(url).endsWith(':getIamPolicy')).length;

describe('the project IAM policy read in the follow-up step', () => {
  it('is tried again after 429 and 5xx, then the step finishes', async () => {
    const fetchImpl = iamFetch([429, 503]);
    const sleep = vi.fn(async () => {});
    const store = new InMemoryStructuralArtifactStore();
    await reconcileOwnedRuntimeBindings(store, env, [{ role, member }], {
      fetchImpl, resolveToken: async () => 'token', readRetry: { sleep },
    });
    expect(reads(fetchImpl)).toBe(3);
    expect(sleep.mock.calls).toEqual([[2_000], [5_000]]);
    expect(await readOwnedRuntimeBindings(store, env)).toEqual([{ role, member, state: 'owned' }]);
  });

  it('waits as long as Retry-After asks, within a limit', async () => {
    let first = true;
    const fetchImpl = vi.fn<typeof fetch>(async url => {
      if (String(url).endsWith(':getIamPolicy') && first) {
        first = false;
        return new Response(null, { status: 429, headers: { 'Retry-After': '12' } });
      }
      return Response.json({ version: 3, etag: 'etag', bindings: [{ role, members: [member] }] });
    });
    const sleep = vi.fn(async () => {});
    await reconcileRuntimeCloudSqlIamMembers(env, [member], [], { fetchImpl, resolveToken: async () => 'token', readRetry: { sleep } });
    expect(sleep.mock.calls).toEqual([[12_000]]);
  });

  it('is bounded, and keeps the HTTP status in the message', async () => {
    const fetchImpl = iamFetch([429, 429, 429, 429, 429]);
    const sleep = vi.fn(async () => {});
    await expect(reconcileRuntimeCloudSqlIamMembers(env, [member], [], { fetchImpl, resolveToken: async () => 'token', readRetry: { sleep } }))
      .rejects.toThrow('Could not inspect project IAM policy for "example-project" to reconcile roles/cloudsql.instanceUser (HTTP 429). '
        + 'Google Cloud is limiting requests from your account right now (HTTP 429, a per-minute quota), also after trying again for a while. '
        + 'Wait a minute, then try again.');
    expect(reads(fetchImpl)).toBe(TRANSIENT_READ_DELAYS_MS.length + 1);
    // Marked "try again in a minute", so a teardown step waits and runs again (OpenTofuDestroyRunner).
    await expect(reconcileRuntimeCloudSqlIamMembers(env, [member], [], { fetchImpl: iamFetch([429, 429, 429, 429]), resolveToken: async () => 'token', readRetry: { sleep } }))
      .rejects.toMatchObject({ unavailableRead: true });
  });

  it('answers a refusal at once', async () => {
    const fetchImpl = iamFetch([403]);
    const sleep = vi.fn(async () => {});
    await expect(reconcileRuntimeCloudSqlIamMembers(env, [member], [], { fetchImpl, resolveToken: async () => 'token', readRetry: { sleep } }))
      .rejects.toSatisfy((error: Error) => error.message.includes('(HTTP 403)') && !('unavailableRead' in error));
    expect(reads(fetchImpl)).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe('other reads of the follow-up step', () => {
  const user: DesiredRuntimeSqlUser = {
    projectId: 'example-project', instanceName: 'main', workloadType: 'service', workloadId: 'svc-a',
    name: 'sdw-x@example-project.iam', type: 'CLOUD_IAM_SERVICE_ACCOUNT',
  };

  it('tries a Cloud SQL users read again after 5xx, but sends a user creation once', async () => {
    const answers = [503, 200];
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.method === 'POST') return new Response(null, { status: 503 });
      const status = answers.shift()!;
      return status === 200 ? Response.json({ items: [{ name: user.name, type: user.type }] }) : new Response(null, { status });
    });
    const sleep = vi.fn(async () => {});
    const port = cloudSqlRuntimeUserPort(async () => 'token', fetchImpl, { sleep });
    expect(await port.list(user)).toEqual([{ name: user.name, type: user.type }]);
    expect(sleep.mock.calls).toEqual([[2_000]]);
    await expect(port.create(user)).rejects.toThrow('HTTP 503');
    expect(fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });

  it('tries a records read (Cloud Storage) again after 429', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(Response.json({ generation: '7' }))
      .mockResolvedValueOnce(new Response(null, { status: 502 }))
      .mockResolvedValueOnce(new Response('{"bindings":[]}'));
    const sleep = vi.fn(async () => {});
    const store = new GcsStructuralArtifactStore('state', async () => 'token', fetchImpl, { sleep, now: () => 0 });
    const result = await store.get('scope/ledger.json');
    expect(result).toMatchObject({ kind: 'ok', value: { generation: '7' } });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it('tries the read of the live variables of a Service before planning again after 429', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(Response.json({ template: { containers: [{ env: [{ name: 'A', value: '1' }] }] } }));
    const sleep = vi.fn(async () => {});
    expect(await readLiveServiceEnv('example-project', 'europe-west1', 'api', 'token', fetchImpl, { sleep }))
      .toEqual([{ name: 'A', value: '1' }]);
    expect(sleep.mock.calls).toEqual([[2_000]]);
  });

  it('retries a network error and a timeout, not another failure', async () => {
    const sleep = vi.fn(async () => {});
    const timeout = Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' });
    const send = vi.fn<() => Promise<Response>>()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockRejectedValueOnce(timeout)
      .mockResolvedValueOnce(new Response('ok'));
    expect(await (await readWithRetry(send, { sleep })).text()).toBe('ok');
    const other = vi.fn<() => Promise<Response>>().mockRejectedValue(new Error('credentials expired'));
    await expect(readWithRetry(other, { sleep })).rejects.toThrow('credentials expired');
    expect(other).toHaveBeenCalledTimes(1);
  });
});
