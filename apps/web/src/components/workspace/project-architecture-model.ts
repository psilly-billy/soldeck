import type { ProjectArchitecture } from '@soldeck/core';

export type ArchitectureNode = ProjectArchitecture['nodes'][number];
export type ArchitectureEdge = ProjectArchitecture['edges'][number];

const frontEnds = new Set(['forwarding-rule', 'load-balancer-proxy', 'url-map', 'backend-service',
  'backend-bucket', 'target-pool', 'target-instance', 'network-endpoint-group', 'instance-group']);
const managedServices = new Set(['cloud-run', 'cloud-run-job', 'cloud-sql', 'bucket', 'secret', 'pubsub-topic', 'artifact-registry']);
const workloadKinds = new Set(['vm', 'gke-cluster']);
const frontEndOrder = [...frontEnds];

export function edgeKey(edge: ArchitectureEdge) {
  return JSON.stringify([edge.from, edge.to, edge.label, edge.evidence]);
}

function compare(a: ArchitectureNode, b: ArchitectureNode) {
  return a.name.localeCompare(b.name, 'en') || a.id.localeCompare(b.id, 'en');
}

interface RegionLayout {
  name: string;
  subnets: { node: ArchitectureNode; resources: ArchitectureNode[] }[];
  resources: ArchitectureNode[];
}

export interface NetworkLayout {
  node: ArchitectureNode;
  regions: RegionLayout[];
}

export function buildArchitectureLayout(architecture: ProjectArchitecture) {
  const nodes = new Map(architecture.nodes.map(node => [node.id, node]));
  const edges = architecture.edges.filter(edge => edge.from !== edge.to && nodes.has(edge.from) && nodes.has(edge.to))
    .sort((a, b) => edgeKey(a).localeCompare(edgeKey(b), 'en'));
  const connections = new Map<string, ArchitectureEdge[]>();
  for (const edge of edges) {
    for (const id of [edge.from, edge.to]) {
      const group = connections.get(id) ?? [];
      group.push(edge);
      connections.set(id, group);
    }
  }

  const outside: ArchitectureNode[] = [];
  const front: ArchitectureNode[] = [];
  const dns: ArchitectureNode[] = [];
  const managed: ArchitectureNode[] = [];
  const other: ArchitectureNode[] = [];
  const unresolved: ArchitectureNode[] = [];
  const networks = new Map<string, NetworkLayout>();
  const regionByNetwork = new Map<NetworkLayout, Map<string, RegionLayout>>();
  const subnetGroups = new Map<string, RegionLayout['subnets'][number]>();
  const scopeByNode = new Map<string, string>();
  const placements = new Map<string, { network: NetworkLayout; region?: RegionLayout }>();

  const sorted = [...nodes.values()].sort(compare);
  for (const node of sorted.filter(item => item.kind === 'network')) {
    const network = { node, regions: [] };
    networks.set(node.id, network);
    regionByNetwork.set(network, new Map());
    placements.set(node.id, { network });
    scopeByNode.set(node.id, 'Global VPC network');
  }

  function regionFor(network: NetworkLayout, name: string) {
    const regions = regionByNetwork.get(network)!;
    const entry = regions.get(name) ?? { name, subnets: [], resources: [] };
    regions.set(name, entry);
    return entry;
  }

  for (const node of sorted.filter(item => item.kind === 'subnet')) {
    const network = networks.get(node.networkId ?? node.parentId ?? '');
    if (!network) {
      other.push(node);
      scopeByNode.set(node.id, 'VPC placement unresolved');
      continue;
    }
    const region = regionFor(network, node.region ?? '');
    const group = { node, resources: [] };
    region.subnets.push(group);
    subnetGroups.set(node.id, group);
    placements.set(node.id, { network, region });
    scopeByNode.set(node.id, [network.node.name, region.name].filter(Boolean).join(' / '));
  }

  for (const node of sorted) {
    if (node.kind === 'network' || node.kind === 'subnet') continue;
    const referenceProject = node.kind === 'external-reference' ? /(?:^|\/)projects\/([^/]+)/.exec(node.id)?.[1] : undefined;
    const knownRemote = Boolean(referenceProject && referenceProject !== '_' && referenceProject !== architecture.projectId)
      && !/^\d+$/.test(referenceProject!);
    const vpnPeerIp = node.kind === 'external-reference' && node.details?.resourceType === 'VPN peer IP';
    if (node.kind === 'internet' || vpnPeerIp || knownRemote) {
      outside.push(node);
      scopeByNode.set(node.id, node.kind === 'internet' ? 'Public Internet' : 'Referenced endpoint · placement unverified');
      continue;
    }
    if (node.kind === 'external-reference') {
      unresolved.push(node);
      scopeByNode.set(node.id, 'Reference · placement unverified');
      continue;
    }
    if (managedServices.has(node.kind)) {
      managed.push(node);
      scopeByNode.set(node.id, 'Google-managed service');
      continue;
    }
    if (node.kind === 'dns-zone' || node.kind === 'dns-record') {
      dns.push(node);
      scopeByNode.set(node.id, 'Cloud DNS');
      continue;
    }
    const subnet = subnetGroups.get(node.subnetId ?? '');
    const subnetPlacement = subnet && placements.get(subnet.node.id);
    const networkAttachments = new Set((connections.get(node.id) ?? []).filter(edge =>
      edge.from === node.id && edge.evidence === 'networkInterfaces[].network').map(edge => edge.to));
    const network = networkAttachments.size > 1 ? undefined
      : node.networkId ? networks.get(node.networkId) : subnetPlacement?.network;
    if (frontEnds.has(node.kind) && !network) {
      front.push(node);
      scopeByNode.set(node.id, 'Load balancing');
      continue;
    }
    if (!network) {
      other.push(node);
      scopeByNode.set(node.id, 'VPC placement unresolved');
      continue;
    }
    const inSubnet = subnet && subnetPlacement?.network === network && (!node.region || subnetPlacement.region?.name === node.region);
    const region = inSubnet && subnetPlacement.region ? subnetPlacement.region : regionFor(network, node.region ?? '');
    if (inSubnet && workloadKinds.has(node.kind)) subnet.resources.push(node);
    else region.resources.push(node);
    placements.set(node.id, { network, region });
    scopeByNode.set(node.id, [network.node.name, region.name, inSubnet && workloadKinds.has(node.kind) ? subnet.node.name : ''].filter(Boolean).join(' / '));
  }
  for (const [network, regions] of regionByNetwork) {
    network.regions = [...regions.values()].sort((a, b) => Number(!a.name) - Number(!b.name) || a.name.localeCompare(b.name, 'en'));
  }
  outside.sort((a, b) => Number(b.kind === 'internet') - Number(a.kind === 'internet') || compare(a, b));
  front.sort((a, b) => frontEndOrder.indexOf(a.kind) - frontEndOrder.indexOf(b.kind) || compare(a, b));

  return { nodes, edges, connections, outside, front, dns, networks: [...networks.values()], managed, other, unresolved, scopeByNode, placements };
}

export type ArchitectureLayout = ReturnType<typeof buildArchitectureLayout>;

export interface ConfiguredPath {
  id: string;
  kind: 'ingress' | 'egress' | 'private' | 'service' | 'attachment';
  title: string;
  edges: ArchitectureEdge[];
}

const ingressLinks: Record<string, string[]> = {
  'forwarding-rule': ['load-balancer-proxy', 'backend-service', 'vpn-gateway', 'target-pool', 'target-instance'],
  'load-balancer-proxy': ['url-map', 'backend-service'],
  'url-map': ['backend-service', 'backend-bucket'],
  'backend-service': ['network-endpoint-group', 'instance-group'],
  'backend-bucket': ['bucket'],
  'network-endpoint-group': ['cloud-run', 'vm'],
  'instance-group': ['vm'],
  'target-pool': ['vm'],
  'target-instance': ['vm'],
};

export function buildConfiguredPaths(layout: ArchitectureLayout): ConfiguredPath[] {
  const { nodes, edges, connections } = layout;
  const kind = (id: string) => nodes.get(id)?.kind ?? '';
  const paths: ConfiguredPath[] = [];
  for (const edge of edges) {
    if (kind(edge.from) === 'internet' && ['forwarding-rule', 'vm', 'cloud-run'].includes(kind(edge.to))) {
      // Route choices remain distinct and only explicit frontend/backend references become hops.
      const chains: ArchitectureEdge[][] = [];
      const pending = [[edge]];
      while (pending.length && chains.length < 24) {
        const chain = pending.pop()!;
        const node = chain.at(-1)!.to;
        const seen = new Set([edge.from, ...chain.map(link => link.to)]);
        const choices = new Map((connections.get(node) ?? []).filter(link => link.from === node && !seen.has(link.to)
          && ingressLinks[kind(node)]?.includes(kind(link.to))).map(link => [link.to, link]));
        if (!choices.size || chain.length >= 8) chains.push(chain);
        else pending.push(...[...choices.values()].reverse().map(link => [...chain, link]));
      }
      for (const chain of chains) {
        const terminal = nodes.get(chain.at(-1)!.to)!;
        const entry = nodes.get(edge.to)!;
        paths.push({ id: JSON.stringify(chain.map(edgeKey)), kind: 'ingress',
          title: chains.length > 1 ? `${entry.name} → ${terminal.name}` : entry.name, edges: chain });
      }
    } else if (kind(edge.to) === 'internet' && ['nat', 'route', 'vm'].includes(kind(edge.from))) {
      paths.push({ id: edgeKey(edge), kind: 'egress', title: nodes.get(edge.from)!.name, edges: [edge] });
    } else if ((kind(edge.from) === 'vpn-tunnel' && /peer/i.test(edge.label)) || (kind(edge.from) === 'peering' && /peer (network|vpc)/i.test(edge.label))) {
      paths.push({ id: edgeKey(edge), kind: 'private', title: nodes.get(edge.from)!.name, edges: [edge] });
    } else if (['cloud-run', 'cloud-run-job'].includes(kind(edge.from))
      && (['cloud-sql', 'bucket', 'secret'].includes(kind(edge.to)) || /Cloud SQL|Secret reference/.test(edge.label))) {
      paths.push({ id: edgeKey(edge), kind: 'service', title: `${nodes.get(edge.from)!.name} → ${nodes.get(edge.to)!.name}`, edges: [edge] });
    } else if (['VPC egress network', 'VPC egress subnet', 'VPC access connector', 'Private network configuration',
      'Private Service Connect attachment'].includes(edge.label)) {
      paths.push({ id: edgeKey(edge), kind: 'attachment', title: `${nodes.get(edge.from)!.name} → ${nodes.get(edge.to)!.name}`, edges: [edge] });
    }
  }
  const order = { ingress: 0, egress: 1, private: 2, service: 3, attachment: 4 };
  const nat = (path: ConfiguredPath) => Number(path.kind === 'egress' && kind(path.edges[0].from) === 'nat');
  return paths.sort((a, b) => order[a.kind] - order[b.kind] || nat(b) - nat(a)
    || a.title.localeCompare(b.title, 'en') || a.id.localeCompare(b.id, 'en'));
}
