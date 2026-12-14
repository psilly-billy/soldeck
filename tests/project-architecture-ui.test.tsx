// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, test, vi } from 'vitest';
import type { ProjectArchitecture } from '../packages/core/src/project-architecture';
import { ProjectArchitectureMap } from '../apps/web/src/components/workspace/project-architecture-map';
import { useArchitectureDrift } from '../apps/web/src/components/workspace/use-architecture-drift';
import { buildVisualTopology, groupRoutes, groupSubnets } from '../apps/web/src/components/workspace/project-architecture-visual-model';
import { positionTopology, routeTopology } from '../apps/web/src/components/workspace/project-architecture-drawing';
import { buildArchitectureLayout, buildConfiguredPaths } from '../apps/web/src/components/workspace/project-architecture-model';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const localReference = '//compute.googleapis.com/projects/orders-prod/global/networks/unlisted';
const remoteReference = '//compute.googleapis.com/projects/shared-network/global/networks/hub';
const project: ProjectArchitecture = {
  projectId: 'orders-prod',
  discoveredAt: '2026-11-30T10:00:00Z',
  coverage: [{ source: 'compute.vpnTunnels', status: 'denied', count: 1, remedy: 'Grant compute.vpnTunnels.list.' }],
  nodes: [
    { id: 'vpc', name: 'production', kind: 'network' },
    { id: 'subnet', name: 'apps', kind: 'subnet', region: 'europe-west1', networkId: 'vpc', details: { ipCidrRange: '10.0.1.0/24' } },
    { id: 'vm', name: 'worker', kind: 'vm', region: 'europe-west1', networkId: 'vpc', subnetId: 'subnet' },
    { id: 'conflicting', name: 'unplaced', kind: 'vm', region: 'europe-west1', networkId: remoteReference, subnetId: 'subnet' },
    { id: 'multi-nic', name: 'multi-nic', kind: 'vm', region: 'europe-west1', subnetId: 'subnet' },
    { id: 'run', name: 'orders-api', kind: 'cloud-run', networkId: 'vpc', subnetId: 'subnet' },
    { id: 'sql', name: 'transactions', kind: 'cloud-sql', networkId: 'vpc' },
    { id: 'internet', name: 'Internet', kind: 'internet' },
    { id: 'public', name: 'orders-https', kind: 'forwarding-rule' },
    { id: 'backend', name: 'backend', kind: 'backend-service' },
    { id: 'neg', name: 'serverless-neg', kind: 'network-endpoint-group' },
    { id: 'nat', name: 'public-nat', kind: 'nat', networkId: 'vpc', region: 'europe-west1' },
    { id: 'tunnel', name: 'peer-tunnel', kind: 'vpn-tunnel', region: 'europe-west1', networkId: 'vpc', stale: true },
    { id: localReference, name: 'unlisted', kind: 'external-reference' },
    { id: remoteReference, name: 'hub', kind: 'external-reference' },
  ],
  edges: [
    { from: 'internet', to: 'public', label: 'External frontend', evidence: 'loadBalancingScheme' },
    { from: 'public', to: 'backend', label: 'Backend service', evidence: 'forwardingRule.backendService' },
    { from: 'backend', to: 'neg', label: 'Configured backend group', evidence: 'backendService.backends[].group' },
    { from: 'neg', to: 'run', label: 'Cloud Run backend', evidence: 'networkEndpointGroup.cloudRun.service' },
    { from: 'run', to: 'sql', label: 'Cloud SQL volume', evidence: 'volumes[].cloudSqlInstance.instances' },
    { from: 'run', to: 'subnet', label: 'VPC egress subnet', evidence: 'vpcAccess.networkInterfaces[].subnetwork' },
    { from: 'nat', to: 'subnet', label: 'Configured subnet', evidence: 'nat.subnetworks[].name' },
    { from: 'nat', to: 'internet', label: 'Public NAT configuration', evidence: 'nat.type' },
    { from: 'tunnel', to: remoteReference, label: 'VPN peer', evidence: 'peerGcpGateway' },
    { from: 'multi-nic', to: 'vpc', label: 'Network attachment', evidence: 'networkInterfaces[].network' },
    { from: 'multi-nic', to: remoteReference, label: 'Network attachment', evidence: 'networkInterfaces[].network' },
  ],
};

test('places confirmed VPC members while retaining managed and unresolved resources separately', () => {
  const layout = buildArchitectureLayout(project);
  expect(layout.networks[0].regions[0].subnets[0].resources.map(node => node.id)).toEqual(['vm']);
  expect(layout.managed.map(node => node.id)).toEqual(['run', 'sql']);
  expect(layout.other.map(node => node.id)).toEqual(['multi-nic', 'conflicting']);
  expect(layout.unresolved.map(node => node.id)).toEqual([localReference]);
  expect(layout.outside.map(node => node.id)).toEqual(['internet', remoteReference]);
});

test('traces configured load-balancer chains without extending them into unrelated attachments or dependencies', () => {
  const paths = buildConfiguredPaths(buildArchitectureLayout(project));
  expect(paths.find(path => path.kind === 'ingress')?.edges.map(edge => edge.to)).toEqual(['public', 'backend', 'neg', 'run']);
  expect(paths.find(path => path.kind === 'egress')?.edges.map(edge => edge.to)).toEqual(['internet']);
  expect(paths.find(path => path.kind === 'attachment')?.edges.map(edge => edge.to)).toEqual(['subnet']);
  expect(paths.find(path => path.kind === 'service')?.edges.map(edge => edge.to)).toEqual(['sql']);
});

test('projects every configured relationship and keeps collapsed paths backed by ordered evidence', () => {
  const graph = buildVisualTopology(project);
  const byPair = (from: string, to: string) => graph.links.find(link => link.from === from && link.to === to);
  expect(byPair('public', 'run')?.paths[0].map(edge => edge.evidence)).toEqual([
    'forwardingRule.backendService', 'backendService.backends[].group', 'networkEndpointGroup.cloudRun.service',
  ]);
  expect(byPair('public', 'sql')).toBeUndefined();
  expect(byPair('internet', 'public')).toBeTruthy();
  expect(byPair('nat', 'internet')).toBeTruthy();
  expect(byPair('run', 'sql')).toBeTruthy();
  expect(byPair('run', 'subnet')).toBeTruthy();
  expect(byPair('multi-nic', 'vpc')).toBeTruthy();
  expect(byPair('multi-nic', remoteReference)).toBeTruthy();
  expect(graph.items.find(item => item.id === 'run')?.networkId).toBeUndefined();
  expect(graph.items.find(item => item.id === localReference)?.zone).toBe('other');

  const expanded = buildVisualTopology(project, new Set(['public']));
  expect(expanded.items.some(item => item.id === 'neg')).toBe(true);
  expect(expanded.links.find(link => link.from === 'public' && link.to === 'run')).toBeUndefined();
  expect(expanded.links.find(link => link.from === 'neg' && link.to === 'run')?.paths[0]).toHaveLength(1);

  const shared = buildVisualTopology({ ...project,
    nodes: [...project.nodes, { id: 'public-2', kind: 'forwarding-rule', name: 'other-https' }],
    edges: [...project.edges, { from: 'public-2', to: 'backend', label: 'Backend service', evidence: 'forwardingRule.backendService' }],
  });
  expect(shared.items.some(item => item.id === 'backend')).toBe(true);
  expect(shared.links.some(link => link.from === 'public' && link.to === 'run')).toBe(false);
});

function denseSnapshot(): ProjectArchitecture {
  const snapshot: ProjectArchitecture = {
    projectId: 'cooking-preset',
    discoveredAt: project.discoveredAt,
    coverage: [],
    nodes: [
      { id: 'internet', kind: 'internet', name: 'Internet' },
      { id: 'app', kind: 'cloud-run', name: 'recipe-scraper', region: 'europe-west1' },
      { id: 'bearer', kind: 'secret', name: 'recipe-scraper-bearer' },
      { id: 'files', kind: 'bucket', name: 'shop-app_cloudbuild' },
      { id: 'network', kind: 'network', name: 'default' },
    ],
    edges: [
      { from: 'internet', to: 'app', label: 'Configured Cloud Run endpoint', evidence: 'cloudRun.ingress + uri' },
      { from: 'app', to: 'bearer', label: 'Secret reference', evidence: 'containers[].env[].valueSource.secretKeyRef' },
      { from: 'route-0', to: 'internet', label: 'Internet gateway', evidence: 'nextHopGateway' },
    ],
  };
  for (const [kind, count] of [['subnet', 42], ['route', 43], ['firewall', 4]] as const) {
    for (let i = 0; i < count; i++) {
      const id = kind + '-' + i;
      const range = `10.${i}.0.0/20`;
      snapshot.nodes.push({ id, name: id, kind, networkId: 'network',
        region: kind === 'subnet' ? (i < 21 ? 'europe-west1' : 'us-central1') : undefined,
        details: kind === 'subnet' ? { ipCidrRange: range } : kind === 'route' ? { destRange: i === 0 ? '0.0.0.0/0' : range } : undefined,
        stale: kind === 'route' && i === 2 });
      snapshot.edges.push({ from: id, to: 'network', label: 'Network attachment', evidence: 'network' });
      if (kind === 'route' && i > 0) snapshot.edges.push({ from: id, to: 'network', label: 'Next hop network', evidence: 'nextHopNetwork' });
    }
  }
  return snapshot;
}

test('keeps a 94-item discovery readable on narrow screens and expands settings on the drawing', () => {
  const snapshot = denseSnapshot();
  const graph = buildVisualTopology(snapshot);
  expect(snapshot.nodes).toHaveLength(94);
  expect(graph.items).toHaveLength(8);
  const drawing = positionTopology(graph, 348);
  const drawn = routeTopology(drawing, graph.links);
  expect(drawing.compact).toBe(true);
  expect(drawing.positions.get('internet')!.y).toBeLessThan(drawing.positions.get('app')!.y);
  expect(drawing.positions.get('app')!.y).toBeLessThan(drawing.positions.get('bearer')!.y);
  expect(drawn.find(link => link.label === 'Uses secret')?.labelPoint).toBeTruthy();
  expect(drawn.find(link => link.label === 'Public endpoint')?.labelPoint).toBeTruthy();
  expect(graph.links.some(link => link.from === 'files' || link.to === 'files' || link.from === 'app' && link.to === 'network')).toBe(false);
  expect(graph.links.find(link => link.label === 'Internet gateways')?.paths[0][0].from).toBe('route-0');
  const { container } = render(<ProjectArchitectureMap architecture={snapshot}
    projectId={snapshot.projectId} ready syncing={false} />);
  const routes = screen.getByRole('button', { name: 'Routes, 43 resources' });
  expect(routes.getAttribute('data-stale')).toBe('true');
  expect(screen.getByText('94 items found in GCP · 89 shown inside groups')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'recipe-scraper, Cloud Run service' })).toBeTruthy();
  expect(container.querySelectorAll('.architecture-line')).toHaveLength(4);
  expect(container.querySelector('.architecture-trace')).toBeNull();
  fireEvent.click(routes);
  const vpc = screen.getByRole('region', { name: 'VPC default' });
  const routePanel = within(vpc).getByRole('region', { name: 'Routes · 43' });
  const defaultRoute = within(routePanel).getByRole('button', { name: 'route-0, Route' });
  expect(document.activeElement).toBe(within(routePanel).getByRole('heading', { name: 'Routes · 43' }));
  expect(within(defaultRoute).getByText('0.0.0.0/0')).toBeTruthy();
  expect(within(defaultRoute).getByText('Internet gateway')).toBeTruthy();
  expect(within(routePanel).getByText('Matching subnet subnet-1 · europe-west1')).toBeTruthy();
  expect(within(routePanel).getAllByRole('button', { pressed: false })).toHaveLength(43);
  expect(container.querySelectorAll('.architecture-line')).toHaveLength(4);
  expect(screen.getByText('94 items found in GCP · 46 shown inside groups')).toBeTruthy();
  fireEvent.click(defaultRoute);
  expect(within(screen.getByRole('complementary', { name: 'Architecture details' })).getByRole('heading', { name: 'route-0' })).toBeTruthy();
  fireEvent.keyDown(defaultRoute, { key: 'Escape' });
  fireEvent.keyDown(defaultRoute, { key: 'Escape' });
  expect(screen.queryByRole('region', { name: 'Routes · 43' })).toBeNull();
  expect(document.activeElement).toBe(routes);

  const search = screen.getByRole('searchbox', { name: 'Search project resources' });
  fireEvent.change(search, { target: { value: 'subnet-27' } });
  fireEvent.keyDown(search, { key: 'Enter' });
  const region = within(vpc).getByRole('group', { name: /^us-central1/ });
  const subnet = within(region).getByRole('button', { name: 'subnet-27, Subnet' });
  expect(document.activeElement).toBe(subnet);
  expect(within(subnet).getByText('10.27.0.0/20')).toBeTruthy();
  expect(screen.queryByText(/0 discovered workloads/)).toBeNull();
  expect(within(vpc).getByRole('button', { name: 'Subnets, 42 resources', expanded: true })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Collapse groups' }));
  expect(screen.queryByRole('button', { name: 'subnet-27, Subnet' })).toBeNull();

  const collapsed = positionTopology(graph, 348);
  const inventory = positionTopology(graph, 348, JSON.stringify(['cluster', 'network', 'routing']));
  expect(inventory.networks[0].inventory?.w).toBeLessThan(348);
  expect(inventory.height - collapsed.height).toBeLessThan(400);
  expect(inventory.positions.size).toBe(collapsed.positions.size);
});

test('describes next hops from configuration and counts only directly linked discovered workloads', () => {
  const snapshot: ProjectArchitecture = {
    ...project,
    nodes: [...project.nodes,
      { id: 'network', name: 'additional VPC', kind: 'network' },
      { id: 'r1', name: 'vpn', kind: 'route', networkId: 'vpc', details: { destRange: '::/0' } },
      { id: 'r2', name: 'not-internet', kind: 'route', networkId: 'vpc', details: { destRange: '0.0.0.0/0', nextHopIp: '10.0.4.6' } },
      { id: 'r3', name: 'another-network', kind: 'route', networkId: 'vpc' },
      { id: 'r4', name: 'unknown', kind: 'route', networkId: 'vpc' },
      { id: 's2', name: 'subnet without region', kind: 'subnet', networkId: 'vpc' },
    ],
    edges: [...project.edges,
      { from: 'r1', to: 'tunnel', label: 'Next hop VPN tunnel', evidence: 'nextHopVpnTunnel' },
      { from: 'r3', to: 'network', label: 'Next hop network', evidence: 'nextHopNetwork' },
      { from: 'r4', to: 'vpc', label: 'Network attachment', evidence: 'network' },
      { from: 'vm', to: 'subnet', label: 'Network interface subnet', evidence: 'networkInterfaces[].subnetwork' },
    ],
  };
  const topology = buildVisualTopology(snapshot);
  const groups = groupRoutes(snapshot.nodes.filter(node => node.kind === 'route'), 'vpc', topology);
  expect(groups.map(group => group.title)).toEqual(['VPN and peering', 'Other routes']);
  expect(groups[0].routes[0]).toMatchObject({ isDefault: true, nextHops: ['VPN tunnel · peer-tunnel'] });
  expect(groups[1].routes.map(route => route.nextHops)).toEqual([['10.0.4.6'], ['VPC · additional VPC'], []]);
  const subnets = groupSubnets(snapshot.nodes.filter(node => node.kind === 'subnet'), topology);
  expect(subnets.map(([region]) => region)).toEqual(['europe-west1', '']);
  expect(subnets[0][1][0]).toMatchObject({ ranges: ['10.0.1.0/24'], workloads: 2 });
  expect(subnets[1][1][0]).toMatchObject({ ranges: [], workloads: 0 });
});

test('explains regional denials and summarizes disabled APIs once', () => {
  const snapshot: ProjectArchitecture = { ...project, coverage: [
    { source: 'run.services', status: 'partial', count: 3, issues: [
      { scope: 'me-central2', status: 'denied', reason: 'access_denied', remedy: 'Check regional eligibility.' },
    ] },
    { source: 'vpcaccess.connectors', status: 'unavailable', count: 0, reason: 'api_disabled', message: 'Disabled API message',
      issues: [
        { scope: 'region-a', status: 'unavailable', reason: 'api_disabled', message: 'Disabled API message' },
        { scope: 'region-b', status: 'unavailable', reason: 'api_disabled', message: 'Disabled API message' },
        { scope: 'region-c', status: 'denied', reason: 'access_denied', remedy: 'Check access to region-c.' },
      ] },
    { source: 'compute.instances', status: 'complete', count: 0 },
  ] };
  render(<ProjectArchitectureMap architecture={snapshot} projectId={snapshot.projectId} ready syncing={false} />);
  fireEvent.click(screen.getByText('Not fully read · 2 sources'));
  expect(screen.getByText('Cloud Run services')).toBeTruthy();
  expect(screen.getByText('Partly read · 3 found')).toBeTruthy();
  expect(screen.getByText('me-central2 · Access denied')).toBeTruthy();
  expect(screen.getByText('Check regional eligibility.')).toBeTruthy();
  expect(screen.getByText('API disabled')).toBeTruthy();
  expect(screen.getAllByText('Disabled API message')).toHaveLength(1);
  expect(screen.getByText('region-c · Access denied')).toBeTruthy();
  expect(screen.getByText('1 source read successfully')).toBeTruthy();
});

test('a region Google has not opened is not called an organisation policy; one a location policy closes is a gap', () => {
  const snapshot: ProjectArchitecture = {
    ...project,
    coverage: [
      {
        source: 'run.services', status: 'complete', count: 1,
        issues: [{ scope: 'me-central2', status: 'policy_restricted', reason: 'region_not_opened', message: 'Google has not opened this region to this project.' }],
      },
      {
        source: 'run.jobs', status: 'partial', count: 0,
        message: 'Some discovery requests failed. Successful results are shown; the unread scopes are listed below.',
        issues: [{ scope: 'us-east7', status: 'denied', reason: 'location_policy_restricted', message: 'Not read: closed to this project by a location policy.' }],
      },
    ],
  };
  render(<ProjectArchitectureMap architecture={snapshot} projectId={snapshot.projectId} ready syncing={false} />);
  expect(screen.queryByText(/organisation policy/)).toBeNull();
  fireEvent.click(screen.getByText('Not fully read · 1 source'));
  expect(screen.getByText('us-east7 · Closed by a location policy')).toBeTruthy();
  expect(screen.getByText('Not read: closed to this project by a location policy.')).toBeTruthy();
  fireEvent.click(screen.getByText('1 source read successfully'));
  expect(screen.getByText('me-central2 · Not opened to this project by Google')).toBeTruthy();
  expect(screen.queryByText(/organisation policy/)).toBeNull();
});

test('shows policy-closed regions under What Soldeck checked instead of Not fully read', () => {
  const snapshot: ProjectArchitecture = {
    ...project,
    coverage: [
      {
        source: 'run.services',
        status: 'complete',
        count: 1,
        issues: [{ scope: 'me-central2', status: 'policy_restricted', reason: 'location_policy_restricted', message: 'Not available under organisation policy.' }],
      },
      {
        source: 'vpcaccess.connectors',
        status: 'policy_restricted',
        reason: 'location_policy_restricted',
        count: 0,
        message: 'Not available under organisation policy.',
        issues: [{ scope: 'me-central2', status: 'policy_restricted', reason: 'location_policy_restricted', message: 'Not available under organisation policy.' }],
      },
    ],
  };
  render(<ProjectArchitectureMap architecture={snapshot} projectId={snapshot.projectId} ready syncing={false} />);
  expect(screen.queryByText(/Not fully read/)).toBeNull();
  expect(screen.queryByText(/not fully read/i)).toBeNull();
  fireEvent.click(screen.getByText('What Soldeck checked'));
  expect(screen.getByText('Read · 1 found')).toBeTruthy();
  expect(screen.getAllByText('me-central2 · Not available under organisation policy')).toHaveLength(2);
  expect(screen.getByText('Not available under organisation policy')).toBeTruthy();
});

test('shows boundaries and supports selection, evidence, keyboard traversal and fit', () => {
  const { container } = render(<ProjectArchitectureMap architecture={project} projectId={project.projectId} ready syncing={false} />);
  const boundary = screen.getByRole('region', { name: 'VPC production' });
  expect(within(boundary).getByRole('region', { name: 'Subnet apps europe-west1' })).toBeTruthy();
  expect(boundary.contains(screen.getByRole('button', { name: 'orders-api, Cloud Run service' }))).toBe(false);
  expect(screen.queryByRole('complementary', { name: 'Architecture details' })).toBeNull();
  const diagram = screen.getByRole('region', { name: 'Project diagram' });
  fireEvent.keyDown(diagram, { key: '+' });
  expect(diagram.getAttribute('data-zoom')).toBe('120');
  fireEvent.click(screen.getByRole('button', { name: 'Fit diagram' }));
  expect(diagram.getAttribute('data-zoom')).toBe('100');

  const search = screen.getByRole('searchbox', { name: 'Search project resources' });
  fireEvent.change(search, { target: { value: 'peer-tunnel' } });
  fireEvent.keyDown(search, { key: 'Enter' });
  const tunnel = screen.getByRole('button', { name: 'peer-tunnel, VPN tunnel' });
  expect(document.activeElement).toBe(tunnel);
  expect(tunnel.getAttribute('data-stale')).toBe('true');
  const details = screen.getByRole('complementary', { name: 'Architecture details' });
  expect(within(details).getByText(/last known configuration/i)).toBeTruthy();
  expect(within(details).getByText(/Outgoing dependencies/)).toBeTruthy();
  expect(screen.getByRole('complementary', { name: 'Architecture details' })).toBe(details);
  fireEvent.click(within(details).getByRole('button', { name: 'Outgoing to hub, VPN peer' }));
  const hub = screen.getByRole('button', { name: 'hub, Referenced endpoint' });
  expect(document.activeElement).toBe(hub);
  expect(container.querySelector('.architecture-trace')).toBeTruthy();
  fireEvent.keyDown(hub, { key: 'Escape' });
  expect(screen.queryByRole('complementary', { name: 'Architecture details' })).toBeNull();

  fireEvent.click(screen.getByText(/^Not fully read ·/));
  expect(screen.getByText('Grant compute.vpnTunnels.list.')).toBeTruthy();
  fireEvent.change(search, { target: { value: 'serverless-neg' } });
  fireEvent.keyDown(search, { key: 'Enter' });
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'serverless-neg, Network endpoint group' }));

  // PR 7 lenses, summary chips, and Escape preserving active lens
  const publicLens = screen.getByRole('button', { name: 'Public Surface' });
  fireEvent.click(publicLens);
  expect(publicLens.getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByText(/Bucket access policies and custom-domain mappings are not fully assessed/i)).toBeTruthy();
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(publicLens.getAttribute('aria-pressed')).toBe('true');
});
test.each(['empty', 'storage', 'private', 'large', 'unknown'] as const)(
  'lays out an unrelated %s project without assuming an app or default network', scenario => {
    const snapshot: ProjectArchitecture = {
      projectId: 'independent-customer-9827', discoveredAt: project.discoveredAt, coverage: [], nodes: [], edges: [],
    };
    if (scenario === 'storage') snapshot.nodes = Array.from({ length: 7 }, (_, i) => ({
      id: `archive-${i}`, name: `archive-${i}`, kind: 'bucket', region: 'ASIA',
    }));
    if (scenario === 'private') snapshot.nodes = [
      { id: 'isolated', name: 'isolated', kind: 'network' },
      { id: 'segment', name: 'segment', kind: 'subnet', networkId: 'isolated', region: 'asia-south1' },
      { id: 'compute', name: 'compute', kind: 'vm', networkId: 'isolated', subnetId: 'segment', region: 'asia-south1' },
    ];
    if (scenario === 'unknown') snapshot.nodes = [{ id: 'future', name: 'future resource', kind: 'new-service-kind' }];
    if (scenario === 'large') {
      snapshot.nodes = [{ id: 'internet', name: 'Internet', kind: 'internet' },
        ...Array.from({ length: 180 }, (_, i) => ({ id: `svc-${i}`, name: `svc-${i}`, kind: 'cloud-run' }))];
      snapshot.edges = snapshot.nodes.slice(1).map(node => ({ from: 'internet', to: node.id,
        label: 'Configured Cloud Run endpoint', evidence: 'cloudRun.ingress + uri' }));
    }
    const topology = buildVisualTopology(snapshot);
    for (const width of [348, 1060]) {
      const drawing = positionTopology(topology, width);
      expect(Number.isFinite(drawing.height)).toBe(true);
      for (const node of snapshot.nodes) expect(drawing.positions.has(node.id)).toBe(true);
      expect(routeTopology(drawing, topology.links)).toHaveLength(topology.links.length);
      if (scenario !== 'private') expect(drawing.networks).toHaveLength(0);
    }
  },
);

test('offers sync for old snapshots and keeps stale topology visible when its refresh fails', () => {
  const sync = vi.fn();
  const retry = vi.fn();
  const { rerender } = render(<ProjectArchitectureMap architecture={null} projectId={project.projectId}
    ready syncing={false} onSync={sync} />);
  expect(screen.getByText('No architecture snapshot yet')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Sync' }));
  expect(sync).toHaveBeenCalledOnce();

  rerender(<ProjectArchitectureMap architecture={project} projectId={project.projectId}
    ready syncing={false} loadError="Connection timed out." onRetry={retry} />);
  expect(screen.getByRole('region', { name: 'VPC production' })).toBeTruthy();
  expect(screen.getByRole('status').textContent).toContain('Showing the last loaded snapshot');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(retry).toHaveBeenCalledOnce();
});

describe('useArchitectureDrift', () => {
  function DriftHarness({ targetId }: { targetId?: string }) {
    const drift = useArchitectureDrift(targetId);
    return (
      <div>
        <span data-testid="status">{drift.status}</span>
        <span data-testid="count">{drift.items.length}</span>
        <span data-testid="error">{drift.error ?? ''}</span>
      </div>
    );
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('follows pagination, deduplicates items, and reports partial when a later page fails', async () => {
    let call = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      call += 1;
      if (call === 1) {
        return Response.json({
          items: [{ id: 'd-1', nativeName: 'svc-a' }, { id: 'd-1', nativeName: 'svc-a' }],
          nextCursor: 'cursor-2',
          latestComparison: null,
        });
      }
      return Response.json({ error: 'Database timeout' }, { status: 503 });
    }));

    render(<DriftHarness targetId="target-1" />);
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('partial'));
    expect(screen.getByTestId('count').textContent).toBe('1');
    expect(screen.getByTestId('error').textContent).toContain('Database timeout');
  });

  it('aborts and ignores stale responses when targetId changes', async () => {
    let resolveFirst: ((value: Response) => void) | undefined;
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url.includes('target-1')) {
        return new Promise<Response>(resolve => { resolveFirst = resolve; });
      }
      return Promise.resolve(Response.json({
        items: [{ id: 'd-2', nativeName: 'svc-b' }],
        nextCursor: null,
        latestComparison: null,
      }));
    }));

    const { rerender } = render(<DriftHarness targetId="target-1" />);
    rerender(<DriftHarness targetId="target-2" />);
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('complete'));
    expect(screen.getByTestId('count').textContent).toBe('1');

    resolveFirst?.(Response.json({ items: [{ id: 'stale-1' }, { id: 'stale-2' }], nextCursor: null }));
    expect(screen.getByTestId('count').textContent).toBe('1');
  });
});

