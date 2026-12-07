import { expect, test } from 'vitest';
import { isCompleteArchitectureCoverage } from '../packages/core/src/project-architecture';
import { GcpApiError } from '../apps/worker/src/gcp-ops-adapter';
import { ArchitectureGraph, type GcpRecord } from '../apps/worker/src/gcp-architecture-graph';
import { discoverGcpProjectArchitecture, isPolicyClosedRegionError } from '../apps/worker/src/gcp-project-architecture';
import { retainIncompleteArchitecture } from '../packages/db/src/project-architecture';

const projectId = 'architecture-project';
const hostProject = 'shared-vpc-host';
const networkId = '//compute.googleapis.com/projects/' + hostProject + '/global/networks/shared';
const tunnelId = '//compute.googleapis.com/projects/' + projectId + '/regions/us-central1/vpnTunnels/tunnel';
const vmId = '//compute.googleapis.com/projects/' + projectId + '/zones/us-central1-a/instances/worker';

test('explains disabled APIs separately from region access failures without storing raw errors', async () => {
  const architecture = await discoverGcpProjectArchitecture({
    async getAccessToken() { return 'unused'; },
    async requestJson<T>(_project: string, rawUrl: string): Promise<T> {
      const url = new URL(rawUrl);
      if (url.hostname === 'container.googleapis.com') {
        throw new GcpApiError('private diagnostic content', 403, rawUrl, 'SERVICE_DISABLED');
      }
      if (url.hostname === 'run.googleapis.com' && url.pathname.endsWith('/locations')) {
        return { locations: [{ locationId: 'region-open' }, { locationId: 'region-restricted' }] } as T;
      }
      if (url.pathname.includes('/locations/region-restricted/')) {
        throw new GcpApiError('private diagnostic content', 403, rawUrl);
      }
      return {} as T;
    },
  }, 'unrelated-project');
  expect(architecture.coverage.find(item => item.source === 'container.clusters')).toMatchObject({
    status: 'unavailable', reason: 'api_disabled', message: 'container.googleapis.com is disabled for this project.',
  });
  for (const source of ['run.services', 'run.jobs']) {
    expect(architecture.coverage.find(item => item.source === source)).toMatchObject({
      status: 'partial', count: 0,
      issues: [{ scope: 'region-restricted', status: 'denied', reason: 'access_denied' }],
    });
  }
  expect(JSON.stringify(architecture)).not.toContain('private diagnostic content');
});

test('preserves missing zones and scoped warning codes from partial-success responses', async () => {
  const architecture = await discoverGcpProjectArchitecture({
    async getAccessToken() { return 'unused'; },
    async requestJson<T>(_project: string, rawUrl: string): Promise<T> {
      const url = new URL(rawUrl);
      if (url.hostname === 'container.googleapis.com') return { clusters: [], missingZones: ['us-central1-a'] } as T;
      if (url.pathname.endsWith('/aggregated/instances')) return { items: {
        'zones/asia-south1-a': { warning: { code: 'UNREACHABLE', message: 'do not store raw provider messages' } },
        'zones/us-east1-b': { warning: { code: 'NO_RESULTS_ON_PAGE' } },
      }, unreachables: ['asia-south1-a'] } as T;
      return {} as T;
    },
  }, projectId);
  expect(architecture.coverage.find(item => item.source === 'container.clusters')).toMatchObject({
    status: 'partial', issues: [{ scope: 'us-central1-a', status: 'failed' }],
  });
  const instances = architecture.coverage.find(item => item.source === 'compute.instances');
  expect(instances?.issues).toHaveLength(2);
  expect(instances?.issues).toContainEqual(expect.objectContaining({ scope: 'zones/asia-south1-a',
    message: 'Google Cloud returned a listing warning: UNREACHABLE' }));
  expect(JSON.stringify(architecture)).not.toContain('do not store raw provider messages');
});

test('joins project-number listings to project-ID references without rewriting foreign references', () => {
  const graph = new ArchitectureGraph(projectId, '2026-11-30T00:00:00.000Z');
  graph.add('run.services', 'cloud-run', 'services', { value: {
    name: 'projects/123456/locations/us-central1/services/api',
    template: { containers: [{ env: [
      { valueSource: { secretKeyRef: { secret: 'config' } } },
      { valueSource: { secretKeyRef: { secret: 'projects/999999/secrets/remote' } } },
    ] }] },
  } });
  graph.add('secretmanager.secrets', 'secret', 'secrets', { value: { name: 'projects/123456/secrets/config' } });
  graph.add('compute.networkEndpointGroups', 'network-endpoint-group', 'networkEndpointGroups', {
    scope: 'regions/us-central1', value: { name: 'api-neg', cloudRun: { service: 'api' } },
  });
  const { nodes, edges } = graph.finish();
  const service = '//run.googleapis.com/projects/' + projectId + '/locations/us-central1/services/api';
  const secret = '//secretmanager.googleapis.com/projects/' + projectId + '/secrets/config';
  expect(nodes.filter(node => node.kind === 'external-reference').map(node => node.id))
    .toEqual(['//secretmanager.googleapis.com/projects/999999/secrets/remote']);
  expect(nodes.some(node => node.id.includes('/projects/123456/'))).toBe(false);
  expect(edges).toEqual(expect.arrayContaining([
    expect.objectContaining({ from: service, to: secret }),
    expect.objectContaining({ from: '//compute.googleapis.com/projects/' + projectId + '/regions/us-central1/networkEndpointGroups/api-neg', to: service }),
  ]));
});

async function scan(withAccess: boolean) {
  let active = 0;
  let maxActive = 0;
  const requested: URL[] = [];
  const architecture = await discoverGcpProjectArchitecture({
    async getAccessToken() { return 'unused'; },
    async requestJson<T>(_project: string, rawUrl: string) {
      const url = new URL(rawUrl);
      requested.push(url);
      maxActive = Math.max(maxActive, ++active);
      await Promise.resolve();
      active--;
      const path = url.pathname;
      if (path.endsWith('/global/networks')) {
        return (url.searchParams.has('pageToken') ? { items: [{ name: 'second' }] } : {
          items: [{ name: 'local' }], nextPageToken: 'next page',
        }) as T;
      }
      if (path.endsWith('/aggregated/vpnTunnels')) {
        if (!withAccess) throw new GcpApiError('denied: embedded-account-token', 403, rawUrl);
        return { items: { 'regions/us-central1': { vpnTunnels: [{
          name: 'tunnel', peerIp: '203.0.113.9', status: 'ESTABLISHED', sharedSecret: 'never-store',
        }] } } } as T;
      }
      if (path.endsWith('/aggregated/instances')) {
        return { items: {
          'zones/us-central1-a': { instances: [{
            name: 'worker', networkInterfaces: [{
              network: 'https://www.googleapis.com/compute/v1' + networkId.replace('//compute.googleapis.com', ''),
              accessConfigs: [{ natIP: '198.51.100.2' }],
            }], metadata: { items: [{ key: 'startup-script', value: 'never-store' }] },
          }] },
          'zones/us-central1-b': { warning: { code: 'UNREACHABLE' } },
        } } as T;
      }
      if (path.endsWith('/aggregated/addresses')) {
        return { items: { 'regions/us-central1': { warning: { code: 'NO_RESULTS_ON_PAGE' } } } } as T;
      }
      if (path.endsWith('/locations')) return { locations: [{ locationId: 'us-central1' }] } as T;
      if (path.endsWith('/locations/us-central1/services')) {
        return { services: [{
          name: 'projects/' + projectId + '/locations/us-central1/services/api', ingress: 'INGRESS_TRAFFIC_ALL',
          uri: 'https://api.run.app', template: { containers: [{ env: [
            { name: 'VALUE', value: 'never-store' },
            { name: 'SECRET', valueSource: { secretKeyRef: { secret: 'config', version: 'latest' } } },
          ] }] },
        }] } as T;
      }
      if (path.endsWith('/aggregated/vpnGateways')) throw new GcpApiError('disabled', 403, rawUrl, 'SERVICE_DISABLED');
      return {} as T;
    },
  }, projectId);
  return { architecture, requested, maxActive };
}

test('pages through whole-project inventory, preserves host-project identities and only projects whitelisted fields', async () => {
  const { architecture, requested, maxActive } = await scan(true);
  expect(architecture.coverage).toEqual(expect.arrayContaining([
    expect.objectContaining({ source: 'compute.networks', status: 'complete', count: 2 }),
    expect.objectContaining({ source: 'compute.instances', status: 'partial', count: 1 }),
    expect.objectContaining({ source: 'compute.addresses', status: 'complete', count: 0 }),
    expect.objectContaining({ source: 'compute.vpnGateways', status: 'unavailable', count: 0 }),
    expect.objectContaining({ source: 'run.services', status: 'complete', count: 1 }),
  ]));
  expect(maxActive).toBeLessThanOrEqual(8);
  expect(requested.filter(url => url.pathname.endsWith('/global/networks')).map(url => url.searchParams.get('pageToken')))
    .toEqual([null, 'next page']);
  expect(requested.some(url => url.pathname.endsWith('/locations/-/services'))).toBe(false);
  expect(architecture.nodes).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: vmId, networkId, kind: 'vm' }),
    expect.objectContaining({ id: networkId, kind: 'external-reference' }),
    expect.objectContaining({ id: tunnelId, kind: 'vpn-tunnel' }),
  ]));
  expect(architecture.edges).toEqual(expect.arrayContaining([
    expect.objectContaining({ from: vmId, to: networkId, evidence: 'networkInterfaces[].network' }),
    expect.objectContaining({ from: tunnelId, to: 'gcp-architecture://' + projectId + '/vpn-peers/203.0.113.9', evidence: 'peerIp' }),
    expect.objectContaining({ label: 'Configured Cloud Run endpoint', evidence: 'cloudRun.ingress + uri' }),
    expect.objectContaining({ to: '//secretmanager.googleapis.com/projects/' + projectId + '/secrets/config', label: 'Secret reference' }),
  ]));
  expect(JSON.stringify(architecture)).not.toContain('never-store');
});

test('retains denied sources as stale with the original observation timestamp, and removes them after a complete empty result', async () => {
  const { architecture: previous } = await scan(true);
  const { architecture: denied } = await scan(false);
  expect(denied.coverage).toContainEqual(expect.objectContaining({ source: 'compute.vpnTunnels', status: 'denied', count: 0 }));
  expect(JSON.stringify(denied)).not.toContain('embedded-account-token');

  const merged = retainIncompleteArchitecture(denied, previous);
  expect(merged.nodes).toContainEqual(expect.objectContaining({ id: tunnelId, stale: true, observedAt: previous.discoveredAt }));
  expect(merged.edges.some(edge => edge.from === tunnelId && edge.evidence === 'peerIp')).toBe(true);
  const empty = { ...denied, coverage: denied.coverage.map(entry => entry.source === 'compute.vpnTunnels'
    ? { ...entry, status: 'complete' as const } : entry) };
  expect(retainIncompleteArchitecture(empty, merged).nodes.some(node => node.id === tunnelId)).toBe(false);
});

test('links configured Internet frontends to their exact backends and attaches NAT and VPN to the right VPC', () => {
  const graph = new ArchitectureGraph(projectId, '2026-11-30T00:00:00.000Z');
  const global = 'global';
  const region = 'regions/us-central1';
  const compute = (scope: string, collection: string, name: string) =>
    'projects/' + projectId + '/' + scope + '/' + collection + '/' + name;
  const fq = (path: string) => '//compute.googleapis.com/' + path;
  const add = (kind: string, collection: string, name: string, scope: string, extra: GcpRecord = {}) =>
    graph.add('compute.' + collection, kind, collection, { scope, value: { name, ...extra } });
  const network = compute(global, 'networks', 'primary');
  const otherNetwork = compute(global, 'networks', 'other');
  const subnet = compute(region, 'subnetworks', 'private');
  const rule = compute(global, 'forwardingRules', 'ingress');
  const proxy = compute(global, 'targetHttpsProxies', 'https');
  const map = compute(global, 'urlMaps', 'app');
  const backend = compute(global, 'backendServices', 'api-backend');
  const neg = compute(region, 'networkEndpointGroups', 'api-endpoints');
  const router = compute(region, 'routers', 'router');
  const gateway = compute(region, 'vpnGateways', 'gateway');
  const cloudRunName = 'projects/' + projectId + '/locations/us-central1/services/api';
  const dnsRecord = '//dns.googleapis.com/projects/' + projectId + '/managedZones/domain/rrsets/api.example.test./A';

  add('network', 'networks', 'primary', global);
  add('network', 'networks', 'other', global);
  add('subnet', 'subnetworks', 'private', region, { network });
  add('forwarding-rule', 'forwardingRules', 'ingress', global, {
    loadBalancingScheme: 'EXTERNAL_MANAGED', IPAddress: '198.51.100.2', target: proxy,
  });
  add('load-balancer-proxy', 'targetHttpsProxies', 'https', global, { urlMap: map });
  add('url-map', 'urlMaps', 'app', global, { defaultService: backend });
  add('backend-service', 'backendServices', 'api-backend', global, { backends: [{ group: neg }] });
  add('network-endpoint-group', 'networkEndpointGroups', 'api-endpoints', region, { cloudRun: { service: 'api' } });
  graph.add('run.services', 'cloud-run', 'services', { value: { name: cloudRunName, ingress: 'INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER' } });
  graph.add('dns.managedZones', 'dns-zone', 'managedZones', { value: { name: 'domain', visibility: 'public' } });
  graph.add('dns.resourceRecordSets', 'dns-record', 'rrsets', {
    scope: 'domain', value: { name: 'api.example.test.', type: 'A', rrdatas: ['198.51.100.2'] },
  });
  add('router', 'routers', 'router', region, {
    network, nats: [{ name: 'nat', type: 'PUBLIC', sourceSubnetworkIpRangesToNat: 'LIST_OF_SUBNETWORKS',
      subnetworks: [{ name: subnet }] }],
  });
  add('vpn-gateway', 'vpnGateways', 'gateway', region, { network });
  add('vpn-tunnel', 'vpnTunnels', 'tunnel', region, { vpnGateway: gateway, router });
  add('vm', 'instances', 'worker', 'zones/us-central1-a', {
    networkInterfaces: [{ network, subnetwork: subnet }, { network: otherNetwork }],
  });

  const { nodes, edges } = graph.finish();
  const pairs = edges.map(({ from, to }) => [from, to]);
  const internet = 'gcp-architecture://' + projectId + '/internet';
  const nat = fq(router) + '/nats/nat';
  expect(pairs).toEqual(expect.arrayContaining([
    [internet, fq(rule)], [dnsRecord, fq(rule)], [fq(rule), fq(proxy)], [fq(proxy), fq(map)],
    [fq(map), fq(backend)], [fq(backend), fq(neg)], [fq(neg), '//run.googleapis.com/' + cloudRunName],
    [nat, fq(subnet)], [nat, internet], [tunnelId, fq(gateway)], [tunnelId, fq(network)],
    [vmId, fq(network)], [vmId, fq(otherNetwork)],
  ]));
  expect(nodes.find(node => node.id === vmId)?.networkId).toBeUndefined();
  expect(nodes.find(node => node.id === vmId)?.subnetId).toBeUndefined();
  expect(pairs).not.toContainEqual([internet, '//run.googleapis.com/' + cloudRunName]);
});

test('conservatively classifies organisation-policy location restrictions without swallowing genuine errors', () => {
  const url = 'https://run.googleapis.com/v2/projects/p/locations/me-central2/services';
  expect(isPolicyClosedRegionError(new GcpApiError('Access to the region is unavailable.', 403, url, 'LOCATION_POLICY_VIOLATED'))).toBe(true);
  expect(isPolicyClosedRegionError(new GcpApiError('Request violates constraint constraints/gcp.resourceLocations on me-central2.', 400, url))).toBe(true);
  expect(isPolicyClosedRegionError(new GcpApiError('Location me-central2 is not permitted by organization policy.', 403, url))).toBe(true);

  // Must NOT swallow permission-denied, API-disabled, auth, or generic failures.
  expect(isPolicyClosedRegionError(new GcpApiError('Permission denied on locations/me-central2.', 403, url))).toBe(false);
  expect(isPolicyClosedRegionError(new GcpApiError('Caller does not have permission run.services.list.', 403, url))).toBe(false);
  expect(isPolicyClosedRegionError(new GcpApiError('Cloud Run API has not been used.', 403, url, 'SERVICE_DISABLED'))).toBe(false);
  expect(isPolicyClosedRegionError(new GcpApiError('Unauthenticated', 401, url, 'LOCATION_POLICY_VIOLATED'))).toBe(false);
  expect(isPolicyClosedRegionError(new GcpApiError('Invalid argument', 400, url))).toBe(false);
  expect(isPolicyClosedRegionError(new GcpApiError('Internal server error', 500, url))).toBe(false);
});

test('records policy-closed regions as non-failure coverage without marking the sync partial', async () => {
  const architecture = await discoverGcpProjectArchitecture({
    async getAccessToken() { return 'unused'; },
    async requestJson<T>(_project: string, rawUrl: string): Promise<T> {
      const url = new URL(rawUrl);
      if (url.hostname === 'run.googleapis.com' && url.pathname.endsWith('/locations')) {
        return { locations: [{ locationId: 'us-central1' }, { locationId: 'me-central2' }] } as T;
      }
      if (url.pathname.includes('/locations/me-central2/')) {
        throw new GcpApiError('raw org policy message for me-central2', 403, rawUrl, 'LOCATION_POLICY_VIOLATED');
      }
      if (url.pathname.endsWith('/locations/us-central1/services')) {
        return { services: [{ name: `projects/${projectId}/locations/us-central1/services/api` }] } as T;
      }
      if (url.hostname === 'vpcaccess.googleapis.com' && url.pathname.endsWith('/locations')) {
        return { locations: [{ locationId: 'me-central2' }] } as T;
      }
      return {} as T;
    },
  }, projectId);

  const runServices = architecture.coverage.find(item => item.source === 'run.services');
  expect(runServices).toEqual({
    source: 'run.services',
    status: 'complete',
    count: 1,
    issues: [{
      scope: 'me-central2',
      status: 'policy_restricted',
      reason: 'location_policy_restricted',
      message: 'Not available under organisation policy.',
    }],
  });
  const vpcConnectors = architecture.coverage.find(item => item.source === 'vpcaccess.connectors');
  expect(vpcConnectors).toMatchObject({
    source: 'vpcaccess.connectors',
    status: 'policy_restricted',
    reason: 'location_policy_restricted',
    count: 0,
  });
  expect(architecture.coverage.every(isCompleteArchitectureCoverage)).toBe(true);
  expect(JSON.stringify(architecture)).not.toContain('raw org policy message');

  // Genuine failure alongside a policy-closed region still marks the source partial.
  const mixed = await discoverGcpProjectArchitecture({
    async getAccessToken() { return 'unused'; },
    async requestJson<T>(_project: string, rawUrl: string): Promise<T> {
      const url = new URL(rawUrl);
      if (url.hostname === 'run.googleapis.com' && url.pathname.endsWith('/locations')) {
        return { locations: [{ locationId: 'us-central1' }, { locationId: 'me-central2' }, { locationId: 'europe-west1' }] } as T;
      }
      if (url.pathname.includes('/locations/me-central2/')) {
        throw new GcpApiError('region closed', 403, rawUrl, 'LOCATION_POLICY_VIOLATED');
      }
      if (url.pathname.includes('/locations/europe-west1/')) {
        throw new GcpApiError('permission denied', 403, rawUrl);
      }
      return {} as T;
    },
  }, projectId);
  expect(mixed.coverage.find(item => item.source === 'run.services')).toMatchObject({
    status: 'partial',
    issues: expect.arrayContaining([
      expect.objectContaining({ scope: 'me-central2', status: 'policy_restricted', reason: 'location_policy_restricted' }),
      expect.objectContaining({ scope: 'europe-west1', status: 'denied', reason: 'access_denied' }),
    ]),
  });

  // retainIncompleteArchitecture does not treat policy_restricted as incomplete.
  const merged = retainIncompleteArchitecture(architecture, {
    ...architecture,
    nodes: [{ id: '//vpcaccess.googleapis.com/projects/architecture-project/locations/me-central2/connectors/old', kind: 'vpc-connector', name: 'old', source: 'vpcaccess.connectors' }],
  });
  expect(merged.nodes.some(node => node.name === 'old')).toBe(false);
});
