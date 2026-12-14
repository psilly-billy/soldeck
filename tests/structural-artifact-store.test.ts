import { describe, expect, test, vi } from 'vitest';
import { ACCESS_PROPAGATION_WINDOW_MS, artifactDigest, GcsStructuralArtifactStore, structuralPlanKey } from '../packages/gcp/src/structural-artifact-store';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';

test('stores immutable bytes and rejects stale concurrent generation writes', async () => {
  const store = new InMemoryStructuralArtifactStore();
  const bytes = Buffer.from('approved');
  const originalDigest = artifactDigest(bytes);
  expect(await store.putImmutable('scope/plan', bytes)).toEqual({ kind: 'ok', value: '1' });
  bytes.fill(0);
  const first = await store.get('scope/plan');
  if (first.kind !== 'ok') throw new Error('Missing test plan');
  expect(artifactDigest(first.value.bytes)).toEqual(originalDigest);
  first.value.bytes.fill(0);
  expect(await store.putImmutable('scope/plan', bytes)).toEqual({ kind: 'conflict' });
  expect(await store.get('scope/plan')).toMatchObject({ value: { bytes: Buffer.from('approved') } });
  expect(await Promise.all([
    store.put('scope/plan', Buffer.from('winner'), first.value.generation),
    store.put('scope/plan', Buffer.from('stale'), first.value.generation),
  ])).toEqual([{ kind: 'ok', value: '2' }, { kind: 'conflict' }]);
  expect(await store.list('scope/')).toEqual({ kind: 'ok', value: ['scope/plan'] });
  expect(await store.exists('other')).toEqual({ kind: 'ok', value: false });
});

test('validates path segments independently', () => {
  const scope = { organizationId: 'org', environmentId: 'env', projectId: 'project' };
  expect(structuralPlanKey(scope, 'plan')).toBe('soldeck-artifacts/plans/org/env/project/plan');
  expect(() => structuralPlanKey({ ...scope, projectId: '../project' }, 'plan')).toThrow('Invalid structural artifact scope');
});

test('pins GCS reads and CAS writes to exact string generations and refreshes after a 401', async () => {
  const generation = '9922334455667788';
  const resolveToken = vi.fn(async refresh => refresh ? 'fresh' : 'expired');
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ generation }))
    .mockResolvedValueOnce(new Response('original'))
    .mockResolvedValueOnce(new Response(null, { status: 412 }))
    .mockResolvedValueOnce(Response.json({ generation }));
  const store = new GcsStructuralArtifactStore('state', resolveToken, fetchImpl);
  expect(await store.get('scope/key')).toEqual({
    kind: 'ok', value: { bytes: Buffer.from('original'), generation },
  });
  expect(await store.put('scope/key', Buffer.from('updated'), generation)).toEqual({ kind: 'conflict' });
  expect(await store.putImmutable('scope/other', Buffer.from('new'))).toEqual({ kind: 'ok', value: generation });
  const calls = fetchImpl.mock.calls;
  expect(String(calls[0][0])).toContain('/o/scope%2Fkey');
  expect(new Headers(calls[1][1]?.headers).get('authorization')).toBe('Bearer fresh');
  expect(new URL(String(calls[2][0])).searchParams.get('ifGenerationMatch')).toBe(generation);
  expect(new URL(String(calls[3][0])).searchParams.get('ifGenerationMatch')).toBe(generation);
  expect(new URL(String(calls[4][0])).searchParams.get('ifGenerationMatch')).toBe('0');
  expect(resolveToken.mock.calls).toEqual([[false], [true], [false], [false], [false]]);
});

test('only a metadata 404 is missing and GCS list paginates', async () => {
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockRejectedValueOnce(new Error('connection reset'))
    .mockResolvedValueOnce(Response.json({ generation: '1' }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ items: [{ name: 'scope/first' }], nextPageToken: 'next' }))
    .mockResolvedValueOnce(Response.json({ items: [{ name: 'scope/last' }] }));
  const store = new GcsStructuralArtifactStore('state', async () => 'token', fetchImpl);
  expect(await store.get('missing')).toEqual({ kind: 'not_found' });
  expect(await store.get('unauthorized')).toMatchObject({ kind: 'storage_error' });
  expect(await store.exists('transport')).toMatchObject({ kind: 'storage_error' });
  expect(await store.get('deleted-during-read')).toMatchObject({ kind: 'storage_error' });
  expect(await store.list('scope/')).toEqual({ kind: 'ok', value: ['scope/first', 'scope/last'] });
  expect(new URL(String(fetchImpl.mock.calls.at(-1)?.[0])).searchParams.get('pageToken')).toBe('next');
});

describe('GCS artifact write retries', () => {
  const generation = '1796449586824775';
  const next = '1796449587728558';
  const noWait = { sleep: vi.fn(async () => {}), now: () => 1_000_000 };
  const store = (fetchImpl: typeof fetch, options = {}) =>
    new GcsStructuralArtifactStore('state', async () => 'token', fetchImpl, { ...noWait, ...options });
  const uploads = (fetchImpl: ReturnType<typeof vi.fn<typeof fetch>>) =>
    fetchImpl.mock.calls.filter(([url]) => String(url).includes('/upload/'));

  test('retries rate limiting and transient server errors with the same precondition, then succeeds', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(Response.json({ generation: next }));
    const sleep = vi.fn(async () => {});
    expect(await store(fetchImpl, { sleep }).put('scope/apply.json', Buffer.from('complete'), generation))
      .toEqual({ kind: 'ok', value: next });
    expect(uploads(fetchImpl).map(([url]) => new URL(String(url)).searchParams.get('ifGenerationMatch')))
      .toEqual([generation, generation, generation]);
    expect(sleep.mock.calls).toEqual([[1_000], [2_000]]);
  });

  test('is bounded: gives up after the last delay and says how many attempts were made', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }));
    const sleep = vi.fn(async () => {});
    const result = await store(fetchImpl, { sleep }).put('scope/apply.json', Buffer.from('complete'), generation);
    expect(result).toMatchObject({ kind: 'storage_error' });
    if (result.kind !== 'storage_error') throw new Error('expected a storage error');
    expect(result.error.message).toBe('Structural artifact storage write failed. GCS upload returned HTTP 503 (after 6 attempts).');
    expect(uploads(fetchImpl)).toHaveLength(6);
    expect(sleep.mock.calls.flat().reduce((total: number, ms) => total + Number(ms), 0)).toBeLessThan(30_000);
  });

  test('never retries a 412 when no earlier attempt could have landed', async () => {
    for (const first of [412, 429]) {
      const fetchImpl = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(null, { status: first }))
        .mockResolvedValueOnce(new Response(null, { status: 412 }));
      expect(await store(fetchImpl).put('scope/key', Buffer.from('mine'), generation)).toEqual({ kind: 'conflict' });
      expect(fetchImpl).toHaveBeenCalledTimes(first === 412 ? 1 : 2);
    }
  });

  test('a 412 after an attempt that may have landed is resolved by reading the object, never by overwriting it', async () => {
    const landed = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 412 }))
      .mockResolvedValueOnce(Response.json({ generation: next }))
      .mockResolvedValueOnce(new Response('mine'));
    expect(await store(landed).put('scope/key', Buffer.from('mine'), generation)).toEqual({ kind: 'ok', value: next });
    expect(uploads(landed)).toHaveLength(2);

    const someoneElse = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValueOnce(new Response(null, { status: 412 }))
      .mockResolvedValueOnce(Response.json({ generation: next }))
      .mockResolvedValueOnce(new Response('theirs'));
    expect(await store(someoneElse).put('scope/key', Buffer.from('mine'), generation)).toEqual({ kind: 'conflict' });
    expect(uploads(someoneElse)).toHaveLength(2);
  });

  test('retries a 403 only shortly after the bucket access was granted', async () => {
    const now = 5_000_000;
    const forbiddenThenOk = () => vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ generation: next }));

    const plain = forbiddenThenOk();
    expect(await store(plain, { now: () => now }).put('k', Buffer.from('x'), '0')).toMatchObject({ kind: 'storage_error' });
    expect(plain).toHaveBeenCalledTimes(1);

    const fresh = forbiddenThenOk();
    const granted = store(fresh, { now: () => now });
    granted.expectAccessPropagation(now - 30_000);
    expect(await granted.put('k', Buffer.from('x'), '0')).toEqual({ kind: 'ok', value: next });
    expect(fresh).toHaveBeenCalledTimes(3);

    const stale = forbiddenThenOk();
    const old = store(stale, { now: () => now });
    old.expectAccessPropagation(now - ACCESS_PROPAGATION_WINDOW_MS - 1);
    expect(await old.put('k', Buffer.from('x'), '0')).toMatchObject({ kind: 'storage_error' });
    expect(stale).toHaveBeenCalledTimes(1);
  });

  test('other client errors fail at once', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 400 }));
    expect(await store(fetchImpl).put('k', Buffer.from('x'), generation)).toMatchObject({ kind: 'storage_error' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
