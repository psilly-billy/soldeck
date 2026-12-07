import { describe, expect, it } from 'vitest';
import { GcpApiError } from '../apps/worker/src/gcp-ops-adapter';
import {
  ensureProjectStateBucket, GcpStateStorage, stateBucketCreatedNote, stateBucketSettings, type StateBucketTokenProvider,
} from '../apps/worker/src/gcp-state-bucket';
import {
  classifySystemResource, systemResourceWarning, decideStateLocation, legacyStateBucketFromEnv, sameStateObjectContent, StateLocationError,
  stateBucketNameCandidates, stateObjectSelectors, systemResourceConfigFromEnv,
} from '../packages/core/src';

const projectId = 'sandbox-project-1';
const projectNumber = '123456789012';
const STORAGE = 'https://storage.googleapis.com/storage/v1';

describe('state bucket names', () => {
  it('starts with <projectId>-soldeck-state and falls back to deterministic 8-hex suffixes', () => {
    const names = stateBucketNameCandidates(projectId, projectNumber);
    expect(names[0]).toBe(`${projectId}-soldeck-state`);
    expect(names.length).toBeGreaterThan(1);
    for (const name of names.slice(1)) expect(name).toMatch(new RegExp(`^${projectId}-soldeck-state-[0-9a-f]{8}$`));
    expect(new Set(names).size).toBe(names.length);
    expect(stateBucketNameCandidates(projectId, projectNumber)).toEqual(names);
    expect(stateBucketNameCandidates(projectId, '999')).not.toEqual(names);
  });

  it('stays within 63 characters for the longest project id', () => {
    const longest = 'a' + 'b'.repeat(28) + 'c';
    expect(longest).toHaveLength(30);
    for (const name of stateBucketNameCandidates(longest, projectNumber)) expect(name.length).toBeLessThanOrEqual(63);
  });

  it('refuses invalid project ids and numbers', () => {
    expect(() => stateBucketNameCandidates('Bad_Project', projectNumber)).toThrow(StateLocationError);
    expect(() => stateBucketNameCandidates(projectId, 'not-a-number')).toThrow(StateLocationError);
  });
});

describe('state location rule', () => {
  it('a recorded location always wins', () => {
    expect(decideStateLocation({ bucket: 'p-soldeck-state', source: 'project' }))
      .toEqual({ kind: 'recorded', bucket: 'p-soldeck-state', source: 'project' });
    expect(decideStateLocation({ bucket: 'shared-bucket', source: 'legacy' }))
      .toEqual({ kind: 'recorded', bucket: 'shared-bucket', source: 'legacy' });
  });

  it('nothing recorded means a bucket in the project (SOLDECK_STATE_BUCKET only applies to targets recorded as legacy)', () => {
    expect(decideStateLocation(null)).toEqual({ kind: 'ensure' });
    expect(decideStateLocation({ bucket: null, source: null })).toEqual({ kind: 'ensure' });
    expect(legacyStateBucketFromEnv({ SOLDECK_STATE_BUCKET: '  shared  ' })).toBe('shared');
    expect(legacyStateBucketFromEnv({ SOLDECK_STATE_BUCKET: ' ' })).toBeNull();
  });
});

describe('state objects', () => {
  const object = { name: 'soldeck/o/e/default.tfstate', generation: '5', size: '10', crc32c: 'AAAA', md5Hash: 'BBBB' };

  it('matches content only when size, CRC32C and MD5 are all present and equal', () => {
    expect(sameStateObjectContent(object, { ...object, generation: '9' })).toBe(true);
    expect(sameStateObjectContent(object, { ...object, crc32c: 'XXXX' })).toBe(false);
    expect(sameStateObjectContent(object, { ...object, md5Hash: 'XXXX' })).toBe(false);
    expect(sameStateObjectContent(object, { ...object, size: '11' })).toBe(false);
    expect(sameStateObjectContent(object, { ...object, md5Hash: undefined })).toBe(false);
    expect(sameStateObjectContent(object, null)).toBe(false);
  });

  it('selects state, plans and the IAM ledger for each environment', () => {
    const selectors = stateObjectSelectors([{ organizationId: 'org', environmentId: 'env', projectId }]);
    expect(selectors.prefixes.some(prefix => prefix.startsWith('soldeck/org/env/'))).toBe(true);
    expect(selectors.prefixes.some(prefix => prefix.startsWith('soldeck-artifacts/plans/org/env/'))).toBe(true);
    expect(selectors.exact).toContain(`soldeck-artifacts/iam-ledger/org/env/${projectId}.json`);
  });
});

describe('system resource classification of state buckets', () => {
  const config = { ...systemResourceConfigFromEnv({}), stateBuckets: [`${projectId}-soldeck-state`, 'shared-legacy'] };
  const bucket = (name: string, labels?: Record<string, string>) =>
    classifySystemResource({ projectId, kind: 'bucket', name, labels }, config);

  it('classifies every recorded bucket and the env legacy bucket by exact name', () => {
    expect(bucket(`${projectId}-soldeck-state`)?.role).toBe('state_bucket');
    expect(bucket('shared-legacy')?.role).toBe('state_bucket');
    const envConfig = systemResourceConfigFromEnv({ SOLDECK_STATE_BUCKET: 'env-bucket' });
    expect(classifySystemResource({ projectId, kind: 'bucket', name: 'env-bucket' }, envConfig)?.role).toBe('state_bucket');
  });

  it('describes a bucket Soldeck moved its state away from as the previous location, deleting it asks first', () => {
    const moved = {
      ...systemResourceConfigFromEnv({ SOLDECK_STATE_BUCKET: `${projectId}-tfstate` }),
      stateBuckets: [`${projectId}-soldeck-state`],
      formerStateBuckets: { [`${projectId}-tfstate`]: `${projectId}-soldeck-state`, 'split-legacy': null },
    };
    const old = classifySystemResource({ projectId, kind: 'bucket', name: `${projectId}-tfstate` }, moved);
    expect(old).toEqual({
      role: 'former_state_bucket', label: 'Previous records location (kept)',
      reason: `Soldeck kept its records in this bucket before it moved them to ${projectId}-soldeck-state. It keeps a copy, and Soldeck no longer writes here. Deleting it loses that copy.`,
    });
    expect(old?.reason).not.toMatch(/holds Soldeck's records of every resource/);
    // Deleting it asks first (state_bucket), with the same reason.
    expect(systemResourceWarning(old!, 'delete this bucket')).toEqual({ code: 'state_bucket', message: old!.reason });
    // The new bucket keeps the "holds Soldeck's state" description.
    expect(classifySystemResource({ projectId, kind: 'bucket', name: `${projectId}-soldeck-state` }, moved))
      .toMatchObject({ role: 'state_bucket', reason: expect.stringMatching(/holds Soldeck's records of every resource/) });
    expect(classifySystemResource({ projectId, kind: 'bucket', name: 'split-legacy' }, moved)?.reason)
      .toMatch(/before it moved them to a new bucket\./);
    // A bucket some project still uses is never described as the previous location.
    expect(classifySystemResource({ projectId, kind: 'bucket', name: `${projectId}-soldeck-state` },
      { ...moved, formerStateBuckets: { [`${projectId}-soldeck-state`]: 'x' } })?.role).toBe('state_bucket');
  });

  it('says this project moved away when other projects still keep their state in the old bucket', () => {
    const shared = {
      ...systemResourceConfigFromEnv({}),
      stateBuckets: ['shared-legacy', `${projectId}-soldeck-state`],
      movedStateBuckets: { [projectId]: { from: 'shared-legacy', to: `${projectId}-soldeck-state` } },
    };
    const old = classifySystemResource({ projectId, kind: 'bucket', name: 'shared-legacy' }, shared);
    expect(old?.role).toBe('state_bucket');
    expect(old?.reason).toBe(`Soldeck's records for this project moved to ${projectId}-soldeck-state. Other projects connected to Soldeck still keep their records in this bucket, so deleting or emptying it would break Soldeck for them.`);
    expect(old?.reason).not.toMatch(/holds Soldeck's records of every resource/);
    // Seen from a project that still uses it, it is the live state bucket.
    expect(classifySystemResource({ projectId: 'other-project', kind: 'bucket', name: 'shared-legacy' }, shared)?.reason)
      .toMatch(/holds Soldeck's records of every resource/);
  });

  it('never matches by prefix', () => {
    expect(bucket(`${projectId}-soldeck-state-backup`)).toBeNull();
    expect(bucket(`${projectId}-soldeck-stat`)).toBeNull();
    expect(bucket('shared-legacy-2')).toBeNull();
    expect(bucket(`other-project-soldeck-state`)).toBeNull();
  });

  it('protects a bucket carrying the soldeck-system label', () => {
    expect(bucket('anything', { 'soldeck-system': 'true' })?.role).toBe('labelled');
  });

  it('recognises a state bucket by its labels alone (not recorded, not configured)', () => {
    const empty = systemResourceConfigFromEnv({});
    const labelOnly = (name: string, labels?: Record<string, string>) =>
      classifySystemResource({ projectId, kind: 'bucket', name, labels }, empty)?.role ?? null;
    // Any name, with the system label and the state purpose.
    expect(labelOnly('restored-tfstate', { 'soldeck-system': 'true', 'soldeck-purpose': 'soldeck-state' })).toBe('state_bucket');
    // The names Soldeck gives state buckets in this project, with the system label (buckets created before the purpose label).
    expect(labelOnly(`${projectId}-soldeck-state`, { 'soldeck-system': 'true' })).toBe('state_bucket');
    expect(labelOnly(`${projectId}-soldeck-state-0a1b2c3d`, { 'soldeck-system': 'true' })).toBe('state_bucket');
    // Neither label alone is enough, and the name must be this project's exact state bucket name.
    expect(labelOnly('restored-tfstate', { 'soldeck-purpose': 'soldeck-state' })).toBe('labelled');
    expect(labelOnly(`${projectId}-soldeck-state`)).toBeNull();
    expect(labelOnly(`${projectId}-soldeck-state-backup`, { 'soldeck-system': 'true' })).toBe('labelled');
    expect(labelOnly('other-project-soldeck-state', { 'soldeck-system': 'true' })).toBe('labelled');
    // The GitHub source purpose still wins over the generic rule.
    expect(labelOnly('src', { 'soldeck-system': 'true', 'soldeck-purpose': 'soldeck-github-app-source' })).toBe('github_source_bucket');
  });

  it('the bucket Soldeck creates is recognised as a state bucket from its labels', () => {
    expect(classifySystemResource({ projectId, kind: 'bucket', name: 'any-name', labels: stateBucketSettings().labels },
      systemResourceConfigFromEnv({}))?.role).toBe('state_bucket');
  });
});

type Call = { url: string; method: string; body?: unknown };

/** Fake operator token provider over an in-memory set of buckets. No network. */
function fakeStorage(buckets: Record<string, Record<string, unknown> | 'forbidden'>, policy: Record<string, unknown> = { etag: 'e1', bindings: [] }) {
  const calls: Call[] = [];
  const provider: StateBucketTokenProvider = {
    async requestJson<T>(project: string, url: string, init?: RequestInit): Promise<T> {
      expect(project).toBe(projectId);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });
      if (url.startsWith('https://cloudresourcemanager.googleapis.com/')) return { projectNumber } as T;
      const iam = /\/b\/([^/]+)\/iam/.exec(url);
      if (iam) {
        if (method === 'PUT') return body as T;
        return structuredClone(policy) as T;
      }
      if (method === 'POST' && url.startsWith(`${STORAGE}/b?project=`)) {
        const name = String(body.name);
        if (buckets[name]) throw new GcpApiError('exists', 409, url);
        buckets[name] = { ...body, projectNumber };
        return buckets[name] as T;
      }
      const name = decodeURIComponent(/\/b\/([^/?]+)/.exec(url)![1]);
      const existing = buckets[name];
      if (existing === 'forbidden') throw new GcpApiError('forbidden', 403, url);
      if (!existing) throw new GcpApiError('not found', 404, url);
      if (method === 'PATCH') {
        Object.assign(existing, body);
        return existing as T;
      }
      return existing as T;
    },
  };
  return { provider, calls };
}

const ours = (overrides: Record<string, unknown> = {}) => ({ ...stateBucketSettings(), projectNumber, location: 'europe-west1', ...overrides });

describe('ensureProjectStateBucket', () => {
  const target = { projectId, region: 'europe-west1' };

  it('creates a private, versioned, labelled bucket in the default region as the signed-in account, with no access change', async () => {
    const { provider, calls } = fakeStorage({});
    const result = await ensureProjectStateBucket(provider, target);
    expect(result).toEqual({ bucket: `${projectId}-soldeck-state`, created: true, projectNumber });

    const create = calls.find(call => call.method === 'POST')!;
    expect(create.url).toBe(`${STORAGE}/b?project=${projectId}`);
    expect(create.body).toEqual({
      name: `${projectId}-soldeck-state`,
      location: 'europe-west1',
      labels: { 'soldeck-system': 'true', 'soldeck-purpose': 'soldeck-state' },
      iamConfiguration: { uniformBucketLevelAccess: { enabled: true }, publicAccessPrevention: 'enforced' },
      versioning: { enabled: true },
      lifecycle: { rule: [{ action: { type: 'Delete' }, condition: { numNewerVersions: 20, isLive: false } }] },
    });
    expect(JSON.stringify(create.body)).not.toContain('managed-by');

    // No bucket or project access change (the account that created it can already use it), never a delete.
    expect(calls.some(call => call.url.includes('/iam'))).toBe(false);
    expect(calls.some(call => call.url.includes('cloudresourcemanager') && call.method !== 'GET')).toBe(false);
    expect(calls.some(call => call.method === 'DELETE')).toBe(false);
  });

  it('reuses an existing bucket of ours without creating or changing anything', async () => {
    const { provider, calls } = fakeStorage({ [`${projectId}-soldeck-state`]: ours() });
    await expect(ensureProjectStateBucket(provider, target))
      .resolves.toMatchObject({ bucket: `${projectId}-soldeck-state`, created: false });
    expect(calls.some(call => call.method === 'POST' || call.method === 'PUT' || call.method === 'PATCH')).toBe(false);
  });

  it('skips a name taken by another project or without our label and uses the suffixed name', async () => {
    const [, second] = stateBucketNameCandidates(projectId, projectNumber);
    for (const taken of [ours({ projectNumber: '999' }), ours({ labels: {} }), 'forbidden' as const]) {
      const { provider, calls } = fakeStorage({ [`${projectId}-soldeck-state`]: taken });
      await expect(ensureProjectStateBucket(provider, target)).resolves.toMatchObject({ bucket: second, created: true });
      expect(calls.filter(call => call.method === 'PATCH')).toHaveLength(0);
    }
  });

  it('refuses a labelled bucket in this project that is public or unversioned', async () => {
    for (const unsafe of [
      ours({ versioning: { enabled: false } }),
      ours({ iamConfiguration: { uniformBucketLevelAccess: { enabled: true }, publicAccessPrevention: 'inherited' } }),
      ours({ iamConfiguration: { uniformBucketLevelAccess: { enabled: false }, publicAccessPrevention: 'enforced' } }),
    ]) {
      const { provider, calls } = fakeStorage({ [`${projectId}-soldeck-state`]: unsafe });
      await expect(ensureProjectStateBucket(provider, target)).rejects.toMatchObject({ code: 'unsafe_existing' });
      expect(calls.some(call => call.method !== 'GET')).toBe(false);
    }
  });

  it('puts back only a drifted old-version cleanup rule', async () => {
    const { provider, calls } = fakeStorage({ [`${projectId}-soldeck-state`]: ours({ lifecycle: { rule: [] } }) });
    await expect(ensureProjectStateBucket(provider, target)).resolves.toMatchObject({ created: false });
    expect(calls.filter(call => call.method === 'PATCH').map(call => call.body)).toEqual([{ lifecycle: stateBucketSettings().lifecycle }]);
  });

  it('reports name_unavailable when every name is taken', async () => {
    const names = stateBucketNameCandidates(projectId, projectNumber);
    const { provider } = fakeStorage(Object.fromEntries(names.map(name => [name, ours({ projectNumber: '1' })])));
    await expect(ensureProjectStateBucket(provider, target)).rejects.toMatchObject({ code: 'name_unavailable' });
  });

  it('a refused create names storage.buckets.create in plain words', async () => {
    const provider: StateBucketTokenProvider = {
      async requestJson<T>(_project: string | null, url: string, init?: RequestInit): Promise<T> {
        if (url.startsWith('https://cloudresourcemanager')) return { projectNumber } as T;
        if ((init?.method ?? 'GET') === 'GET') throw new GcpApiError('not found', 404, url);
        throw new GcpApiError('forbidden', 403, url);
      },
    };
    const error = await ensureProjectStateBucket(provider, target).catch(caught => caught);
    expect(error).toBeInstanceOf(StateLocationError);
    expect(error.code).toBe('permission_denied');
    expect(error.message).toContain(`Your Google account doesn't have storage.buckets.create in ${projectId}`);
    expect(error.message).not.toMatch(/gcloud|roles\/|operator/);
  });

  it('the note shown when Soldeck created the bucket', () => {
    expect(stateBucketCreatedNote('p-soldeck-state', 'p'))
      .toBe('Soldeck created the bucket p-soldeck-state in p to keep its record of what it creates. It is private.');
  });
});

describe('GcpStateStorage', () => {
  it('copies with a pinned source generation and has no delete method', async () => {
    const urls: string[] = [];
    const provider: StateBucketTokenProvider = {
      async requestJson<T>(project: string | null, url: string): Promise<T> {
        expect(project).toBeNull();
        urls.push(url);
        return { done: true, resource: { name: 'a', generation: '7', size: '1', crc32c: 'c', md5Hash: 'm' } } as T;
      },
    };
    const storage = new GcpStateStorage(provider);
    await storage.copyObject('src', { name: 'a', generation: '3', size: '1' }, 'dst');
    const url = new URL(urls[0]);
    expect(url.pathname).toContain('/b/src/o/a/rewriteTo/b/dst/o/a');
    expect(url.searchParams.get('sourceGeneration')).toBe('3');
    expect(url.searchParams.get('ifSourceGenerationMatch')).toBe('3');
    expect('deleteObject' in storage).toBe(false);
  });
});
