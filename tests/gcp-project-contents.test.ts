import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { GcpExternalResourceDiscoveryAdapter } from '../packages/gcp/src/gcp-discovery-adapter';
import type { GcpFetch } from '../packages/gcp/src/gcp-token-provider';
import { resetQuotaProjectMemory, userCredentials } from '../packages/gcp/src/gcp-user-credentials';

/*
 * What "Delete project" reads from Google Cloud: the same listings as a sync, read-only, but every
 * bucket is looked into for Soldeck's records (a sync stops after the first 50).
 */

const PROJECT = 'contents-demo-proj';

beforeEach(() => {
  resetQuotaProjectMemory();
  vi.spyOn(userCredentials, 'getAccessToken').mockResolvedValue('user-token-123');
  vi.spyOn(userCredentials, 'signedInAccount').mockResolvedValue('you@example.com');
});
afterEach(() => { vi.restoreAllMocks(); });

function simulatedGoogle(bucketCount: number, holds: (name: string) => boolean | 'error') {
  const methods: string[] = [];
  const fetchImpl: GcpFetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    methods.push(init?.method ?? 'GET');
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (url.hostname === 'cloudresourcemanager.googleapis.com') return json({ projectId: PROJECT });
    if (url.hostname === 'cloudscheduler.googleapis.com') return json({});
    if (url.hostname === 'storage.googleapis.com') {
      const probe = /^\/storage\/v1\/b\/([^/]+)\/o$/.exec(url.pathname);
      if (probe) {
        const answer = holds(decodeURIComponent(probe[1]!));
        if (answer === 'error') return json({ error: { code: 403, message: 'denied' } }, 403);
        return json(answer && url.searchParams.get('prefix') === 'soldeck/' ? { items: [{ name: 'soldeck/o/e/default.tfstate' }] } : {});
      }
      return json({ items: Array.from({ length: bucketCount }, (_, index) => ({ name: `bucket-${String(index).padStart(3, '0')}`, location: 'EU' })) });
    }
    if (url.pathname.endsWith('/locations')) return json({ locations: [] });
    if (url.pathname.endsWith('/services')) return json({ services: [] });
    if (url.pathname.endsWith('/instances')) return json({ items: [] });
    if (url.pathname.endsWith('/secrets')) return json({ secrets: [] });
    throw new Error(`Unexpected request: ${url}`);
  };
  return { fetchImpl, methods };
}

test('every bucket is looked into for Soldeck records, past the first 50; one that cannot be looked into says so; only reads are sent', async () => {
  const { fetchImpl, methods } = simulatedGoogle(70, name => name === 'bucket-065' ? true : name === 'bucket-066' ? 'error' : false);
  const scan = await new GcpExternalResourceDiscoveryAdapter({ fetchImpl })
    .readProjectContents({ projectId: PROJECT, defaultRegion: 'europe-west1' });
  const buckets = scan.resources.filter(resource => resource.resourceType === 'bucket');
  expect(buckets).toHaveLength(70);
  expect(buckets.filter(bucket => bucket.metadata.holdsSoldeckState === true).map(bucket => bucket.nativeName)).toEqual(['bucket-065']);
  expect(buckets.filter(bucket => bucket.metadata.holdsSoldeckStateUnknown === true).map(bucket => bucket.nativeName)).toEqual(['bucket-066']);
  expect(new Set(methods)).toEqual(new Set(['GET']));

  // A sync still stops after 50 buckets: the deletion dialog is the one place that must see them all.
  const sync = await new GcpExternalResourceDiscoveryAdapter({ fetchImpl: simulatedGoogle(70, name => name === 'bucket-065').fetchImpl })
    .discoverExternalResources({ id: 't', organizationId: 'o', projectId: PROJECT, displayName: 'D', defaultRegion: 'europe-west1', status: 'healthy', diagnostics: [] });
  expect(sync.resources.find(resource => resource.nativeName === 'bucket-065')?.metadata.holdsSoldeckState).toBeUndefined();
});
