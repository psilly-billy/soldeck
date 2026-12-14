import { isIP } from 'node:net';
import type { ArchitectureEdge, ArchitectureNode } from '@soldeck/core';

export type GcpRecord = Record<string, unknown>;
export interface ListedResource { value: GcpRecord; scope?: string }

export function object(value: unknown): GcpRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as GcpRecord : undefined;
}

export function list(value: unknown): GcpRecord[] {
  return Array.isArray(value) ? value.map(object).filter(item => item !== undefined) : [];
}

export function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.length ? value : undefined;
}

const computeHost = 'compute.googleapis.com';
const scopePattern = /^(?:global|(?:regions|zones)\/[a-z][a-z0-9-]+)$/;
const resourcePath = /^projects\/[a-zA-Z0-9:._-]+\/(?:global|(?:regions|zones)\/[a-z][a-z0-9-]+)\/[a-zA-Z][a-zA-Z0-9]+\/[a-zA-Z0-9._-]+$/;

function basename(value: string | undefined): string | undefined {
  return value?.split('/').at(-1);
}

function computeId(projectId: string, value: unknown, scope?: string, collection?: string): string | undefined {
  const raw = string(value);
  if (!raw) return undefined;
  const path = raw.replace(/^(?:(?:https?:)?\/\/(?:www\.googleapis\.com|compute\.googleapis\.com)\/)?(?:compute\/(?:v1|beta|alpha)\/)?/, '');
  const qualified = path.startsWith('projects/') ? path
    : /^(?:global|regions|zones)\//.test(path) ? 'projects/' + projectId + '/' + path
    : scope && collection ? 'projects/' + projectId + '/' + scope + '/' + collection + '/' + path
    : undefined;
  return qualified && resourcePath.test(qualified) ? '//' + computeHost + '/' + qualified : undefined;
}

function apiId(api: string, value: unknown): string | undefined {
  const raw = string(value);
  if (!raw) return undefined;
  const path = raw.replace(new RegExp('^(?:https:)?//' + api.replace(/\./g, '\\.') + '/(?:v[12]/)?'), '');
  return /^projects\/[a-zA-Z0-9:._-]+\/(?:[a-zA-Z0-9._-]+\/)*[a-zA-Z0-9._-]+$/.test(path) ? '//' + api + '/' + path : undefined;
}

function locationOf(id: string): string | undefined {
  const location = /\/(?:regions|zones|locations)\/([^/]+)/.exec(id)?.[1];
  return location?.replace(/^(.*[0-9])-[a-z]$/, '$1');
}

function limitedDetails(value: GcpRecord, keys: readonly string[]): NonNullable<ArchitectureNode['details']> {
  const details: NonNullable<ArchitectureNode['details']> = {};
  for (const key of keys) {
    const field = value[key];
    if (typeof field === 'string' || typeof field === 'boolean' || typeof field === 'number') details[key] = field;
    if (Array.isArray(field)) {
      const strings = field.filter((item): item is string => typeof item === 'string');
      if (strings.length) details[key] = strings;
    }
  }
  return details;
}

const networkFields = {
  network: ['autoCreateSubnetworks', 'mtu'],
  subnet: ['ipCidrRange', 'ipv6CidrRange', 'stackType', 'purpose', 'role', 'privateIpGoogleAccess'],
  route: ['destRange', 'priority', 'routeType', 'routeStatus', 'tags', 'nextHopIp'],
  firewall: ['direction', 'priority', 'disabled', 'sourceRanges', 'destinationRanges', 'sourceTags', 'targetTags', 'sourceServiceAccounts', 'targetServiceAccounts'],
  router: [],
  'vpn-gateway': ['stackType', 'redundancyType'],
  'vpn-tunnel': ['status', 'ikeVersion', 'peerIp', 'localTrafficSelector', 'remoteTrafficSelector'],
  address: ['address', 'addressType', 'purpose', 'ipVersion', 'status', 'prefixLength'],
  'forwarding-rule': ['IPAddress', 'IPProtocol', 'portRange', 'ports', 'allPorts', 'loadBalancingScheme', 'pscConnectionStatus'],
  'load-balancer-proxy': [],
  'target-pool': [],
  'target-instance': [],
  'url-map': [],
  'backend-service': ['protocol', 'loadBalancingScheme', 'portName'],
  'backend-bucket': [],
  'network-endpoint-group': ['networkEndpointType', 'size'],
  'instance-group': ['size'],
  'instance-group-manager': ['targetSize'],
  'service-attachment': ['connectionPreference'],
  vm: ['status'],
} as const;

function rules(value: unknown): string[] {
  return list(value).flatMap(item => {
    const protocol = string(item.IPProtocol);
    const ports = Array.isArray(item.ports) ? item.ports.filter(port => typeof port === 'string') : [];
    return protocol ? [protocol + (ports.length ? ':' + ports.join(',') : '')] : [];
  });
}

function publicIps(interfaces: GcpRecord[]): string[] {
  return [...new Set(interfaces.flatMap(nic => [
    ...list(nic.accessConfigs).flatMap(config => string(config.natIP) ?? []),
    ...list(nic.ipv6AccessConfigs).flatMap(config => string(config.externalIpv6) ?? []),
  ]).filter(address => isIP(address)))];
}

export class ArchitectureGraph {
  private readonly nodes = new Map<string, ArchitectureNode>();
  private readonly edges = new Map<string, ArchitectureEdge>();
  private readonly listedProjectNumbers = new Set<string>();
  private readonly internetId: string;

  constructor(private readonly projectId: string, private readonly discoveredAt: string) {
    this.internetId = 'gcp-architecture://' + projectId + '/internet';
  }

  private node(node: ArchitectureNode) {
    this.nodes.set(node.id, node);
  }

  private edge(from: string, to: string | undefined, label: string, evidence: string) {
    if (!to || from === to) return;
    const edge = { from, to, label, evidence };
    this.edges.set(JSON.stringify([from, to, label, evidence]), edge);
  }

  private internet() {
    this.node({ id: this.internetId, kind: 'internet', name: 'Internet' });
    return this.internetId;
  }

  private connectNetworks(node: ArchitectureNode, contextProject: string, pairs: GcpRecord[], evidence: string, networkLabel = 'Network attachment', subnetLabel = 'Subnet attachment') {
    const networks = new Set<string>();
    const subnets = new Set<string>();
    for (const pair of pairs) {
      const network = computeId(contextProject, pair.network, 'global', 'networks');
      const subnet = node.region ? computeId(contextProject, pair.subnetwork, 'regions/' + node.region, 'subnetworks')
        : computeId(contextProject, pair.subnetwork);
      if (network) networks.add(network);
      if (subnet) subnets.add(subnet);
      this.edge(node.id, network, networkLabel, evidence + 'network');
      this.edge(node.id, subnet, subnetLabel, evidence + 'subnetwork');
    }
    if (networks.size === 1) node.networkId = [...networks][0];
    if (networks.size <= 1 && subnets.size === 1) node.subnetId = [...subnets][0];
  }

  private addCompute(node: ArchitectureNode, value: GcpRecord, collection: string, contextProject: string, scope: string) {
    const id = node.id;
    const kind = node.kind as keyof typeof networkFields;
    const details = node.details = limitedDetails(value, networkFields[kind]);
    const link = (raw: unknown, label: string, evidence: string) =>
      this.edge(id, computeId(contextProject, raw), label, evidence);
    if (kind === 'vm') {
      const zone = /\/zones\/([^/]+)/.exec(id)?.[1];
      if (zone) details.zone = zone;
      const interfaces = list(value.networkInterfaces);
      this.connectNetworks(node, contextProject, interfaces, 'networkInterfaces[].');
      const internalIps = interfaces.flatMap(nic => [nic.networkIP, nic.ipv6Address])
        .filter((ip): ip is string => typeof ip === 'string' && Boolean(isIP(ip)));
      if (internalIps.length) details.internalIps = internalIps;
      const externalIps = publicIps(interfaces);
      if (externalIps.length) {
        details.externalIps = externalIps;
        this.edge(id, this.internet(), 'External IP', 'networkInterfaces[].accessConfigs');
      }
      const machineType = basename(string(value.machineType));
      if (machineType) details.machineType = machineType;
    } else {
      this.connectNetworks(node, contextProject, [value], '');
    }
    switch (kind) {
      case 'network': {
        const routingMode = string(object(value.routingConfig)?.routingMode);
        if (routingMode) details.routingMode = routingMode;
        for (const peer of list(value.peerings)) {
          const name = string(peer.name);
          if (!name || !/^[a-zA-Z0-9._-]+$/.test(name)) continue;
          const peerId = id + '/peerings/' + name;
          this.node({ id: peerId, kind: 'peering', name, parentId: id, networkId: id,
            source: node.source, observedAt: this.discoveredAt,
            details: limitedDetails(peer, ['state', 'exportCustomRoutes', 'importCustomRoutes']) });
          this.edge(peerId, id, 'Local VPC', 'network.peerings');
          this.edge(peerId, computeId(contextProject, peer.network), 'Peer network', 'network.peerings[].network');
        }
        break;
      }
      case 'subnet': {
        const secondaryRanges = list(value.secondaryIpRanges).flatMap(range => string(range.ipCidrRange) ?? []);
        if (secondaryRanges.length) details.secondaryRanges = secondaryRanges;
        break;
      }
      case 'firewall': {
        const allowed = rules(value.allowed);
        const denied = rules(value.denied);
        if (allowed.length) details.allowed = allowed;
        if (denied.length) details.denied = denied;
        break;
      }
      case 'route': {
        if (basename(string(value.nextHopGateway)) === 'default-internet-gateway') {
          this.edge(id, this.internet(), 'Internet gateway', 'nextHopGateway');
        } else link(value.nextHopGateway, 'Next hop gateway', 'nextHopGateway');
        link(value.nextHopInstance, 'Next hop VM', 'nextHopInstance');
        link(value.nextHopVpnTunnel, 'Next hop VPN tunnel', 'nextHopVpnTunnel');
        link(value.nextHopIlb, 'Next hop load balancer', 'nextHopIlb');
        link(value.nextHopNetwork, 'Next hop network', 'nextHopNetwork');
        const peering = string(value.nextHopPeering);
        if (peering && node.networkId && /^[a-zA-Z0-9._-]+$/.test(peering)) {
          this.edge(id, node.networkId + '/peerings/' + peering, 'Next hop peering', 'nextHopPeering');
        }
        break;
      }
      case 'router': {
        const bgp = object(value.bgp);
        if (typeof bgp?.asn === 'number') details.bgpAsn = bgp.asn;
        const advertised = list(bgp?.advertisedIpRanges).flatMap(range => string(range.range) ?? []);
        if (advertised.length) details.advertisedRanges = advertised;
        const peers = list(value.bgpPeers).flatMap(peer => {
          const peerIp = string(peer.peerIpAddress) ?? string(peer.peerIpv6NexthopAddress);
          return peerIp && isIP(peerIp) && typeof peer.peerAsn === 'number' ? [peerIp + ' (AS' + peer.peerAsn + ')'] : [];
        });
        if (peers.length) details.bgpPeers = peers;
        for (const nat of list(value.nats)) {
          const name = string(nat.name);
          if (!name || !/^[a-zA-Z0-9._-]+$/.test(name)) continue;
          const natId = id + '/nats/' + name;
          this.node({ id: natId, kind: 'nat', name, region: node.region, parentId: id, networkId: node.networkId,
            source: node.source, observedAt: this.discoveredAt,
            details: limitedDetails(nat, ['type', 'sourceSubnetworkIpRangesToNat', 'natIpAllocateOption', 'endpointTypes']) });
          this.edge(natId, id, 'Cloud Router', 'routers[].nats');
          for (const subnet of list(nat.subnetworks)) {
            this.edge(natId, computeId(contextProject, subnet.name, scope, 'subnetworks'), 'Configured subnet', 'nat.subnetworks[].name');
          }
          const selection = string(nat.sourceSubnetworkIpRangesToNat);
          if (selection === 'ALL_SUBNETWORKS_ALL_IP_RANGES' || selection === 'ALL_SUBNETWORKS_ALL_PRIMARY_IP_RANGES') {
            this.edge(natId, node.networkId, 'All subnets in region', 'nat.sourceSubnetworkIpRangesToNat');
          }
          if (Array.isArray(nat.natIps)) {
            for (const ip of nat.natIps) this.edge(natId, computeId(contextProject, ip), 'NAT address', 'nat.natIps');
          }
          if (!nat.type || nat.type === 'PUBLIC') this.edge(natId, this.internet(), 'Public NAT configuration', 'nat.type');
        }
        break;
      }
      case 'vpn-gateway': {
        const interfaces = list(value.vpnInterfaces).concat(list(value.interfaces));
        const ips = interfaces.flatMap(iface => [iface.ipAddress, iface.ipv6Address])
          .filter((ip): ip is string => typeof ip === 'string' && Boolean(isIP(ip)));
        if (ips.length) details.interfaceIps = ips;
        this.computeLinks(node.id, contextProject, value.forwardingRules, 'Gateway forwarding rule', 'forwardingRules');
        break;
      }
      case 'vpn-tunnel': {
        const gateway = computeId(contextProject, value.vpnGateway ?? value.targetVpnGateway);
        if (gateway) node.parentId = gateway;
        link(value.vpnGateway, 'HA VPN gateway', 'vpnGateway');
        link(value.targetVpnGateway, 'Classic VPN gateway', 'targetVpnGateway');
        link(value.router, 'Cloud Router', 'router');
        link(value.peerExternalGateway, 'VPN peer', 'peerExternalGateway');
        link(value.peerGcpGateway, 'VPN peer', 'peerGcpGateway');
        const peerIp = string(value.peerIp);
        if (!value.peerExternalGateway && !value.peerGcpGateway && peerIp && isIP(peerIp)) {
          const peerId = 'gcp-architecture://' + this.projectId + '/vpn-peers/' + peerIp;
          this.node({ id: peerId, kind: 'external-reference', name: peerIp, details: { resourceType: 'VPN peer IP' } });
          this.edge(id, peerId, 'VPN peer', 'peerIp');
        }
        break;
      }
      case 'address':
        this.computeLinks(id, contextProject, value.users, 'Address user', 'users');
        break;
      case 'forwarding-rule':
        link(value.target, 'Forwarding target', 'forwardingRule.target');
        link(value.backendService, 'Backend service', 'forwardingRule.backendService');
        if (value.loadBalancingScheme === 'EXTERNAL' || value.loadBalancingScheme === 'EXTERNAL_MANAGED') {
          this.edge(this.internet(), id, 'External frontend', 'forwardingRule.loadBalancingScheme');
        }
        break;
      case 'load-balancer-proxy':
        details.proxyType = collection;
        link(value.urlMap, 'URL map', 'targetProxy.urlMap');
        link(value.service, 'Backend service', 'targetProxy.service');
        break;
      case 'url-map': {
        const target = (rule: GcpRecord, evidence: string) => {
          link(rule.defaultService, 'Default backend', evidence + 'defaultService');
          link(rule.service, 'Configured backend', evidence + 'service');
          for (const field of ['defaultRouteAction', 'routeAction']) {
            for (const backend of list(object(rule[field])?.weightedBackendServices)) {
              link(backend.backendService, 'Weighted backend', evidence + field + '.weightedBackendServices[].backendService');
            }
          }
        };
        target(value, 'urlMap.');
        const hosts = list(value.hostRules).flatMap(rule => Array.isArray(rule.hosts) ? rule.hosts : [])
          .filter((host): host is string => typeof host === 'string');
        const matchers = list(value.pathMatchers);
        const paths = matchers.flatMap(matcher => [
          ...list(matcher.pathRules).flatMap(rule => Array.isArray(rule.paths) ? rule.paths : []),
          ...list(matcher.routeRules).flatMap(rule => list(rule.matchRules).flatMap(match =>
            [match.fullPathMatch, match.prefixMatch, match.pathTemplateMatch])),
        ]).filter((path): path is string => typeof path === 'string');
        if (hosts.length) details.hostRules = [...new Set(hosts)].slice(0, 100);
        if (paths.length) details.pathRules = [...new Set(paths)].slice(0, 100);
        for (const matcher of matchers) {
          target(matcher, 'urlMap.pathMatchers[].');
          for (const path of list(matcher.pathRules)) target(path, 'urlMap.pathMatchers[].pathRules[].');
          for (const route of list(matcher.routeRules)) target(route, 'urlMap.pathMatchers[].routeRules[].');
        }
        break;
      }
      case 'backend-service':
        for (const backend of list(value.backends)) link(backend.group, 'Configured backend group', 'backendService.backends[].group');
        break;
      case 'backend-bucket': {
        const bucket = string(value.bucketName);
        if (bucket) this.edge(id, apiId('storage.googleapis.com', 'projects/_/buckets/' + bucket), 'Cloud Storage bucket', 'backendBucket.bucketName');
        break;
      }
      case 'target-pool':
        this.computeLinks(id, contextProject, value.instances, 'Pool member', 'targetPool.instances');
        link(value.backupPool, 'Backup target pool', 'targetPool.backupPool');
        break;
      case 'target-instance':
        link(value.instance, 'Target VM', 'targetInstance.instance');
        break;
      case 'network-endpoint-group': {
        const service = string(object(value.cloudRun)?.service);
        if (service && node.region) {
          this.edge(id, apiId('run.googleapis.com', 'projects/' + contextProject + '/locations/' + node.region + '/services/' + service),
            'Cloud Run backend', 'networkEndpointGroup.cloudRun.service');
        }
        if (object(value.cloudRun)?.urlMask) details.cloudRunUrlMaskConfigured = true;
        break;
      }
      case 'instance-group-manager':
        link(value.instanceGroup, 'Instance group', 'instanceGroup');
        break;
      case 'service-attachment':
        link(value.targetService, 'Producer service', 'serviceAttachment.targetService');
        this.computeLinks(id, contextProject, value.natSubnets, 'NAT subnet', 'serviceAttachment.natSubnets');
        break;
    }
  }

  private computeLinks(from: string, project: string, links: unknown, label: string, evidence: string) {
    if (!Array.isArray(links)) return;
    for (const target of links) this.edge(from, computeId(project, target), label, evidence);
  }

  add(source: string, kind: string, collection: string, { value, scope }: ListedResource): boolean {
    const name = string(value.name);
    if (!name) return false;
    if (source.startsWith('compute.')) {
      const id = computeId(this.projectId, value.selfLink) ??
        (scope && scopePattern.test(scope) ? computeId(this.projectId, name, scope, collection) : undefined);
      if (!id) return false;
      this.recordListedProject(id);
      const contextProject = /\/projects\/([^/]+)/.exec(id)?.[1] ?? this.projectId;
      const node: ArchitectureNode = { id, kind, name, region: locationOf(id), source, observedAt: this.discoveredAt };
      this.addCompute(node, value, collection, contextProject, scope ?? 'global');
      this.node(node);
      return true;
    }

    if (kind === 'dns-zone' || kind === 'dns-record') return this.addDns(source, kind, name, value, scope);

    const region = scope ?? string(value.location) ?? string(value.region);
    const api = source.split('.')[0];
    const cloudSql = kind === 'cloud-sql';
    const resourceName = kind === 'bucket' ? 'projects/_/buckets/' + name
      : cloudSql ? 'projects/' + this.projectId + '/instances/' + name
      : kind === 'gke-cluster' && region ? 'projects/' + this.projectId + '/locations/' + region + '/clusters/' + name
      : name;
    const id = apiId(cloudSql ? 'sqladmin.googleapis.com' : api + '.googleapis.com', resourceName);
    if (!id) return false;
    this.recordListedProject(id);
    const node: ArchitectureNode = { id, kind, name: basename(name) ?? name, region: locationOf(id) ?? region,
      source, observedAt: this.discoveredAt };
    const contextProject = /\/projects\/([^/]+)/.exec(id)?.[1] ?? this.projectId;
    switch (kind) {
      case 'gke-cluster': {
        const config = object(value.networkConfig);
        this.connectNetworks(node, contextProject, [{
          network: config?.network ?? value.network, subnetwork: config?.subnetwork ?? value.subnetwork,
        }], 'networkConfig.');
        node.details = limitedDetails(value, ['status', 'location']);
        const privateNodes = object(value.privateClusterConfig)?.enablePrivateNodes;
        if (typeof privateNodes === 'boolean') node.details.privateNodes = privateNodes;
        const autopilot = object(value.autopilot)?.enabled;
        if (typeof autopilot === 'boolean') node.details.autopilot = autopilot;
        for (const pool of list(value.nodePools)) {
          this.computeLinks(id, contextProject, pool.instanceGroupUrls, 'Node pool instance group', 'nodePools[].instanceGroupUrls');
        }
        break;
      }
      case 'cloud-run':
      case 'cloud-run-job': {
        const outerTemplate = object(value.template);
        const template = kind === 'cloud-run-job' ? object(outerTemplate?.template) : outerTemplate;
        const access = object(template?.vpcAccess);
        node.details = limitedDetails(value, ['ingress', 'defaultUriDisabled', 'invokerIamDisabled']);
        if (kind === 'cloud-run' && typeof value.uri === 'string' && /^https:\/\/[a-z0-9.-]+\/?$/i.test(value.uri)) {
          node.details.endpoint = value.uri;
          if (value.ingress === 'INGRESS_TRAFFIC_ALL' && value.defaultUriDisabled !== true) {
            node.details.endpointAccess = 'Ingress permits internet traffic. Effective IAM access was not evaluated.';
            this.edge(this.internet(), id, 'Configured Cloud Run endpoint', 'cloudRun.ingress + uri');
          }
        }
        this.cloudRunReferences(id, contextProject, template);
        if (access) {
          const egress = string(access.egress);
          if (egress) node.details.egress = egress;
          const interfaces = list(access.networkInterfaces).map(nic => ({ network: nic.network, subnetwork: nic.subnetwork }));
          this.connectNetworks(node, contextProject, interfaces, 'vpcAccess.networkInterfaces[].', 'VPC egress network', 'VPC egress subnet');
          this.edge(id, apiId('vpcaccess.googleapis.com', access.connector), 'VPC access connector', 'vpcAccess.connector');
        }
        break;
      }
      case 'vpc-connector': {
        const subnet = object(value.subnet);
        const hostProject = string(subnet?.projectId) ?? contextProject;
        this.connectNetworks(node, hostProject, [{ network: value.network, subnetwork: subnet?.name }], '');
        node.details = limitedDetails(value, ['state', 'ipCidrRange']);
        break;
      }
      case 'cloud-sql': {
        const settings = object(value.settings);
        const ipConfig = object(settings?.ipConfiguration);
        node.details = {
          ...limitedDetails(value, ['state', 'databaseVersion']),
          ...limitedDetails(settings ?? {}, ['activationPolicy']),
          ...limitedDetails(ipConfig ?? {}, ['ipv4Enabled', 'sslMode']),
        };
        this.connectNetworks(node, contextProject, [{ network: ipConfig?.privateNetwork }], 'settings.ipConfiguration.private', 'Private network configuration');
        const pscEnabled = object(ipConfig?.pscConfig)?.pscEnabled;
        if (typeof pscEnabled === 'boolean') node.details.pscEnabled = pscEnabled;
        this.edge(id, computeId(contextProject, value.pscServiceAttachmentLink), 'Private Service Connect attachment', 'pscServiceAttachmentLink');
        const master = string(value.masterInstanceName);
        if (master) {
          const [project, instance] = master.includes(':') ? master.split(':', 2) : [contextProject, master];
          this.edge(id, apiId('sqladmin.googleapis.com', 'projects/' + project + '/instances/' + instance), 'Primary database', 'masterInstanceName');
        }
        break;
      }
      case 'bucket':
        node.details = limitedDetails(value, ['locationType', 'storageClass']);
        break;
    }
    this.node(node);
    return true;
  }

  private addDns(source: string, kind: string, name: string, value: GcpRecord, scope?: string): boolean {
    const zone = kind === 'dns-zone' ? name : scope;
    if (!zone || !/^[a-z][a-z0-9-]+$/.test(zone)) return false;
    const parentId = '//dns.googleapis.com/projects/' + this.projectId + '/managedZones/' + zone;
    if (kind === 'dns-zone') {
      const node = { id: parentId, kind, name, source, observedAt: this.discoveredAt,
        details: limitedDetails(value, ['dnsName', 'visibility']) };
      for (const network of list(object(value.privateVisibilityConfig)?.networks)) {
        this.edge(parentId, computeId(this.projectId, network.networkUrl), 'Private zone VPC', 'privateVisibilityConfig.networks[].networkUrl');
      }
      this.node(node);
      return true;
    }
    const type = string(value.type);
    if (!type || !/^[A-Z0-9]+$/.test(type) || !/^[a-z0-9_.*\\-]+$/i.test(name)) return false;
    const id = parentId + '/rrsets/' + encodeURIComponent(name.toLowerCase()) + '/' + type;
    const details = limitedDetails(value, ['type', 'ttl']);
    if (Array.isArray(value.rrdatas) && ['A', 'AAAA', 'CNAME'].includes(type)) {
      details.targets = value.rrdatas.filter(target => typeof target === 'string' && (type === 'CNAME'
        ? /^[a-z0-9.-]+$/i.test(target) : isIP(target) === (type === 'A' ? 4 : 6)));
    }
    this.node({ id, kind, name, source, observedAt: this.discoveredAt, parentId, details });
    this.edge(id, parentId, 'DNS zone', 'managedZones.rrsets');
    return true;
  }

  private connectDnsRecords() {
    const targets = new Map<string, ArchitectureNode[]>();
    const zoneNetworks = new Map<string, Set<string>>();
    for (const edge of this.edges.values()) {
      if (edge.evidence !== 'privateVisibilityConfig.networks[].networkUrl') continue;
      const networks = zoneNetworks.get(edge.from);
      if (networks) networks.add(edge.to);
      else zoneNetworks.set(edge.from, new Set([edge.to]));
    }
    for (const node of this.nodes.values()) {
      const address = node.kind === 'forwarding-rule' ? node.details?.IPAddress : undefined;
      const endpoint = node.kind === 'cloud-run' ? node.details?.endpoint : undefined;
      const key = typeof address === 'string' && isIP(address) ? address.toLowerCase()
        : typeof endpoint === 'string' ? new URL(endpoint).hostname.toLowerCase() : undefined;
      if (!key) continue;
      const matches = targets.get(key);
      if (matches) matches.push(node);
      else targets.set(key, [node]);
    }
    for (const node of this.nodes.values()) {
      const addresses = node.kind === 'dns-record' ? node.details?.targets : undefined;
      if (!Array.isArray(addresses)) continue;
      for (const address of addresses) {
        const matches = targets.get(address.toLowerCase().replace(/\.$/, '')) ?? [];
        const networks = node.parentId ? zoneNetworks.get(node.parentId) : undefined;
        for (const target of matches) {
          const scheme = target.details?.loadBalancingScheme;
          if (target.kind === 'forwarding-rule' && typeof scheme === 'string' && scheme.startsWith('INTERNAL') &&
            (!target.networkId || !networks?.has(target.networkId))) continue;
          this.edge(node.id, target.id, 'Configured DNS target', 'rrdatas matches ' +
            (target.kind === 'forwarding-rule' ? 'forwardingRule.IPAddress' : 'cloudRun.uri'));
        }
      }
    }
  }

  private cloudRunReferences(id: string, project: string, template: GcpRecord | undefined) {
    const secret = (value: unknown, evidence: string) => {
      const name = string(value);
      if (!name) return;
      const qualified = name.includes('/') ? name : 'projects/' + project + '/secrets/' + name;
      this.edge(id, apiId('secretmanager.googleapis.com', qualified), 'Secret reference', evidence);
    };
    for (const container of list(template?.containers)) {
      for (const env of list(container.env)) {
        secret(object(object(env.valueSource)?.secretKeyRef)?.secret, 'containers[].env[].valueSource.secretKeyRef');
      }
    }
    for (const volume of list(template?.volumes)) {
      secret(object(volume.secret)?.secret, 'volumes[].secret');
      const instances = object(volume.cloudSqlInstance)?.instances;
      if (!Array.isArray(instances)) continue;
      for (const connection of instances) {
        const parts = string(connection)?.split(':');
        if (parts?.length !== 3) continue;
        this.edge(id, apiId('sqladmin.googleapis.com', 'projects/' + parts[0] + '/instances/' + parts[2]),
          'Cloud SQL volume', 'volumes[].cloudSqlInstance.instances');
      }
    }
  }

  private recordListedProject(id: string) {
    // Only resource identities returned by this project's list requests establish
    // aliases. References to other projects must never establish an alias.
    const project = /\/projects\/([^/]+)/.exec(id)?.[1];
    if (project && /^\d+$/.test(project)) this.listedProjectNumbers.add(project);
  }

  private normalizeProjectAliases() {
    const normalize = (id: string) => id.replace(/\/projects\/([^/]+)\//, (match, project: string) =>
      this.listedProjectNumbers.has(project) ? '/projects/' + this.projectId + '/' : match);
    const nodes = [...this.nodes.values()];
    const edges = [...this.edges.values()];
    this.nodes.clear();
    this.edges.clear();
    for (const node of nodes) this.node({ ...node, id: normalize(node.id),
      ...(node.networkId ? { networkId: normalize(node.networkId) } : {}),
      ...(node.subnetId ? { subnetId: normalize(node.subnetId) } : {}),
      ...(node.parentId ? { parentId: normalize(node.parentId) } : {}),
    });
    for (const edge of edges) this.edge(normalize(edge.from), normalize(edge.to), edge.label, edge.evidence);
  }

  finish(): { nodes: ArchitectureNode[]; edges: ArchitectureEdge[] } {
    this.normalizeProjectAliases();
    this.connectDnsRecords();
    for (const node of this.nodes.values()) {
      if (node.kind !== 'vpn-tunnel' || !node.parentId) continue;
      const networkId = this.nodes.get(node.parentId)?.networkId;
      if (networkId) {
        node.networkId = networkId;
        this.edge(node.id, networkId, 'Gateway network', 'vpnGateway.network');
      }
    }
    const edges = [...this.edges.values()];
    for (const edge of edges) {
      if (this.nodes.has(edge.to)) continue;
      this.node({ id: edge.to, kind: 'external-reference', name: basename(edge.to) ?? edge.to, region: locationOf(edge.to) });
    }
    return {
      nodes: [...this.nodes.values()].sort((a, b) => a.id.localeCompare(b.id)),
      edges: edges.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to) || a.evidence.localeCompare(b.evidence)),
    };
  }
}
