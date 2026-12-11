/**
 * A fake Google Cloud for one project sync (inventory scan and project map), answering as Google
 * does. Shapes are modelled on live read-only answers of a test project and Google's REST
 * references:
 * - Cloud Run Admin v1 `locations.list` (`name`, `labels`, `locationId`, `displayName`), v2
 *   `services.list` over `locations/-` with `unreachable` naming regions it could not read, v2
 *   `jobs.list` per region (`{}` when empty; there is no list over all regions: `locations/-/jobs`
 *   answers 400 INVALID_ARGUMENT).
 * - A region closed to the project: 403 PERMISSION_DENIED with ErrorInfo LOCATION_POLICY_VIOLATED
 *   and "Permission denied on 'locations/<region>' (or it may not exist)." The Cloud Run locations
 *   list names some closed regions (live: me-central2) and leaves out others.
 * - An API that is off: 403 PERMISSION_DENIED with ErrorInfo SERVICE_DISABLED for every read of it,
 *   its locations list included (live: Workflows, Cloud Functions, Kubernetes Engine, Cloud DNS).
 * - A permission refusal: 403 PERMISSION_DENIED with ErrorInfo IAM_PERMISSION_DENIED.
 * - Service Usage v1 `services.list` with `filter=state:ENABLED` and a field mask.
 * - Cloud Scheduler v1 and Serverless VPC Access v1 `locations.list` (`name`, `labels`,
 *   `locationId`) and their per-region lists; Cloud SQL Admin `instances.list` (`items`); Secret
 *   Manager (`secrets`, `totalSize`, names with the project number); Cloud Storage (`kind`, `items`);
 *   Compute Engine global lists and aggregated lists with NO_RESULTS_ON_PAGE warnings.
 */
import { EU_ONLY_POLICY, NO_LOCATION_POLICY } from './location-policy-answers';

export const SYNC_PROJECT = 'sync-fake-project';
/** The signed-in account of the sync. */
export const SYNC_ACCOUNT = 'someone@example.com';
const NUMBER = '204918273645';

export interface SyncScenario {
  /** Whether a location policy limits the project (`constraints/gcp.resourceLocations`). */
  policy?: 'none' | 'limits';
  /** APIs that are off in the project. */
  disabled?: string[];
  /** APIs the account may not list. */
  denied?: string[];
  /** Service Usage cannot be read (the account lacks `serviceusage.services.list`). */
  serviceUsageDenied?: boolean;
  /** Cloud Run's list over all regions answers 503 every time. */
  wildcardDown?: boolean;
  /**
   * APIs that are off answer in the older error format, without an ErrorInfo: `errors[]` with
   * `reason: 'accessNotConfigured'`, `domain: 'usageLimits'` (Cloud Storage JSON API error reference).
   */
  olderErrorFormat?: boolean;
}

const API_TITLES: Record<string, string> = {
  'run.googleapis.com': 'Cloud Run Admin API', 'cloudscheduler.googleapis.com': 'Cloud Scheduler API',
  'vpcaccess.googleapis.com': 'Serverless VPC Access API', 'container.googleapis.com': 'Kubernetes Engine API',
  'compute.googleapis.com': 'Compute Engine API', 'sqladmin.googleapis.com': 'Cloud SQL Admin API',
  'secretmanager.googleapis.com': 'Secret Manager API', 'dns.googleapis.com': 'Cloud DNS API',
  'storage.googleapis.com': 'Cloud Storage API',
};

const RUN_LOCATIONS = ['asia-east1', 'europe-west1', 'me-central2', 'us-central1', 'us-east1', 'us-west1'];
/** Closed to the project: me-central2 is in the Cloud Run locations list, us-east7 is not (as live). */
const CLOSED = new Set(['me-central2', 'us-east7']);
const SCHEDULER_LOCATIONS = ['europe-west1', 'us-central1', 'us-east1'];
const VPC_LOCATIONS = ['europe-west1', 'me-central2', 'us-central1'];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=UTF-8' } });
}

function errorInfo(code: number, status: string, message: string, reason: string, domain: string, metadata: Record<string, string>) {
  return json({ error: { code, message, status, details: [
    { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain, metadata },
  ] } }, code);
}

function serviceDisabled(api: string, olderFormat = false) {
  const title = API_TITLES[api] ?? api;
  if (olderFormat) {
    const message = `Access Not Configured. ${title} has not been used in project ${NUMBER} before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/${api}/overview?project=${NUMBER} then retry.`;
    return json({ error: { code: 403, message, errors: [{ message, domain: 'usageLimits', reason: 'accessNotConfigured',
      extendedHelp: 'https://console.developers.google.com' }] } }, 403);
  }
  return errorInfo(403, 'PERMISSION_DENIED',
    `${title} has not been used in project ${NUMBER} before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/${api}/overview?project=${NUMBER} then retry. If you enabled this API recently, wait a few minutes for the action to propagate to our systems and retry.`,
    'SERVICE_DISABLED', 'googleapis.com', { service: api, serviceTitle: title, consumer: `projects/${NUMBER}`,
      activationUrl: `https://console.developers.google.com/apis/api/${api}/overview?project=${NUMBER}`, containerInfo: NUMBER });
}

function closedRegion(region: string, api: string) {
  return errorInfo(403, 'PERMISSION_DENIED', `Permission denied on 'locations/${region}' (or it may not exist).`,
    'LOCATION_POLICY_VIOLATED', 'googleapis.com', { service: api, consumer: `projects/${NUMBER}` });
}

function locations(api: string, ids: string[]) {
  return { locations: ids.map(locationId => ({
    name: `projects/${SYNC_PROJECT}/locations/${locationId}`,
    labels: api === 'run.googleapis.com' ? { 'run.googleapis.com/supportsEphemeralDisk': 'true' } : { 'cloud.googleapis.com/region': locationId },
    locationId,
    ...(api === 'run.googleapis.com' && { displayName: locationId }),
  })) };
}

function service(region: string, name: string) {
  const full = `projects/${SYNC_PROJECT}/locations/${region}/services/${name}`;
  return {
    name: full, uid: `uid-${name}`, generation: '3', labels: { team: 'web' },
    createTime: '2026-10-01T10:00:00.000000Z', updateTime: '2026-11-20T09:30:00.000000Z',
    creator: 'someone@example.com', lastModifier: 'someone@example.com', ingress: 'INGRESS_TRAFFIC_ALL', launchStage: 'GA',
    template: {
      scaling: { maxInstanceCount: 20 }, timeout: '300s', serviceAccount: `runner@${SYNC_PROJECT}.iam.gserviceaccount.com`,
      maxInstanceRequestConcurrency: 80,
      containers: [{ image: `us-docker.pkg.dev/${SYNC_PROJECT}/apps/${name}:v3`,
        resources: { limits: { cpu: '1000m', memory: '512Mi' }, cpuIdle: true, startupCpuBoost: true },
        ports: [{ name: 'http1', containerPort: 8080 }],
        env: [{ name: 'DATABASE_PASSWORD', valueSource: { secretKeyRef: { secret: 'db-password', version: 'latest' } } }] }],
      volumes: [{ name: 'cloudsql', cloudSqlInstance: { instances: [`${SYNC_PROJECT}:us-central1:main-db`] } }],
    },
    traffic: [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST', percent: 100 }],
    observedGeneration: '3', terminalCondition: { type: 'Ready', state: 'CONDITION_SUCCEEDED', lastTransitionTime: '2026-11-20T09:31:00Z' },
    conditions: [{ type: 'RoutesReady', state: 'CONDITION_SUCCEEDED', lastTransitionTime: '2026-11-20T09:31:00Z' }],
    latestReadyRevision: `${full}/revisions/${name}-00003-abc`, latestCreatedRevision: `${full}/revisions/${name}-00003-abc`,
    trafficStatuses: [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST', percent: 100 }],
    uri: `https://${name}-${NUMBER}.${region}.run.app`, urls: [`https://${name}-${NUMBER}.${region}.run.app`],
    reconciling: false, etag: '"CK3x7LoGEJjj3i8/cHJvamVjdHMv"',
  };
}

function job(region: string, name: string) {
  return {
    name: `projects/${SYNC_PROJECT}/locations/${region}/jobs/${name}`, uid: `uid-${name}`, generation: '2',
    createTime: '2026-10-02T10:00:00.000000Z', updateTime: '2026-11-21T09:30:00.000000Z', launchStage: 'GA',
    template: { taskCount: 1, template: { maxRetries: 3, timeout: '600s', serviceAccount: `runner@${SYNC_PROJECT}.iam.gserviceaccount.com`,
      containers: [{ image: `us-docker.pkg.dev/${SYNC_PROJECT}/apps/${name}:v2`, resources: { limits: { cpu: '1000m', memory: '512Mi' } } }] } },
    observedGeneration: '2', terminalCondition: { type: 'Ready', state: 'CONDITION_SUCCEEDED', lastTransitionTime: '2026-11-21T09:31:00Z' },
    conditions: [], executionCount: 4,
    latestCreatedExecution: { name: `projects/${SYNC_PROJECT}/locations/${region}/jobs/${name}/executions/${name}-x7k2p`,
      createTime: '2026-12-01T03:00:00Z', completionTime: '2026-12-01T03:01:10Z', completionStatus: 'EXECUTION_SUCCEEDED' },
    reconciling: false, etag: '"COjB7boGEOCW8zM/cHJvamVjdHMv"',
  };
}

/** A `fetch` answering as Google would for `scenario`, and the requests it was sent. */
export function syncGoogle(scenario: SyncScenario = {}) {
  const sent: string[] = [];
  /** The requests Google answered with an error a retry may mend (429, 5xx). */
  const failed = new Set<string>();
  const disabled = new Set(scenario.disabled ?? []);
  const denied = new Set(scenario.denied ?? []);
  const answer = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const api = url.hostname;
    const path = url.pathname;
    const project = `/projects/${SYNC_PROJECT}`;

    if (api === 'cloudresourcemanager.googleapis.com' && path.endsWith(':getEffectiveOrgPolicy')) {
      return json(scenario.policy === 'limits' ? EU_ONLY_POLICY : NO_LOCATION_POLICY);
    }
    if (api === 'serviceusage.googleapis.com') {
      if (scenario.serviceUsageDenied) {
        return errorInfo(403, 'PERMISSION_DENIED', `Permission denied to list services for consumer container [projects/${NUMBER}]`,
          'AUTH_PERMISSION_DENIED', 'serviceusage.googleapis.com', { permission: 'serviceusage.services.list' });
      }
      const enabled = [...Object.keys(API_TITLES), 'storage-api.googleapis.com', 'cloudresourcemanager.googleapis.com',
        'serviceusage.googleapis.com', 'iam.googleapis.com', 'logging.googleapis.com'].filter(name => !disabled.has(name)).sort();
      return json({ services: enabled.map(name => ({ config: { name }, state: 'ENABLED' })) });
    }
    if (disabled.has(api)) return serviceDisabled(api, scenario.olderErrorFormat);
    if (denied.has(api)) {
      return errorInfo(403, 'PERMISSION_DENIED', `Permission '${api.split('.')[0]}.list' denied on resource (or it may not exist).`,
        'IAM_PERMISSION_DENIED', api, { permission: `${api.split('.')[0]}.list` });
    }
    const region = /\/locations\/([a-z0-9-]+)\//.exec(path)?.[1];
    if (region && CLOSED.has(region)) return closedRegion(region, api);

    switch (api) {
      case 'run.googleapis.com': {
        if (path === `/v1${project}/locations`) return json(locations(api, RUN_LOCATIONS));
        if (path === `/v2${project}/locations/-/services`) {
          if (scenario.wildcardDown) {
            return json({ error: { code: 503, message: 'The service is currently unavailable.', status: 'UNAVAILABLE' } }, 503);
          }
          return json({ services: [service('europe-west1', 'shop'), service('us-central1', 'api')], unreachable: ['me-central2', 'us-east7'] });
        }
        if (path === `/v2${project}/locations/-/jobs`) {
          return json({ error: { code: 400, message: 'Request contains an invalid argument.', status: 'INVALID_ARGUMENT' } }, 400);
        }
        if (path.endsWith('/services')) {
          if (region === 'us-central1') return json({ services: [service('us-central1', 'api')] });
          if (region === 'europe-west1') return json({ services: [service('europe-west1', 'shop')] });
          return json({});
        }
        if (path.endsWith('/jobs')) return json(region === 'us-central1' ? { jobs: [job('us-central1', 'nightly')] } : {});
        break;
      }
      case 'cloudscheduler.googleapis.com':
        if (path === `/v1${project}/locations`) return json(locations(api, SCHEDULER_LOCATIONS));
        if (path.endsWith('/jobs')) {
          return json(region === 'us-central1' ? { jobs: [{
            name: `projects/${SYNC_PROJECT}/locations/us-central1/jobs/nightly-trigger`, schedule: '0 3 * * *', timeZone: 'Etc/UTC',
            state: 'ENABLED', httpTarget: { uri: `https://run.googleapis.com/v2/projects/${SYNC_PROJECT}/locations/us-central1/jobs/nightly:run`,
              httpMethod: 'POST', headers: { 'User-Agent': 'Google-Cloud-Scheduler' },
              oauthToken: { serviceAccountEmail: `runner@${SYNC_PROJECT}.iam.gserviceaccount.com`, scope: 'https://www.googleapis.com/auth/cloud-platform' } },
            userUpdateTime: '2026-11-21T09:00:00Z', scheduleTime: '2026-12-12T03:00:00Z', lastAttemptTime: '2026-12-11T03:00:00Z',
            status: {}, attemptDeadline: '180s', retryConfig: { maxRetryDuration: '0s', minBackoffDuration: '5s', maxBackoffDuration: '3600s', maxDoublings: 5 },
          }] } : {});
        }
        break;
      case 'vpcaccess.googleapis.com':
        if (path === `/v1${project}/locations`) return json(locations(api, VPC_LOCATIONS));
        if (path.endsWith('/connectors')) {
          return json(region === 'us-central1' ? { connectors: [{
            name: `projects/${SYNC_PROJECT}/locations/us-central1/connectors/egress`, network: 'default', ipCidrRange: '10.8.0.0/28',
            state: 'READY', minThroughput: 200, maxThroughput: 300, minInstances: 2, maxInstances: 3, machineType: 'e2-micro',
          }] } : {});
        }
        break;
      case 'sqladmin.googleapis.com':
        if (path === `/v1${project}/instances`) {
          return json({ items: [{
            kind: 'sql#instance', name: 'main-db', state: 'RUNNABLE', databaseVersion: 'POSTGRES_16', region: 'us-central1',
            gceZone: 'us-central1-c', connectionName: `${SYNC_PROJECT}:us-central1:main-db`, project: SYNC_PROJECT, backendType: 'SECOND_GEN',
            settings: { tier: 'db-f1-micro', availabilityType: 'ZONAL', dataDiskSizeGb: '10', storageAutoResize: true, activationPolicy: 'ALWAYS',
              deletionProtectionEnabled: true, userLabels: { team: 'web' },
              ipConfiguration: { ipv4Enabled: true, sslMode: 'ENCRYPTED_ONLY' },
              backupConfiguration: { enabled: true, pointInTimeRecoveryEnabled: true, startTime: '02:00' } },
          }] });
        }
        break;
      case 'secretmanager.googleapis.com':
        if (path === `/v1${project}/secrets`) {
          return json({ secrets: [{ name: `projects/${NUMBER}/secrets/db-password`, replication: { automatic: {} },
            createTime: '2026-10-01T09:00:00.000000Z', labels: { team: 'web' }, etag: '"16418c0d3e2b6f"' }], totalSize: 1 });
        }
        break;
      case 'storage.googleapis.com':
        if (path === '/storage/v1/b' && url.searchParams.get('project') === SYNC_PROJECT) {
          return json({ kind: 'storage#buckets', items: ['assets', 'backups'].map(name => ({
            kind: 'storage#bucket', selfLink: `https://www.googleapis.com/storage/v1/b/${SYNC_PROJECT}-${name}`, id: `${SYNC_PROJECT}-${name}`,
            name: `${SYNC_PROJECT}-${name}`, projectNumber: NUMBER, generation: '1730000000000000', metageneration: '2',
            location: 'US-CENTRAL1', storageClass: 'STANDARD', etag: 'CAI=', timeCreated: '2026-10-01T09:00:00.000Z',
            updated: '2026-10-02T09:00:00.000Z', versioning: { enabled: name === 'backups' },
            softDeletePolicy: { retentionDurationSeconds: '604800', effectiveTime: '2026-10-01T09:00:00.000Z' },
            iamConfiguration: { bucketPolicyOnly: { enabled: true, lockedTime: '2026-12-30T09:00:00.000Z' },
              uniformBucketLevelAccess: { enabled: true, lockedTime: '2026-12-30T09:00:00.000Z' }, publicAccessPrevention: 'enforced' },
            locationType: 'region', rpo: 'DEFAULT',
          })) });
        }
        if (/^\/storage\/v1\/b\/[^/]+\/o$/.test(path)) return json(url.searchParams.get('prefix') === 'soldeck/' && path.includes('backups') ? { items: [{ name: 'soldeck/state' }] } : {});
        break;
      case 'compute.googleapis.com': {
        const collection = path.slice(path.lastIndexOf('/') + 1);
        if (path === `/compute/v1${project}/global/networks`) {
          return json({ kind: 'compute#networkList', id: `projects/${SYNC_PROJECT}/global/networks`, items: [{
            kind: 'compute#network', id: '8812', name: 'default', autoCreateSubnetworks: true,
            selfLink: `https://www.googleapis.com/compute/v1/projects/${SYNC_PROJECT}/global/networks/default`,
            subnetworks: [`https://www.googleapis.com/compute/v1/projects/${SYNC_PROJECT}/regions/us-central1/subnetworks/default`],
          }], selfLink: `https://www.googleapis.com/compute/v1/projects/${SYNC_PROJECT}/global/networks` });
        }
        if (path === `/compute/v1${project}/aggregated/subnetworks`) {
          return json({ kind: 'compute#subnetworkAggregatedList', id: `projects/${SYNC_PROJECT}/aggregated/subnetworks`, items: {
            'regions/us-central1': { subnetworks: [{ kind: 'compute#subnetwork', name: 'default', region: `https://www.googleapis.com/compute/v1/projects/${SYNC_PROJECT}/regions/us-central1`,
              network: `https://www.googleapis.com/compute/v1/projects/${SYNC_PROJECT}/global/networks/default`, ipCidrRange: '10.128.0.0/20',
              selfLink: `https://www.googleapis.com/compute/v1/projects/${SYNC_PROJECT}/regions/us-central1/subnetworks/default` }] },
            'regions/europe-west1': { warning: { code: 'NO_RESULTS_ON_PAGE', message: 'There are no results for scope \'regions/europe-west1\' on this page.', data: [{ key: 'scope', value: 'regions/europe-west1' }] } },
          }, selfLink: `https://www.googleapis.com/compute/v1/projects/${SYNC_PROJECT}/aggregated/subnetworks` });
        }
        if (path.includes('/aggregated/')) {
          return json({ kind: `compute#${collection}AggregatedList`, id: `projects/${SYNC_PROJECT}/aggregated/${collection}`, items: {
            'regions/us-central1': { warning: { code: 'NO_RESULTS_ON_PAGE', message: 'There are no results for scope \'regions/us-central1\' on this page.', data: [{ key: 'scope', value: 'regions/us-central1' }] } },
          }, selfLink: `https://www.googleapis.com/compute/v1/projects/${SYNC_PROJECT}/aggregated/${collection}` });
        }
        if (path.includes('/global/')) return json({ kind: `compute#${collection}List`, id: `projects/${SYNC_PROJECT}/global/${collection}`, items: [], selfLink: `https://www.googleapis.com/compute/v1/projects/${SYNC_PROJECT}/global/${collection}` });
        break;
      }
      case 'container.googleapis.com':
        if (path === `/v1${project}/locations/-/clusters`) return json({});
        break;
      case 'dns.googleapis.com':
        if (path === `/dns/v1${project}/managedZones`) return json({ managedZones: [], kind: 'dns#managedZonesListResponse' });
        break;
    }
    return json({ error: { code: 404, message: `Not found: ${path}`, status: 'NOT_FOUND' } }, 404);
  };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = `${init?.method ?? 'GET'} ${new URL(String(input)).href}`;
    sent.push(request);
    const response = await answer(input, init);
    if (response.status === 429 || response.status >= 500) failed.add(request);
    return response;
  }) as typeof fetch;
  return { fetchImpl, sent, failed };
}

/** The scenarios the sync is compared over, before and after it shares its reads. */
export const SYNC_SCENARIOS: Record<string, SyncScenario> = {
  typical: { disabled: ['container.googleapis.com', 'dns.googleapis.com'] },
  'location policy': { policy: 'limits', disabled: ['container.googleapis.com', 'dns.googleapis.com'] },
  'run, scheduler and vpc access off': { disabled: ['run.googleapis.com', 'cloudscheduler.googleapis.com', 'vpcaccess.googleapis.com', 'container.googleapis.com'] },
  'cloud run refused': { denied: ['run.googleapis.com'], disabled: ['dns.googleapis.com'] },
  'service usage unreadable': { serviceUsageDenied: true, disabled: ['container.googleapis.com', 'dns.googleapis.com', 'cloudscheduler.googleapis.com'] },
  'cloud run all-regions list down': { wildcardDown: true, disabled: ['container.googleapis.com', 'dns.googleapis.com'] },
};

/** The worker code a sync runs: passed in, so the same sync can run on the code before and after a change. */
export interface SyncCode {
  TokenProvider: new (options: { fetchImpl: typeof fetch; accessToken: string; account: string; readRetry: object }) => object;
  Adapter: new (options: object, tokens: never, syncReads?: never) => { discoverExternalResources(target: never, context?: never): Promise<unknown> };
  discover: (client: never, projectId: string, syncReads?: never, syncId?: string) => Promise<{ discoveredAt: string }>;
  SyncReads?: new (client: never) => object;
}

/**
 * One sync as the worker runs it: the inventory scan and the project map at the same time, as their
 * two queued jobs do. What the user would see (timestamps of the run replaced) and the requests sent.
 */
export async function runSync(code: SyncCode, scenario: SyncScenario) {
  const google = syncGoogle(scenario);
  const tokens = new code.TokenProvider({ fetchImpl: google.fetchImpl, accessToken: 'fake-access-token', account: SYNC_ACCOUNT,
    readRetry: { delaysMs: [0, 0], sleep: async () => {} } });
  const syncReads = code.SyncReads ? new code.SyncReads(tokens as never) : undefined;
  const target = { id: 'target', organizationId: 'org', projectId: SYNC_PROJECT, defaultRegion: 'us-central1' };
  const [inventory, map] = await Promise.all([
    // Both scans carry the sync's id, as the worker's two discovery jobs do (`discoveryId`).
    new code.Adapter({}, tokens as never, syncReads as never).discoverExternalResources(target as never, { syncId: 'sync-1' } as never),
    code.discover(tokens as never, SYNC_PROJECT, syncReads as never, 'sync-1'),
  ]);
  const seen = JSON.parse(JSON.stringify({ inventory, map }).split(map.discoveredAt).join('<discovered-at>'));
  return { seen, sent: google.sent, failed: google.failed };
}
