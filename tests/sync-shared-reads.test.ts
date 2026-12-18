import { describe, expect, test } from 'vitest';
import { apiOffCoverage } from '../packages/gcp/src/gcp-project-inventory';
import { GcpExternalResourceDiscoveryAdapter } from '../packages/gcp/src/gcp-discovery-adapter';
import { GcpUserTokenProvider } from '../packages/gcp/src/gcp-token-provider';
import { discoverGcpProjectArchitecture } from '../apps/worker/src/gcp-project-architecture';
import { SyncReads } from '../packages/gcp/src/gcp-sync-reads';
import before from './fixtures/sync-before-shared-reads.json';
import { runSync, SYNC_ACCOUNT, SYNC_PROJECT, SYNC_SCENARIOS, syncGoogle, type SyncScenario } from './sync-google-fake';

const code = { TokenProvider: GcpUserTokenProvider, Adapter: GcpExternalResourceDiscoveryAdapter,
  discover: discoverGcpProjectArchitecture, SyncReads } as never;
const recorded = before as Record<string, { requests: number; seen: unknown }>;

/**
 * `fixtures/sync-before-shared-reads.json` is what one sync showed, and how many requests it sent,
 * with the code before the inventory scan and the project map shared their reads: the same
 * `runSync` over the same fake answers, run on that code. The sync must show the same now, apart
 * from the corrections `corrected` names.
 */
describe('one sync reads each listing once and shows what it showed before', () => {
  test.each(Object.keys(SYNC_SCENARIOS))('%s', async name => {
    const { seen, sent, failed } = await runSync(code, SYNC_SCENARIOS[name]!);
    // `cpuAlwaysAllocated` of a service is read since the recording (the cost of minimum instances needs it).
    const comparable = JSON.parse(JSON.stringify(seen, (key, value) => key === 'cpuAlwaysAllocated' ? undefined : value));
    expect(comparable).toEqual(corrected(recorded[name]!.seen, SYNC_SCENARIOS[name]!));
    // No listing is asked twice, apart from one Google failed in a way a retry may mend (503 here):
    // the other scan asks again, as it would have alone (and each retry counts).
    const repeated = sent.filter((request, index) => sent.indexOf(request) !== index);
    expect(repeated.filter(request => !failed.has(request))).toEqual([]);
    expect(sent.length).toBeLessThan(recorded[name]!.requests);
  });

  test('the typical project: the map reads no Cloud Run region the inventory scan did not', async () => {
    const { sent } = await runSync(code, SYNC_SCENARIOS.typical!);
    const runRegionReads = sent.filter(request => /run\.googleapis\.com\/v2\/projects\/[^/]+\/locations\/[a-z]+-[a-z]+\d+\//.test(request));
    // Jobs in each of the 6 listed regions and in us-east7, which only the all-regions list names; services only in the 2 closed regions.
    expect(runRegionReads.filter(request => request.endsWith('/jobs'))).toHaveLength(7);
    expect(runRegionReads.filter(request => request.endsWith('/services')).sort()).toEqual([
      `GET https://run.googleapis.com/v2/projects/${SYNC_PROJECT}/locations/me-central2/services`,
      `GET https://run.googleapis.com/v2/projects/${SYNC_PROJECT}/locations/us-east7/services`,
    ]);
    expect(sent.filter(request => request.includes('serviceusage.googleapis.com'))).toHaveLength(1);
  });

  test('an API that is off is not asked at all; it shows as off, with how to turn it on', async () => {
    const { sent, seen } = await runSync(code, SYNC_SCENARIOS['run, scheduler and vpc access off']!);
    for (const api of ['run', 'cloudscheduler', 'vpcaccess', 'container']) {
      expect(sent.filter(request => request.includes(`//${api}.googleapis.com/`))).toEqual([]);
    }
    const coverage = (seen as { map: { coverage: Array<{ source: string; reason?: string }> } }).map.coverage;
    for (const source of ['vpcaccess.connectors', 'run.services', 'run.jobs']) {
      expect(coverage.find(entry => entry.source === source)).toMatchObject({ status: 'unavailable', reason: 'api_disabled', count: 0 });
    }
    const inventory = (seen as Seen).inventory.coverage;
    expect(inventory.filter(entry => entry.status === 'unavailable')).toEqual([
      { resourceType: 'service', scope: '*', status: 'unavailable', count: 0, service: 'run.googleapis.com',
        enableCommand: `gcloud services enable run.googleapis.com --project=${SYNC_PROJECT}`,
        message: `Cloud Run services were not read: the run.googleapis.com API is turned off in this project. Turn it on in APIs & Services (or: gcloud services enable run.googleapis.com --project=${SYNC_PROJECT}), then sync again.` },
      { resourceType: 'job', scope: '*', status: 'unavailable', count: 0, service: 'run.googleapis.com',
        enableCommand: `gcloud services enable run.googleapis.com --project=${SYNC_PROJECT}`,
        message: `Cloud Run jobs were not read: the run.googleapis.com API is turned off in this project. Turn it on in APIs & Services (or: gcloud services enable run.googleapis.com --project=${SYNC_PROJECT}), then sync again.` },
    ]);
  });

  /** Every API the sync reads, off, answered by Google itself (Service Usage unreadable), in both error formats. */
  test.each([false, true])('every API that is off shows as off, never as refused or partial (older error format: %s)', async olderErrorFormat => {
    const apis = ['run.googleapis.com', 'cloudscheduler.googleapis.com', 'vpcaccess.googleapis.com', 'container.googleapis.com',
      'compute.googleapis.com', 'sqladmin.googleapis.com', 'secretmanager.googleapis.com', 'dns.googleapis.com', 'storage.googleapis.com'];
    const { seen } = await runSync(code, { disabled: apis, serviceUsageDenied: true, olderErrorFormat });
    const { inventory, map } = seen as Seen;
    for (const entry of map.coverage) expect(entry, entry.source).toMatchObject({ status: 'unavailable', reason: 'api_disabled', count: 0 });
    for (const entry of inventory.coverage) {
      // Cloud Scheduler off holds no schedules: complete and empty, as before.
      if (entry.resourceType === 'schedule') expect(entry).toMatchObject({ status: 'complete', count: 0 });
      else expect(entry, entry.resourceType).toEqual(apiOffCoverage(entry.resourceType as never, '*', INVENTORY_APIS[entry.resourceType]!, SYNC_PROJECT));
    }
  });

  test('only an answer that says the API is off counts as off: the reason decides, not a word in the message', async () => {
    const google = syncGoogle(SYNC_SCENARIOS.typical);
    const refusal = (body: object) => new Response(JSON.stringify(body), { status: 403, headers: { 'Content-Type': 'application/json' } });
    // A refusal whose sentence happens to say "it is disabled" (ErrorInfo reason IAM_PERMISSION_DENIED), and Cloud
    // Storage off in the older format with no ErrorInfo, naming storage-api.googleapis.com in its activation link.
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('//sqladmin.googleapis.com/')) {
        return refusal({ error: { code: 403, status: 'PERMISSION_DENIED',
          message: "Permission 'cloudsql.instances.list' denied: the key used for this request belongs to a service account and it is disabled.",
          details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'IAM_PERMISSION_DENIED', domain: 'cloudsql.googleapis.com',
            metadata: { permission: 'cloudsql.instances.list' } }] } });
      }
      if (url.includes('//storage.googleapis.com/storage/v1/b?')) {
        const message = 'Access Not Configured. Cloud Storage JSON API has not been used in project 204918273645 before or it is disabled. '
          + 'Enable it by visiting https://console.developers.google.com/apis/api/storage-api.googleapis.com/overview?project=204918273645 then retry.';
        return refusal({ error: { code: 403, message, errors: [{ message, domain: 'usageLimits', reason: 'accessNotConfigured' }] } });
      }
      return google.fetchImpl(input, init);
    }) as typeof fetch;
    const tokens = new GcpUserTokenProvider({ fetchImpl, accessToken: 't', account: SYNC_ACCOUNT, readRetry: { delaysMs: [] } });
    const scan = await new GcpExternalResourceDiscoveryAdapter({}, tokens).discoverExternalResources(
      { id: 't', organizationId: 'o', projectId: SYNC_PROJECT, defaultRegion: 'us-central1' } as never);
    expect(scan.coverage.find(entry => entry.resourceType === 'database')).toMatchObject({
      status: 'denied', message: 'Permission to list resources was denied.' });
    expect(scan.coverage.find(entry => entry.resourceType === 'bucket')).toEqual(
      apiOffCoverage('bucket', '*', 'storage-api.googleapis.com', SYNC_PROJECT));
  });

  test('when Service Usage cannot be read, every API is asked as before', async () => {
    const { sent } = await runSync(code, SYNC_SCENARIOS['service usage unreadable']!);
    expect(sent.filter(request => request.includes('//cloudscheduler.googleapis.com/'))).toHaveLength(1);
    expect(sent.filter(request => request.includes('//container.googleapis.com/'))).toHaveLength(1);
  });
});

type Seen = {
  inventory: { coverage: Array<{ resourceType: string; scope: string; status: string; message: string | null }> };
  map: { coverage: Array<{ source: string; status: string; count: number; issues?: Array<{ reason?: string; message: string }> } & Record<string, unknown>> };
};

/** The API each inventory kind is listed with. */
const INVENTORY_APIS: Record<string, string> = {
  service: 'run.googleapis.com', job: 'run.googleapis.com', database: 'sqladmin.googleapis.com',
  secret: 'secretmanager.googleapis.com', bucket: 'storage.googleapis.com',
};

/**
 * What the code before showed, with the intended corrections:
 * 1. A map source no longer names the same issue twice. Before, with Cloud Run off or refused,
 *    "could not read which regions Cloud Run names as unreachable" appeared twice under each Cloud
 *    Run source: services and jobs added it to the one issue list they shared.
 * 2. An API that is off shows as off. Before, with Cloud Run off, the map showed Cloud Run services
 *    and jobs as "partial" with an extra "could not read which regions" issue, and the inventory said
 *    "Permission to list resources was denied." Now the map shows them as unavailable (`api_disabled`)
 *    like every other API that is off, and the inventory says the API is off and how to turn it on.
 *    (Cloud Scheduler off stays complete and empty, as before: it can hold nothing then.)
 */
function corrected(recordedSeen: unknown, scenario: SyncScenario): unknown {
  const copy = structuredClone(recordedSeen) as Seen;
  const off = new Set(scenario.disabled ?? []);
  copy.map.coverage = copy.map.coverage.map(entry => {
    const issues = entry.issues?.filter((issue, index, all) =>
      all.findIndex(other => JSON.stringify(other) === JSON.stringify(issue)) === index);
    const disabled = issues?.find(issue => issue.reason === 'api_disabled');
    if (disabled && entry.status === 'partial' && entry.count === 0) {
      return { source: entry.source, count: 0, ...disabled, issues: [disabled] } as unknown as typeof entry;
    }
    return issues ? { ...entry, issues } : entry;
  });
  for (const entry of copy.inventory.coverage) {
    const api = INVENTORY_APIS[entry.resourceType];
    if (api && off.has(api) && entry.status === 'denied') Object.assign(entry, apiOffCoverage(entry.resourceType as never, entry.scope, api, SYNC_PROJECT));
  }
  return copy;
}

describe('SyncReads', () => {
  const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

  test('the two scans of one sync share their reads; two syncs of the same project close together do not', async () => {
    const google = syncGoogle();
    const tokens = new GcpUserTokenProvider({ fetchImpl: google.fetchImpl, accessToken: 'fake-access-token', account: SYNC_ACCOUNT });
    const reads = new SyncReads(tokens);
    const url = `https://sqladmin.googleapis.com/v1/projects/${SYNC_PROJECT}/instances`;
    const read = (session: Awaited<ReturnType<SyncReads['join']>>) => (session ?? tokens).requestJson(SYNC_PROJECT, url);
    const first = await reads.join(SYNC_PROJECT, 'inventory', 'sync-1');
    const second = await reads.join(SYNC_PROJECT, 'inventory', 'sync-2');
    expect(first).toBeDefined();
    expect(second).not.toBe(first);
    await Promise.all([read(first), read(second)]);
    expect(await reads.join(SYNC_PROJECT, 'architecture', 'sync-1')).toBe(first);
    expect(await reads.join(SYNC_PROJECT, 'architecture', 'sync-2')).toBe(second);
    await Promise.all([read(first), read(second)]);
    // One read per sync, not one per project.
    expect(google.sent.filter(request => request.endsWith('/instances'))).toHaveLength(2);
  });

  test('a scan without a sync id, a retried scan and a scan after the window read alone', async () => {
    let now = 0;
    const reads = new SyncReads(new GcpUserTokenProvider({ fetchImpl: syncGoogle().fetchImpl, accessToken: 't', account: SYNC_ACCOUNT }),
      { now: () => now, shareWindowMs: 1000 });
    expect(await reads.join(SYNC_PROJECT, 'inventory')).toBeUndefined();
    const sync = await reads.join(SYNC_PROJECT, 'inventory', 'sync-1');
    expect(sync).toBeDefined();
    expect(await reads.join(SYNC_PROJECT, 'inventory', 'sync-1')).toBeUndefined();
    now = 2000;
    expect(await reads.join(SYNC_PROJECT, 'architecture', 'sync-1')).toBeUndefined();
  });

  test('a scan never gets answers read as another account: a sign-in change between the two scans, or an unknown account', async () => {
    let account: string | null = 'first@example.com';
    const google = syncGoogle();
    const tokens = new GcpUserTokenProvider({ fetchImpl: google.fetchImpl, accessToken: 't' });
    const client = Object.assign(Object.create(tokens) as GcpUserTokenProvider, { signedInAccount: async () => account });
    const reads = new SyncReads(client);
    const first = await reads.join(SYNC_PROJECT, 'inventory', 'sync-1');
    expect(first).toBeDefined();
    account = 'second@example.com';
    expect(await reads.join(SYNC_PROJECT, 'architecture', 'sync-1')).not.toBe(first);
    account = null;
    expect(await reads.join(SYNC_PROJECT, 'inventory', 'sync-2')).toBeUndefined();
  });

  test.each([
    ['a 503 a retry may mend: the other scan asks again', 503, 2],
    ['a definite refusal (403): the same on every try, kept for the sync', 403, 1],
  ])('a failed read, %s', async (_label, status, expectedCalls) => {
    let calls = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
      if (String(input).includes('serviceusage')) return answer({ services: [{ config: { name: 'sqladmin.googleapis.com' }, state: 'ENABLED' }] });
      calls++;
      return calls === 1
        ? new Response(JSON.stringify({ error: { code: status, message: status === 503 ? 'The service is currently unavailable.' : 'The caller does not have permission',
          status: status === 503 ? 'UNAVAILABLE' : 'PERMISSION_DENIED' } }), { status })
        : answer({ items: [{ name: 'main-db' }] });
    }) as typeof fetch;
    // No waits between tries: the first read gives up after its one try, as a read would after all of its tries.
    const tokens = new GcpUserTokenProvider({ fetchImpl, accessToken: 't', account: SYNC_ACCOUNT, readRetry: { delaysMs: [] } });
    const session = (await new SyncReads(tokens).join('p', 'inventory', 's'))!;
    const url = 'https://sqladmin.googleapis.com/v1/projects/p/instances';
    await expect(session.requestJson('p', url)).rejects.toMatchObject({ status: status === 503 ? 503 : 403 });
    const again = session.requestJson('p', url);
    if (expectedCalls === 2) await expect(again).resolves.toEqual({ items: [{ name: 'main-db' }] });
    else await expect(again).rejects.toMatchObject({ status: 403 });
    expect(calls).toBe(expectedCalls);
  });

  test('two syncs of the same project close together do not share reads (whole sync)', async () => {
    const google = syncGoogle(SYNC_SCENARIOS.typical);
    const tokens = new GcpUserTokenProvider({ fetchImpl: google.fetchImpl, accessToken: 't', account: SYNC_ACCOUNT, readRetry: { delaysMs: [] } });
    const reads = new SyncReads(tokens);
    const target = { id: 't', organizationId: 'o', projectId: SYNC_PROJECT, defaultRegion: 'us-central1' } as never;
    const adapter = new GcpExternalResourceDiscoveryAdapter({}, tokens, reads);
    // Both inventory scans start first, then both maps: each map must join its own sync, not the latest one.
    await Promise.all([
      ...['sync-1', 'sync-2'].map(syncId => adapter.discoverExternalResources(target, { syncId })),
      ...['sync-1', 'sync-2'].map(syncId => discoverGcpProjectArchitecture(tokens, SYNC_PROJECT, reads, syncId)),
    ]);
    const sqlReads = google.sent.filter(request => request.endsWith(`/projects/${SYNC_PROJECT}/instances`));
    expect(sqlReads).toHaveLength(2);
    expect(google.sent.filter(request => request.includes('//run.googleapis.com/') && request.endsWith('/locations/us-central1/jobs'))).toHaveLength(2);
  });

  test('each reader gets its own copy of a shared answer', async () => {
    const fetchImpl = (async (input: string | URL | Request) => String(input).includes('serviceusage')
      ? answer({ services: [{ config: { name: 'sqladmin.googleapis.com' }, state: 'ENABLED' }] })
      : answer({ items: [{ name: 'a' }] })) as typeof fetch;
    const session = (await new SyncReads(new GcpUserTokenProvider({ fetchImpl, accessToken: 't', account: SYNC_ACCOUNT })).join('p', 'inventory', 's'))!;
    const one = await session.requestJson<{ items: Array<{ name: string }> }>('p', 'https://sqladmin.googleapis.com/v1/projects/p/instances');
    one.items[0]!.name = 'changed';
    const two = await session.requestJson<{ items: Array<{ name: string }> }>('p', 'https://sqladmin.googleapis.com/v1/projects/p/instances');
    expect(two.items[0]!.name).toBe('a');
  });

  test('writes, other projects and requests with their own headers are never shared', async () => {
    const sent: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      sent.push(`${init?.method ?? 'GET'} ${String(input)}`);
      return answer({});
    }) as typeof fetch;
    const session = (await new SyncReads(new GcpUserTokenProvider({ fetchImpl, accessToken: 't', account: SYNC_ACCOUNT })).join('p', 'inventory', 's'))!;
    for (let i = 0; i < 2; i++) {
      await session.requestJson('p', 'https://run.googleapis.com/v2/projects/p/locations/us-central1/jobs/x:run', { method: 'POST', body: '{}' });
      await session.requestJson('other', 'https://sqladmin.googleapis.com/v1/projects/other/instances');
      await session.requestJson('p', 'https://sqladmin.googleapis.com/v1/projects/p/instances', { headers: { 'X-Test': '1' } });
    }
    expect(sent.filter(request => !request.includes('serviceusage'))).toHaveLength(6);
  });

  test('a reader that stops waiting gets its own abort; the other reader still gets the answer', async () => {
    let release!: () => void;
    const fetchImpl = (async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return answer({ items: [] });
    }) as typeof fetch;
    const reads = new SyncReads(new GcpUserTokenProvider({ fetchImpl, accessToken: 't', account: SYNC_ACCOUNT }));
    const session = (await reads.join('p', 'inventory', 's'))!;
    const url = 'https://storage.googleapis.com/storage/v1/b?project=p';
    const stop = new AbortController();
    const aborted = session.requestJson('p', url, { signal: stop.signal });
    const waiting = session.requestJson('p', url);
    stop.abort(new Error('time limit'));
    await expect(aborted).rejects.toThrow('time limit');
    await new Promise(resolve => setTimeout(resolve, 0));
    release();
    await expect(waiting).resolves.toEqual({ items: [] });
  });
});
