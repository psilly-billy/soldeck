import type { ArchitectureCoverage, ArchitectureCoverageIssue, ProjectArchitecture } from '@soldeck/core';
import { ArchitectureGraph, type GcpRecord, type ListedResource, list, object, string } from './gcp-architecture-graph';
import { LOCATION_POLICY_GAP, locationPolicyCheck, REGION_NOT_OPENED, type LocationPolicyCheck } from '@soldeck/gcp/gcp-location-policy';
import type { SyncReads } from '@soldeck/gcp/gcp-sync-reads';

interface ArchitectureSource {
  name: string;
  kind: string;
  api: string;
  permission: string;
  endpoint: string;
  collection: string;
  scope?: 'global' | 'aggregated' | 'regional' | 'wildcard';
  locationEndpoint?: string;
  /**
   * A list over all regions (`locations/-`), read first. Each region it names as unreachable is
   * then read on its own. Only when it cannot be read, or does not say which regions it missed,
   * is every region read on its own (`locationEndpoint`).
   */
  wildcardEndpoint?: string;
  /**
   * A list over all regions whose `unreachable` names more regions to read: the locations list is
   * not stable (live, it left out closed regions Cloud Run's services list named).
   */
  unreachableEndpoint?: string;
  parentSource?: string;
  fields?: string;
}

interface GcpArchitectureClient {
  getAccessToken(projectId: string, signal?: AbortSignal): Promise<string>;
  requestJson<T>(projectId: string, url: string, init?: RequestInit): Promise<T>;
}

function compute(collection: string, kind: string, scope: 'global' | 'aggregated' = 'aggregated', fields?: string): ArchitectureSource {
  return {
    name: 'compute.' + collection, kind, scope, fields, api: 'compute.googleapis.com',
    permission: 'compute.' + collection + '.list', collection,
    endpoint: scope === 'aggregated' ? 'aggregated/' + collection : 'global/' + collection,
  };
}

function sources(projectId: string): ArchitectureSource[] {
  const project = 'projects/' + encodeURIComponent(projectId);
  const run = (collection: string, kind: string): ArchitectureSource => ({
    name: 'run.' + collection, api: 'run.googleapis.com', permission: 'run.' + collection + '.list', kind,
    endpoint: '/v2/' + project + '/locations/{location}/' + collection,
    collection, scope: 'regional', locationEndpoint: '/v1/' + project + '/locations',
    unreachableEndpoint: '/v2/' + project + '/locations/-/services',
    // Cloud Run lists services over all regions; jobs only region by region (live: `locations/-/jobs` answers 400).
    ...(collection === 'services' && { wildcardEndpoint: '/v2/' + project + '/locations/-/services' }),
  });

  return [
    compute('networks', 'network', 'global'),
    compute('subnetworks', 'subnet'),
    compute('routes', 'route', 'global'),
    compute('firewalls', 'firewall', 'global'),
    compute('routers', 'router'),
    compute('vpnGateways', 'vpn-gateway'),
    compute('targetVpnGateways', 'vpn-gateway'),
    compute('externalVpnGateways', 'vpn-gateway', 'global'),
    compute('vpnTunnels', 'vpn-tunnel', 'aggregated',
      'items/*(warning,vpnTunnels(name,selfLink,region,status,ikeVersion,peerIp,vpnGateway,targetVpnGateway,router,peerExternalGateway,peerGcpGateway,localTrafficSelector,remoteTrafficSelector)),nextPageToken,warning,unreachables'),
    compute('addresses', 'address'),
    compute('forwardingRules', 'forwarding-rule'),
    compute('targetHttpProxies', 'load-balancer-proxy'),
    compute('targetHttpsProxies', 'load-balancer-proxy'),
    compute('targetTcpProxies', 'load-balancer-proxy'),
    compute('targetSslProxies', 'load-balancer-proxy', 'global'),
    compute('targetGrpcProxies', 'load-balancer-proxy', 'global'),
    compute('targetPools', 'target-pool'),
    compute('targetInstances', 'target-instance'),
    compute('urlMaps', 'url-map'),
    compute('backendServices', 'backend-service'),
    compute('backendBuckets', 'backend-bucket'),
    compute('networkEndpointGroups', 'network-endpoint-group'),
    compute('instanceGroups', 'instance-group'),
    compute('instanceGroupManagers', 'instance-group-manager'),
    compute('instances', 'vm', 'aggregated',
      'items/*(warning,instances(name,selfLink,zone,status,machineType,networkInterfaces(network,subnetwork,networkIP,ipv6Address,accessConfigs(natIP),ipv6AccessConfigs(externalIpv6)))),nextPageToken,warning,unreachables'),
    compute('serviceAttachments', 'service-attachment'),
    {
      name: 'container.clusters', kind: 'gke-cluster', api: 'container.googleapis.com', permission: 'container.clusters.list',
      endpoint: '/v1/' + project + '/locations/-/clusters', collection: 'clusters',
      fields: 'clusters(name,location,selfLink,status,network,subnetwork,networkConfig(network,subnetwork),privateClusterConfig(enablePrivateNodes),autopilot(enabled),nodePools(instanceGroupUrls)),missingZones',
    },
    run('services', 'cloud-run'),
    run('jobs', 'cloud-run-job'),
    {
      name: 'vpcaccess.connectors', kind: 'vpc-connector', api: 'vpcaccess.googleapis.com',
      permission: 'vpcaccess.connectors.list and vpcaccess.locations.list', collection: 'connectors', scope: 'regional',
      endpoint: '/v1/' + project + '/locations/{location}/connectors', locationEndpoint: '/v1/' + project + '/locations',
    },
    {
      name: 'sql.instances', kind: 'cloud-sql', api: 'sqladmin.googleapis.com', permission: 'cloudsql.instances.list',
      endpoint: '/v1/' + project + '/instances', collection: 'items',
    },
    {
      name: 'storage.buckets', kind: 'bucket', api: 'storage.googleapis.com', permission: 'storage.buckets.list',
      // The whole listing, as the inventory scan reads it: one sync asks Google once for both.
      endpoint: '/storage/v1/b?project=' + encodeURIComponent(projectId), collection: 'items',
    },
    {
      name: 'dns.managedZones', kind: 'dns-zone', api: 'dns.googleapis.com', permission: 'dns.managedZones.list',
      endpoint: '/dns/v1/' + project + '/managedZones', collection: 'managedZones',
    },
    {
      name: 'dns.resourceRecordSets', kind: 'dns-record', api: 'dns.googleapis.com',
      permission: 'dns.managedZones.list and dns.resourceRecordSets.list', collection: 'rrsets', parentSource: 'dns.managedZones',
      endpoint: '/dns/v1/' + project + '/managedZones/{location}/rrsets',
      fields: 'rrsets(name,type,ttl,rrdatas),nextPageToken',
    },
    {
      name: 'secretmanager.secrets', kind: 'secret', api: 'secretmanager.googleapis.com', permission: 'secretmanager.secrets.list',
      endpoint: '/v1/' + project + '/secrets', collection: 'secrets',
    },
  ];
}

function warn(value: unknown): boolean {
  const warning = object(value);
  return Boolean(warning && warning.code !== 'NO_RESULTS_ON_PAGE');
}

/**
 * Conservatively identifies errors where GCP closed a region via an organisation location policy
 * (such as `constraints/gcp.resourceLocations` / `LOCATION_POLICY_VIOLATED`).
 * Never swallows plain permission-denied or API-disabled errors.
 */
export function isPolicyClosedRegionError(error: unknown): boolean {
  const errObj = object(error);
  const status = errObj?.status;
  const reason = errObj?.reason;
  if (reason === 'SERVICE_DISABLED' || status === 401) return false;
  if (reason === 'LOCATION_POLICY_VIOLATED' && (status === undefined || status === 400 || status === 403)) {
    return true;
  }
  const grpcStatus = string(errObj?.grpcStatus) ?? string(errObj?.code);
  const eligibleStatus = status === 400 || status === 403 || grpcStatus === 'FAILED_PRECONDITION';
  if (!eligibleStatus) return false;
  const message = error instanceof Error ? error.message : string(errObj?.message);
  if (!message) return false;
  if (/constraints\/gcp\.resourceLocations|\bgcp\.resourceLocations\b/i.test(message)) return true;
  if (/\bLOCATION_POLICY_VIOLATED\b/.test(message)) return true;
  if (
    /\b(org(?:ani[sz]ation)?\s+policy|constraint)\b/i.test(message) &&
    /\b(location|region)s?\b/i.test(message) &&
    /\b(violat\w*|restrict\w*|not permitted|not allowed|disallowed|denied)\b/i.test(message)
  ) {
    return true;
  }
  return false;
}

function coverageFailure(source: ArchitectureSource, error: unknown): ArchitectureCoverageIssue {
  const status = object(error)?.status;
  const reason = object(error)?.reason;
  if (reason === 'SERVICE_DISABLED') {
    return { status: 'unavailable', reason: 'api_disabled', message: source.api + ' is disabled for this project.',
      remedy: 'Enable this API only if you need to discover or use this service, then sync again. Soldeck has not enabled it.' };
  }
  if (status === 404 || status === 501) {
    return { status: 'unavailable', reason: 'endpoint_unavailable', message: 'This listing endpoint is unavailable.',
      remedy: 'Check whether ' + source.api + ' is enabled for this project.' };
  }
  if (status === 401 || status === 403) {
    return { status: 'denied', reason: 'access_denied', message: 'Google Cloud denied the listing request.',
      remedy: 'Your Google account needs ' + source.permission + ' in this project. Also check regional access and organization policies.' };
  }
  return { status: 'failed', reason: 'request_failed', message: 'The listing request failed.', remedy: 'Retry discovery.' };
}

interface PageResult {
  resources: ListedResource[];
  incomplete: boolean;
  failure?: ReturnType<typeof coverageFailure>;
  policyRestricted?: boolean;
  issues?: ArchitectureCoverageIssue[];
  /** A list over all regions: the regions it named as unreachable, or null when that is not known. */
  unreachable?: string[] | null;
}

function limitRequests<T>(limit: number, request: (url: string) => Promise<T>) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async (url: string) => {
    if (active < limit) active++;
    else await new Promise<void>(resolve => waiting.push(resolve));
    try {
      return await request(url);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

async function readPages(
  request: (url: string) => Promise<GcpRecord>,
  source: ArchitectureSource,
  projectId: string,
  closedRegions: LocationPolicyCheck,
  region?: string,
): Promise<PageResult> {
  const prefix = 'https://' + source.api;
  const path = source.api === 'compute.googleapis.com'
    ? '/compute/v1/projects/' + encodeURIComponent(projectId) + '/' + source.endpoint
    : source.endpoint.replace('{location}', region ?? '');
  const url = new URL(prefix + path);
  if (source.scope === 'aggregated') url.searchParams.set('returnPartialSuccess', 'true');
  if (source.fields) url.searchParams.set('fields', source.fields);

  const result: PageResult = { resources: [], incomplete: false };
  const wildcard = source.scope === 'wildcard';
  const unreachable = new Set<string>();
  let unreachableKnown = true;
  const issue = (message: string, scope?: string) => {
    result.incomplete = true;
    (result.issues ??= []).push({ status: 'failed', reason: 'request_failed',
      message, ...(scope ? { scope } : {}), remedy: 'Retry discovery to read this scope.' });
  };
  const warningIssue = (value: unknown, scope?: string) => {
    if (!warn(value)) return;
    const code = string(object(value)?.code);
    issue('Google Cloud returned a listing warning' + (code && /^[A-Z0-9_]{1,80}$/.test(code) ? ': ' + code : '.'), scope);
  };
  const seenTokens = new Set<string>();
  for (let pageNumber = 0; pageNumber < 200; pageNumber++) {
    let page: GcpRecord;
    try {
      page = await request(url.toString());
      if (!object(page)) throw new Error('Invalid listing response');
    } catch (error) {
      // A closed region holds nothing only when no location policy applies to the project
      // (`readLocationPolicy`). Otherwise it may hold resources made before the policy: a named gap.
      if (source.scope === 'regional' && region && isPolicyClosedRegionError(error) && (await closedRegions()).kind !== 'none') {
        result.incomplete = true;
        (result.issues ??= []).push({ scope: region, status: 'denied', reason: 'location_policy_restricted', message: LOCATION_POLICY_GAP });
        return result;
      }
      if (source.scope === 'regional' && region && isPolicyClosedRegionError(error)) {
        result.policyRestricted = true;
        (result.issues ??= []).push({
          scope: region,
          status: 'policy_restricted',
          reason: 'region_not_opened',
          message: REGION_NOT_OPENED,
        });
        return result;
      }
      result.failure = coverageFailure(source, error);
      (result.issues ??= []).push({ ...result.failure, ...(region ? { scope: region } : {}) });
      return result;
    }
    warningIssue(page.warning, region);
    if (Array.isArray(page.warnings)) for (const warning of page.warnings) warningIssue(warning, region);
    if (wildcard && page.unreachable !== undefined && page.unreachable !== null) {
      const named = page.unreachable;
      if (Array.isArray(named) && named.every(region => typeof region === 'string' && /^[a-z]+-[a-z]+[0-9]+$/.test(region))) {
        for (const region of named as string[]) unreachable.add(region);
      } else {
        unreachableKnown = false;
      }
    }
    for (const key of ['unreachable', 'unreachables', 'missingZones']) {
      if (wildcard && key === 'unreachable') continue;
      if (!Array.isArray(page[key])) continue;
      for (const missing of page[key]) {
        const scope = typeof missing === 'string' && /^[a-zA-Z0-9/_-]{1,200}$/.test(missing) ? missing : undefined;
        issue('Google Cloud reported an unread location.', scope);
      }
    }
    if (source.scope === 'aggregated') {
      for (const [scope, scopedList] of Object.entries(object(page.items) ?? {})) {
        const group = object(scopedList);
        if (!group) {
          result.incomplete = true;
          continue;
        }
        warningIssue(group.warning, scope);
        for (const value of list(group[source.collection])) result.resources.push({ value, scope });
      }
    } else {
      const items = source.scope === 'global' ? page.items : page[source.collection];
      for (const value of list(items)) {
        const scope = source.scope === 'global' ? 'global'
          : wildcard ? /\/locations\/([a-z][a-z0-9-]+)\//.exec(string(value.name) ?? '')?.[1] : region;
        result.resources.push({ value, scope });
      }
    }

    const nextToken = string(page.nextPageToken);
    if (!nextToken) {
      if (wildcard) result.unreachable = unreachableKnown ? [...unreachable].sort() : null;
      return result;
    }
    if (seenTokens.has(nextToken)) break;
    seenTokens.add(nextToken);
    url.searchParams.set('pageToken', nextToken);
  }
  result.incomplete = true;
  if (wildcard) result.unreachable = null;
  return result;
}

/** The region IDs a locations list named, in its order. */
function regionsOf(locations: PageResult): string[] {
  return [...new Set(locations.resources.flatMap(({ value }) => {
    const region = string(value.locationId);
    return region && /^[a-z][a-z0-9-]+$/.test(region) ? [region] : [];
  }))];
}

function combineResults(regions: PageResult[], locations: PageResult): PageResult {
  // A list of its own: the locations list is shared by sources that each add their own issues.
  if (regions.length === 0) return { ...locations, resources: [], ...(locations.issues && { issues: [...locations.issues] }) };
  const failure = locations.failure ?? regions.find(result => result.failure)?.failure;
  const succeeded = regions.some(result => !result.failure && !result.policyRestricted);
  const allPolicyRestricted = !locations.failure && !failure && regions.every(result => result.policyRestricted);
  return {
    resources: regions.flatMap(result => result.resources),
    incomplete: locations.incomplete || regions.some(result => result.incomplete) || Boolean(failure && succeeded),
    failure,
    policyRestricted: allPolicyRestricted,
    issues: [...(locations.issues ?? []), ...regions.flatMap(result => result.issues ?? [])],
  };
}

export async function discoverGcpProjectArchitecture(
  client: GcpArchitectureClient,
  projectId: string,
  /** The worker's sync: listings the inventory scan of the same sync also reads are read once (`SyncReads`). */
  syncReads?: SyncReads,
  /** The sync's `discoveryId`. Without it the map reads alone. */
  syncId?: string,
): Promise<ProjectArchitecture> {
  const session = await syncReads?.join(projectId, 'architecture', syncId);
  try {
    return await discover(session ?? client, projectId);
  } finally {
    session?.release('architecture');
  }
}

async function discover(client: GcpArchitectureClient, projectId: string): Promise<ProjectArchitecture> {
  const discoveredAt = new Date().toISOString();
  const signal = AbortSignal.timeout(80_000);
  const graph = new ArchitectureGraph(projectId, discoveredAt);
  const inventory = sources(projectId);

  // Prime the shared token cache before issuing concurrent list requests.
  try {
    await client.getAccessToken(projectId, signal);
  } catch (error) {
    const denied = [401, 403].includes(Number(object(error)?.status));
    return { projectId, discoveredAt, nodes: [], edges: [], coverage: inventory.map(source => ({
      source: source.name, status: denied ? 'denied' : 'failed', count: 0,
      message: error instanceof Error && error.message ? error.message : 'Soldeck could not get a Google sign-in token.',
      remedy: 'Open Soldeck and click "Sign in with Google", then retry discovery.',
    })) };
  }
  const request = limitRequests(8, (url: string) => client.requestJson<GcpRecord>(projectId, url, { signal }));
  // Read once for the whole map, and only when a region answers as closed. A read the time limit
  // stopped counts as unreadable: the region is a gap, like any other read the limit stopped.
  const policyCheck = locationPolicyCheck(client, projectId, signal);
  const closedRegions: LocationPolicyCheck = () => policyCheck().catch((error: unknown) =>
    ({ kind: 'unreadable' as const, reason: error instanceof Error ? error.message : String(error) }));
  const locationLists = new Map<string, Promise<PageResult>>();
  const readLocations = (source: ArchitectureSource) => {
    const endpoint = source.locationEndpoint!;
    const locationKey = `${source.api}:${endpoint}`;
    let locations = locationLists.get(locationKey);
    if (!locations) {
      locations = readPages(request, { ...source, scope: undefined, endpoint, collection: 'locations' }, projectId, closedRegions);
      locationLists.set(locationKey, locations);
    }
    return locations;
  };
  const wildcardLists = new Map<string, Promise<PageResult>>();
  // A list over all regions, read once for the whole map: Cloud Run services come from it, and its
  // `unreachable` names the regions Cloud Run jobs are also read in.
  const readWildcard = (endpoint: string, api: string) => {
    let listed = wildcardLists.get(endpoint);
    if (!listed) {
      const owner = inventory.find(source => source.wildcardEndpoint === endpoint);
      const collection = owner?.collection ?? endpoint.slice(endpoint.lastIndexOf('/') + 1);
      listed = readPages(request, { ...(owner ?? { name: endpoint, kind: collection, api, permission: '' }),
        collection, scope: 'wildcard', endpoint }, projectId, closedRegions);
      wildcardLists.set(endpoint, listed);
    }
    return listed;
  };
  const pending = new Map<string, Promise<PageResult>>();
  const readSource = async (source: ArchitectureSource): Promise<PageResult> => {
    if (source.parentSource) {
      const parent = pending.get(source.parentSource);
      if (!parent) throw new Error('Missing architecture parent source');
      const parentResult = await parent;
      const names = new Set(parentResult.resources.flatMap(({ value }) => {
        const name = string(value.name);
        return name && /^[a-z][a-z0-9-]+$/.test(name) ? [name] : [];
      }));
      const scopedResults = await Promise.all([...names].map(name => readPages(request, source, projectId, closedRegions, name)));
      return combineResults(scopedResults, { ...parentResult, incomplete: parentResult.incomplete || names.size !== parentResult.resources.length });
    }
    if (source.wildcardEndpoint) {
      // One list over all regions, then each region it could not read, by the closed-region rule.
      // The locations list is read anyway (jobs, and the fallback below); asked first, as before,
      // so its refusal names this source's permission.
      const locations = source.locationEndpoint ? readLocations(source) : undefined;
      const listed = await readWildcard(source.wildcardEndpoint, source.api);
      if (!listed.failure && listed.unreachable) {
        // In the order a read region by region names them: the locations list first.
        const unreachable = new Set(listed.unreachable);
        const listedRegions = locations ? regionsOf(await locations) : [];
        const ordered = [...new Set([...listedRegions.filter(region => unreachable.has(region)), ...unreachable])];
        const named = await Promise.all(ordered.map(region => readPages(request, source, projectId, closedRegions, region)));
        return combineResults([{ ...listed, unreachable: undefined }, ...named], { resources: [], incomplete: false });
      }
      // Not read, or no word on which regions were missed: every region on its own, as below.
    }
    if (!source.locationEndpoint) return readPages(request, source, projectId, closedRegions);
    const locationResult = await readLocations(source);
    // An API that is off answers every read so (its locations list too): the source shows just that.
    if (locationResult.failure?.reason === 'api_disabled') {
      return { ...locationResult, resources: [], ...(locationResult.issues && { issues: [...locationResult.issues] }) };
    }
    const regionIds = new Set(regionsOf(locationResult));
    const listedCount = regionIds.size;
    let unknownUnreachable = false;
    if (source.unreachableEndpoint) {
      const listed = await readWildcard(source.unreachableEndpoint, source.api);
      const named = listed.failure ? null : listed.unreachable;
      if (named) for (const region of named) regionIds.add(region);
      else unknownUnreachable = true;
    }
    const regions = await Promise.all([...regionIds].map(region => readPages(request, source, projectId, closedRegions, region)));
    const combined = combineResults(regions, { ...locationResult,
      incomplete: locationResult.incomplete || listedCount !== locationResult.resources.length });
    if (unknownUnreachable) {
      combined.incomplete = true;
      combined.policyRestricted = false;
      (combined.issues ??= []).push({ status: 'failed', reason: 'request_failed',
        message: 'Soldeck could not read which regions Cloud Run names as unreachable, so resources there may be missing.',
        remedy: 'Retry discovery to read this scope.' });
    }
    return combined;
  };
  const results = await Promise.all(inventory.map(source => {
    const result = readSource(source);
    pending.set(source.name, result);
    return result;
  }));

  const coverage = inventory.map((source, index): ArchitectureCoverage => {
    const result = results[index];
    let count = 0;
    for (const resource of result.resources) {
      if (graph.add(source.name, source.kind, source.collection, resource)) count++;
      else result.incomplete = true;
    }
    if (result.incomplete || (result.failure && count > 0)) {
      return { source: source.name, status: 'partial', count,
        message: result.issues?.length
          ? 'Some discovery requests failed. Successful results are shown; the unread scopes are listed below.'
          : 'One or more pages, regions, or resource identities could not be listed.',
        remedy: result.failure?.remedy ?? 'Retry discovery to fill missing scopes.',
        ...(result.issues?.length ? { issues: result.issues } : {}) };
    }
    if (result.failure) return { source: source.name, count, ...result.failure,
      ...(result.issues?.length ? { issues: result.issues } : {}) };
    if (result.policyRestricted) {
      return {
        source: source.name,
        status: 'policy_restricted',
        reason: 'region_not_opened',
        count,
        message: REGION_NOT_OPENED,
        ...(result.issues?.length ? { issues: result.issues } : {}),
      };
    }
    return { source: source.name, status: 'complete', count,
      ...(result.issues?.length ? { issues: result.issues } : {}) };
  });
  return { projectId, discoveredAt, ...graph.finish(), coverage };
}
