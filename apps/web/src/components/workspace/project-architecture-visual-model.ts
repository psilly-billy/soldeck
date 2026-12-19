import type { ProjectArchitecture } from '@soldeck/core';
import type { WorkspaceResource } from './model';
import { buildArchitectureLayout, edgeKey, type ArchitectureNode, type ArchitectureEdge } from './project-architecture-model';
import { serviceCallers, type ServiceCallers } from './project-architecture-insights';

export interface MapItem {
  id: string;
  node?: ArchitectureNode;
  kind: string;
  title: string;
  members: ArchitectureNode[];
  networkId?: string;
  subnetId?: string;
  zone: 'outside' | 'entry' | 'workloads' | 'data' | 'network' | 'other';
}

export function isNetworkInventory(kind: string) {
  return kind === 'subnets' || kind === 'routing';
}

interface MapLink {
  id: string;
  from: string;
  to: string;
  label: string;
  tone: 'public' | 'private' | 'data' | 'network' | 'reference';
  paths: ArchitectureEdge[][];
}

const entryKinds = new Set(['forwarding-rule', 'load-balancer-proxy', 'url-map', 'backend-service',
  'backend-bucket', 'target-pool', 'target-instance', 'network-endpoint-group', 'instance-group']);
const workloadKinds = new Set(['cloud-run', 'cloud-run-job', 'vm', 'gke-cluster']);
const dataKinds = new Set(['cloud-sql', 'bucket', 'secret', 'pubsub-topic', 'artifact-registry']);
const networkSettings: Record<string, [string, string]> = {
  subnet: ['subnets', 'Subnets'],
  route: ['routing', 'Routes'],
  firewall: ['firewalls', 'Firewall rules'],
  router: ['routers', 'Network routers'],
  address: ['addresses', 'IP addresses'],
};
const backendHops: Record<string, string[]> = {
  'forwarding-rule': ['load-balancer-proxy', 'backend-service', 'target-pool', 'target-instance'],
  'load-balancer-proxy': ['url-map', 'backend-service'],
  'url-map': ['backend-service', 'backend-bucket'],
  'backend-service': ['network-endpoint-group', 'instance-group'],
};
const routingReferences = new Set(['Forwarding target', 'Backend service', 'URL map', 'Default backend',
  'Configured backend', 'Weighted backend', 'Configured backend group']);

/** The link from the Internet to a Cloud Run service, by who may call it. */
const ENDPOINT_LABEL: Record<ServiceCallers, string> = {
  anyone: 'Public endpoint',
  sign_in: 'Sign-in required',
  unknown: 'Sign-in unknown',
};

function connectionLabel(edge: ArchitectureEdge, source: MapItem, target: MapItem, callers: ServiceCallers): MapLink['label'] {
  switch (edge.label) {
    case 'Configured Cloud Run endpoint': return ENDPOINT_LABEL[callers];
    case 'External frontend': return 'Public entry';
    case 'External IP': return 'Public IP';
    case 'Internet gateway': return source.node ? 'Internet gateway' : 'Internet gateways';
    case 'Public NAT configuration': return 'Outbound access';
    case 'Next hop network': return source.networkId === target.id ? 'Routes within network' : 'Next hop network';
    case 'Secret reference': return 'Uses secret';
    case 'Cloud SQL volume': return 'Uses database';
    case 'Cloud Storage bucket': return source.zone === 'entry' ? 'Serves files' : 'Uses files';
    case 'Private network configuration': return 'Private connection';
    case 'VPC egress network':
    case 'VPC egress subnet': return 'Network access';
    case 'VPC access connector': return 'Via connector';
    case 'Private Service Connect attachment': return 'Private connection';
    case 'VPN peer': return 'VPN connection';
    case 'Peer network': return 'Network peering';
    case 'Configured subnet': return 'Covers subnet';
    case 'Configured DNS target': return 'Points to';
    case 'Network attachment':
    case 'Network interface subnet': return 'Connects to';
    case 'Cloud Run backend':
    case 'Configured backend group':
    case 'Forwarding target':
    case 'Default backend':
    case 'Configured backend':
    case 'Weighted backend':
    case 'Backend service': return target.zone === 'data' ? 'Serves files' : 'Sends requests';
    default: return edge.label;
  }
}

function connectionTone(edge: ArchitectureEdge, source: MapItem, target: MapItem): MapLink['tone'] {
  if (source.kind === 'vpn-tunnel' || source.kind === 'peering') return 'private';
  if (source.kind === 'external-reference' || target.kind === 'external-reference') return 'reference';
  if (source.zone === 'outside' || target.zone === 'outside' || source.zone === 'entry') return 'public';
  if (target.zone === 'data') return 'data';
  if (source.zone === 'network' || target.zone === 'network') return 'private';
  return edge.evidence ? 'network' : 'reference';
}

/** `resources`: the services Soldeck manages say who may call them (see `serviceCallers`). */
export function buildVisualTopology(
  architecture: ProjectArchitecture,
  expanded: ReadonlySet<string> = new Set(),
  resources: readonly WorkspaceResource[] = [],
) {
  const layout = buildArchitectureLayout(architecture);
  const outside = new Set(layout.outside.map(node => node.id));
  const parentOf = new Map<string, string>();
  const groups = new Map<string, ArchitectureNode[]>();
  const items = new Map<string, MapItem>();

  function group(node: ArchitectureNode, kind: string, title: string, zone: MapItem['zone'], networkId?: string) {
    const id = JSON.stringify(['cluster', networkId, kind]);
    const members = groups.get(id) ?? [];
    members.push(node);
    groups.set(id, members);
    items.set(id, { id, kind, title, members, networkId, zone });
    parentOf.set(node.id, id);
  }

  // Only hide an intermediary with one incoming reference, whose source is in the same scope
  // and is an allowed predecessor. Shared backends keep their own identity on the diagram.
  const entryParents = new Map<string, ArchitectureEdge>();
  for (const node of layout.nodes.values()) {
    const incoming = (layout.connections.get(node.id) ?? []).filter(edge => edge.to === node.id);
    if (incoming.length !== 1) continue;
    const edge = incoming[0];
    const predecessor = layout.nodes.get(edge.from)!;
    if (routingReferences.has(edge.label) && backendHops[predecessor.kind]?.includes(node.kind)
      && layout.placements.get(node.id)?.network === layout.placements.get(predecessor.id)?.network) {
      entryParents.set(node.id, edge);
    }
  }

  const subnetContents = new Map(
    layout.networks.flatMap(network => network.regions.flatMap(region => region.subnets.map(subnet => [subnet.node.id, subnet.resources] as const))),
  );
  for (const node of layout.nodes.values()) {
    const networkId = layout.placements.get(node.id)?.network.node.id;
    const setting = networkSettings[node.kind];
    if (networkId && setting && !(node.kind === 'subnet' && subnetContents.get(node.id)?.length)) {
      group(node, setting[0], setting[1], 'network', networkId);
    } else if (node.kind === 'dns-record') {
      group(node, 'dns-records', 'DNS records', 'entry');
    }
  }

  for (const node of layout.nodes.values()) {
    let root = node.id;
    const seen = new Set([root]);
    while (entryParents.has(root) && !seen.has(entryParents.get(root)!.from)) {
      root = entryParents.get(root)!.from;
      seen.add(root);
    }
    if (root === node.id || layout.nodes.get(root)?.kind !== 'forwarding-rule') continue;
    const members = groups.get(root) ?? [];
    members.push(node);
    groups.set(root, members);
    parentOf.set(node.id, root);
  }

  for (const node of [...layout.nodes.values()].sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const networkId = layout.placements.get(node.id)?.network.node.id;
    const parent = parentOf.get(node.id);
    if (parent && (!expanded.has(parent) || isNetworkInventory(items.get(parent)?.kind ?? ''))) continue;
    const subnetId = node.subnetId && subnetContents.get(node.subnetId)?.some(member => member.id === node.id)
      ? node.subnetId : undefined;
    const zone = outside.has(node.id) ? 'outside'
      : networkId ? 'network'
      : entryKinds.has(node.kind) || node.kind === 'dns-zone' || node.kind === 'dns-record' ? 'entry'
      : workloadKinds.has(node.kind) ? 'workloads'
      : dataKinds.has(node.kind) ? 'data' : 'other';
    items.set(node.id, { id: node.id, node, kind: node.kind, title: node.name, members: groups.get(node.id) ?? [],
      networkId, subnetId, zone });
  }

  for (const id of expanded) {
    const item = items.get(id);
    if (item?.node || isNetworkInventory(item?.kind ?? '')) continue;
    items.delete(id);
  }
  const displayId = (id: string) => items.has(id) ? id : parentOf.get(id);
  const links = new Map<string, MapLink>();
  for (const edge of layout.edges) {
    const from = displayId(edge.from);
    const to = displayId(edge.to);
    if (!from || !to || from === to) continue;
    const source = items.get(from)!;
    const target = items.get(to)!;
    const containment = (target.kind === 'network' && source.networkId === target.id
        && ['Local VPC', 'Network', 'VPC network', 'Network attachment', 'Gateway network'].includes(edge.label))
      || (target.kind === 'subnet' && source.subnetId === target.id && edge.label === 'Network interface subnet');
    if (containment) continue;
    // An outgoing link from a collapsed public entry must carry the ordered configuration
    // references from the entry to the intermediary that actually declared the link.
    const path = [edge];
    if (source.kind === 'forwarding-rule' && from !== edge.from) {
      let previous = entryParents.get(edge.from);
      while (previous) {
        path.unshift(previous);
        if (previous.from === from) break;
        previous = entryParents.get(previous.from);
      }
    }
    const endpoint = edge.label === 'Configured Cloud Run endpoint' ? layout.nodes.get(edge.to) : undefined;
    const callers = endpoint ? serviceCallers(endpoint, architecture.projectId, resources) : 'unknown';
    const label = connectionLabel(edge, source, target, callers);
    const tone = connectionTone(edge, source, target);
    const id = JSON.stringify([from, to, label, tone]);
    const link = links.get(id) ?? { id, from, to, label, tone, paths: [] };
    link.paths.push(path);
    links.set(id, link);
  }

  return { layout, items: [...items.values()], groups, parentOf, links: [...links.values()].sort((a, b) => a.id.localeCompare(b.id)) };
}

export type VisualTopology = ReturnType<typeof buildVisualTopology>;
export type VisualLink = VisualTopology['links'][number];

export function linksForNode(topology: VisualTopology, id: string) {
  return topology.layout.connections.get(id) ?? [];
}

function detailString(node: ArchitectureNode, key: string) {
  const value = node.details?.[key];
  return typeof value === 'string' && value.trim() ? value : undefined;
}

const routePurposes = ['Internet gateway', 'Within this VPC', 'VPN and peering', 'Other routes'] as const;
const nextHopTypes: Record<string, string> = {
  nextHopGateway: 'Gateway',
  nextHopInstance: 'VM',
  nextHopVpnTunnel: 'VPN tunnel',
  nextHopPeering: 'VPC peering',
  nextHopIlb: 'Load balancer',
  nextHopNetwork: 'VPC',
};

export function describeRoute(route: ArchitectureNode, topology: VisualTopology) {
  const destination = detailString(route, 'destRange');
  const edges = linksForNode(topology, route.id).filter(edge => edge.from === route.id && edge.evidence.startsWith('nextHop'));
  const localVpc = topology.layout.placements.get(route.id)?.network.node.id;
  const nextHops = edges.map(edge => {
    const target = topology.layout.nodes.get(edge.to);
    if (edge.evidence === 'nextHopGateway' && target?.kind === 'internet') return 'Internet gateway';
    if (edge.evidence === 'nextHopNetwork' && edge.to === localVpc) return 'This VPC';
    return `${nextHopTypes[edge.evidence] ?? edge.label} · ${target?.name ?? edge.to}`;
  });
  const nextHopIp = detailString(route, 'nextHopIp');
  if (nextHopIp) nextHops.push(nextHopIp);
  const hop = edges[0];
  const purpose = edges.length !== 1 || nextHopIp ? 'Other routes'
    : nextHops[0] === 'Internet gateway' ? 'Internet gateway'
    : nextHops[0] === 'This VPC' ? 'Within this VPC'
    : ['nextHopVpnTunnel', 'nextHopPeering'].includes(hop.evidence) ? 'VPN and peering' : 'Other routes';
  return { node: route, destination, isDefault: destination === '0.0.0.0/0' || destination === '::/0',
    nextHops: [...new Set(nextHops)], purpose };
}

function subnetRanges(node: ArchitectureNode) {
  const secondary = node.details?.secondaryRanges;
  return [...new Set([detailString(node, 'ipCidrRange'), detailString(node, 'ipv6CidrRange'),
    ...(Array.isArray(secondary) ? secondary : [])].filter((range): range is string => Boolean(range)))];
}

export function groupRoutes(members: ArchitectureNode[], networkId: string, topology: VisualTopology) {
  const byRange = new Map<string, ArchitectureNode | null>();
  const network = topology.layout.networks.find(candidate => candidate.node.id === networkId);
  for (const { node } of network?.regions.flatMap(region => region.subnets) ?? []) {
    if (node.stale) continue;
    for (const range of subnetRanges(node)) byRange.set(range, byRange.has(range) ? null : node);
  }
  const routes = members.map(route => describeRoute(route, topology))
    .map(route => ({ ...route, subnet: route.purpose === 'Within this VPC' && route.destination ? byRange.get(route.destination) : undefined }))
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault)
      || (a.destination ?? '').localeCompare(b.destination ?? '', 'en', { numeric: true })
      || a.node.name.localeCompare(b.node.name, 'en'));
  return routePurposes.map(purpose => ({ title: purpose, routes: routes.filter(route => route.purpose === purpose) }))
    .filter(group => group.routes.length > 0);
}

export function groupSubnets(members: ArchitectureNode[], topology: VisualTopology) {
  const regions = new Map<string, { node: ArchitectureNode; ranges: string[]; workloads: number }[]>();
  for (const node of members) {
    const workloads = new Set(linksForNode(topology, node.id).flatMap(edge => {
      if (edge.to !== node.id || !['Network interface subnet', 'VPC egress subnet'].includes(edge.label)) return [];
      const workload = topology.layout.nodes.get(edge.from);
      return workload && workloadKinds.has(workload.kind) && !workload.stale ? [workload.id] : [];
    }));
    const region = node.region ?? '';
    const subnets = regions.get(region) ?? [];
    subnets.push({ node, ranges: subnetRanges(node), workloads: workloads.size });
    regions.set(region, subnets);
  }
  return [...regions].sort(([a], [b]) => Number(!a) - Number(!b) || a.localeCompare(b, 'en'));
}

export function linkEvidenceKey(path: ArchitectureEdge[]) {
  return path.map(edgeKey).join(' / ');
}

