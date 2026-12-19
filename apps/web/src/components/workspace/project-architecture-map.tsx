'use client';

import { createContext, useContext, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode, type RefObject } from 'react';
import Link from 'next/link';
import {
  ArrowRight, ArrowUpRight, Box, Cable, Cloud, CloudCog, Database, DoorOpen, FolderClosed, Globe2, KeyRound, Layers3,
  Maximize, Minus, Network, Plus, RadioTower, RefreshCw, Route, Search, Server, Shield, Waypoints, X, type LucideIcon,
} from 'lucide-react';
import { isApiNotEnabledCoverage, isArchitectureCoverageGap, isCompleteArchitectureCoverage, type OperationRecord, type ProjectArchitecture } from '@soldeck/core';
import { Sensitive, SensitiveProjectText, useSensitivePreferences } from '@/components/sensitive';
import { maskProjectText } from '@/lib/sensitive-preferences';
import { Button } from '@/components/ui/button';
import { projectHref } from '@/lib/workspace-urls';
import type { WorkspaceResource } from './model';
import { EmptyState, StatusBadge } from './primitives';
import { SystemBadge } from './system-resources';
import { architectureNodeHasStatus, resourceDisplayStatus, statusFromArchitectureNode } from './resource-status';
import type { LiveDatabaseState } from './workspace-context';
import { edgeKey, type ArchitectureNode } from './project-architecture-model';
import { positionTopology, routeTopology, type MapPlacement, type MapRect } from './project-architecture-drawing';
import { buildVisualTopology, groupRoutes, groupSubnets, isNetworkInventory, linkEvidenceKey,
  type MapItem, type VisualLink, type VisualTopology } from './project-architecture-visual-model';
import {
  buildArchitectureInsights, findMatchingWorkspaceResource, projectMatchesToVisualItems, resolveDetailRoute, traceDirectConnections,
  type ArchitectureLens, type NodeAttentionInfo, type SummaryChip,
} from './project-architecture-insights';
import type { ArchitectureDriftState } from './use-architecture-drift';
import { coverageSourceLabel, coverageSourceNames } from './coverage-labels';

const kinds: Record<string, [string, LucideIcon, string, string?]> = {
  internet: ['Internet', Globe2, 'public'],
  'external-reference': ['Referenced endpoint', RadioTower, 'reference', 'External endpoint'],
  network: ['VPC network', Network, 'network', 'Private network'],
  subnet: ['Subnet', Layers3, 'network'],
  peering: ['VPC peering', Cable, 'private', 'Network peering'],
  route: ['Route', Route, 'network'],
  firewall: ['Firewall rule', Shield, 'network'],
  router: ['Cloud Router', Waypoints, 'network', 'Network router'],
  nat: ['Cloud NAT', ArrowUpRight, 'private', 'Internet access'],
  'vpn-gateway': ['VPN gateway', Shield, 'private'],
  'vpn-tunnel': ['VPN tunnel', Cable, 'private', 'Private tunnel'],
  address: ['IP address', RadioTower, 'public'],
  'forwarding-rule': ['Forwarding rule', DoorOpen, 'public', 'Public entry point'],
  'load-balancer-proxy': ['Load balancer proxy', Waypoints, 'public'],
  'url-map': ['URL map', Route, 'public'],
  'backend-service': ['Backend service', Server, 'public'],
  'backend-bucket': ['Backend bucket', FolderClosed, 'public'],
  'instance-group': ['Instance group', Server, 'app'],
  'dns-zone': ['DNS zone', Globe2, 'public'],
  'network-endpoint-group': ['Network endpoint group', Waypoints, 'public', 'Backend endpoints'],
  vm: ['VM instance', Server, 'app', 'Virtual machine'],
  'gke-cluster': ['GKE cluster', Server, 'app', 'App cluster'],
  'cloud-run': ['Cloud Run service', CloudCog, 'app', 'Your app'],
  'cloud-run-job': ['Cloud Run job', CloudCog, 'app', 'Background job'],
  'cloud-sql': ['Cloud SQL', Database, 'data', 'Database'],
  bucket: ['Cloud Storage bucket', FolderClosed, 'data', 'Bucket'],
  secret: ['Secret Manager secret', KeyRound, 'data', 'Secret'],
  'pubsub-topic': ['Pub/Sub topic', RadioTower, 'data', 'Message topic'],
  'artifact-registry': ['Artifact Registry repository', Box, 'data', 'Image repository'],
  'vpc-connector': ['VPC connector', Waypoints, 'private', 'Network connector'],
  subnets: ['Subnets', Layers3, 'network'],
  routing: ['Routes', Route, 'network'],
  routers: ['Network routers', Waypoints, 'network'],
  firewalls: ['Firewall rules', Shield, 'network'],
  addresses: ['IP addresses', RadioTower, 'network'],
  'dns-records': ['DNS records', Globe2, 'public'],
};

function readable(value: string) {
  return value.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/[-_]+/g, ' ').replace(/^./, letter => letter.toUpperCase());
}

function describe(kind: string) {
  return kinds[kind] ?? [readable(kind), Box, 'network'] as const;
}

/** The project on the map: names on it (a bucket called `<project>-tfstate`) hide its ID under "Also hide project IDs". */
const MapProject = createContext('');

function NodeName({ name }: { name: string }) {
  return <SensitiveProjectText text={name} projectId={useContext(MapProject)} interactive={false} />;
}

/** The same for tooltips and spoken labels. */
function useMaskName(): (name: string) => string {
  const { hideProjectIds } = useSensitivePreferences();
  const projectId = useContext(MapProject);
  return name => (hideProjectIds ? maskProjectText(name, projectId) : name);
}

function plainLabel(item: MapItem) {
  if (item.kind === 'external-reference' && item.zone !== 'outside') return 'Unresolved reference';
  if (item.kind === 'forwarding-rule' && !String(item.node?.details?.loadBalancingScheme ?? '').startsWith('EXTERNAL')) {
    return item.zone === 'network' ? 'Network entry point' : 'Load balancing';
  }
  const [technical, , , label] = describe(item.kind);
  return label ?? technical;
}

function bounds(rect: MapRect, origin?: MapRect): CSSProperties {
  return { left: rect.x - (origin?.x ?? 0), top: rect.y - (origin?.y ?? 0), width: rect.w, height: rect.h };
}


type CoverageSource = ProjectArchitecture['coverage'][number];

function coverageStatus(source: Pick<CoverageSource, 'reason' | 'status'>) {
  if (source.reason === 'api_disabled') return 'API disabled';
  if (source.reason === 'region_not_opened') return 'Not opened to this project by Google';
  if (source.reason === 'location_policy_restricted' && source.status !== 'policy_restricted') return 'Closed by a location policy';
  // Snapshots from before the location policy was read: the label they had.
  return { complete: 'Read', partial: 'Partly read', denied: 'Access denied',
    unavailable: 'Unavailable', failed: 'Request failed', policy_restricted: 'Not available under organisation policy' }[source.status];
}

function CoverageSourceList({ sources, optional = false }: { sources: CoverageSource[]; optional?: boolean }) {
  return <ul className="architecture-coverage-sources">{sources.map(item => {
    const [api] = item.source.split('.');
    const name = coverageSourceLabel(item.source);
    const issues = (item.issues ?? []).filter(issue => item.reason !== 'api_disabled' || issue.reason !== item.reason
      || issue.message !== item.message || issue.remedy !== item.remedy);
    return <li key={item.source}>
      <div className="architecture-coverage-source-title">
        <strong title={item.source}>{api === 'compute' && !coverageSourceNames[item.source] ? `Compute Engine ${name.toLowerCase()}` : name}</strong>
        <span data-status={item.status}>{optional ? 'Not enabled in this project (optional)' : coverageStatus(item)}{(item.status === 'complete' || item.status === 'partial') && ` · ${item.count} found`}</span>
      </div>
      {(!issues.length || item.reason === 'api_disabled') && <>
        {item.message && item.status !== 'policy_restricted' && <p>{item.message}</p>}
        {item.remedy && <p>{item.remedy}</p>}
      </>}
      {issues.length > 0 && <ul className="architecture-coverage-issues">{issues.map((issue, index) => <li key={index}>
        <strong>{[issue.scope, coverageStatus(issue)].filter(Boolean).join(' · ')}</strong>
        {issue.message && issue.status !== 'policy_restricted' && <p>{issue.message}</p>}
        {issue.remedy && <p>{issue.remedy}</p>}
      </li>)}</ul>}
    </li>;
  })}</ul>;
}

function Coverage({ coverage, detailsRef, summaryRef }: {
  coverage: ProjectArchitecture['coverage'];
  detailsRef?: RefObject<HTMLDetailsElement | null>;
  summaryRef?: RefObject<HTMLElement | null>;
}) {
  if (!coverage.length) return null;
  const gaps = coverage.filter(isArchitectureCoverageGap);
  const notEnabled = coverage.filter(item => isApiNotEnabledCoverage(item));
  const read = coverage.filter(item => isCompleteArchitectureCoverage(item));
  return <details ref={detailsRef} className="architecture-coverage">
    <summary ref={summaryRef}>{gaps.length ? `Not fully read · ${gaps.length} ${gaps.length === 1 ? 'source' : 'sources'}` : 'What Soldeck checked'}</summary>
    <div className="architecture-coverage-body">
      <p>Soldeck checks only the resource types listed here. Dynamically learned routes and Kubernetes objects are not checked.</p>
      {gaps.length > 0 && <CoverageSourceList sources={gaps} />}
      {notEnabled.length > 0 && <details><summary>{notEnabled.length} not enabled in this project (optional)</summary>
        <CoverageSourceList sources={notEnabled} optional /></details>}
      {read.length > 0 && (gaps.length > 0
        ? <details><summary>{read.length} {read.length === 1 ? 'source' : 'sources'} read successfully</summary><CoverageSourceList sources={read} /></details>
        : <CoverageSourceList sources={read} />)}
    </div>
  </details>;
}

function Shape({ position, origin, layout, active, dimmed, matchingCount, expanded, controls, onActivate, onFocus, nodeRef }: {
  position: MapPlacement; origin?: MapRect; layout: 'symbol' | 'small' | 'header'; active: boolean; dimmed: boolean;
  matchingCount?: number; expanded: boolean; controls?: string; onActivate: () => void; onFocus: () => void; nodeRef: (element: HTMLButtonElement | null) => void;
}) {
  const { item } = position;
  const mask = useMaskName();
  const [type, Icon, tone] = describe(item.kind);
  const label = plainLabel(item);
  const group = !item.node;
  const stale = item.node?.stale || item.members.some(node => node.stale);
  const expandable = item.members.length > 0;
  const metadata = group
    ? (matchingCount && matchingCount > 0 ? `${matchingCount} matching ${matchingCount === 1 ? 'resource' : 'resources'}` : `${item.members.length} discovered`)
    : item.kind === 'subnet'
      ? ['Subnet', item.node?.region].filter(Boolean).join(' · ')
      : <NodeName name={item.title} />;
  return <button type="button" className="architecture-shape" style={bounds(position, origin)}
    data-architecture-node={item.id} data-tone={tone} data-layout={layout} data-primary={item.zone === 'workloads' || undefined}
    data-dimmed={dimmed || undefined} data-matched={matchingCount && matchingCount > 0 ? 'true' : undefined} data-stale={stale || undefined}
    aria-label={group ? `${label}, ${item.members.length} resources` : item.kind === 'internet' ? item.title : `${mask(item.title)}, ${type}`}
    aria-pressed={group ? undefined : active} aria-expanded={group ? expanded : undefined} aria-controls={controls}
    title={stale ? 'Includes earlier observations' : mask(item.title)}
    ref={nodeRef} onClick={onActivate} onFocus={onFocus}>
    <span className="architecture-glyph"><Icon aria-hidden="true" />{group && <i>{item.members.length}</i>}</span>
    <span className="architecture-shape-copy">
      <strong>{item.kind === 'subnet' ? <NodeName name={item.title} /> : label}</strong>
      {item.kind !== 'internet' && <small>{metadata}</small>}
      {item.zone === 'workloads' && item.node?.region && <small className="architecture-shape-region">{item.node.region}</small>}
    </span>
    {expandable && <span className="architecture-expand-mark" aria-hidden="true">{expanded ? <Minus size={12} /> : <Plus size={12} />}</span>}
  </button>;
}

function NetworkInventory({ position, network, topology, selected, matchedIds, hasEmphasis, panelId, onSelect, onClose, remember }: {
  position: MapPlacement; network: MapRect; topology: VisualTopology; selected?: string;
  matchedIds: ReadonlySet<string> | null; hasEmphasis: boolean; panelId: string;
  onSelect: (id: string) => void; onClose: () => void; remember: (id: string, element: HTMLElement | null) => void;
}) {
  const { item } = position;
  const heading = useId();
  const routes = item.kind === 'routing';
  const Icon = routes ? Route : Layers3;
  const subnetGroups = routes ? [] : groupSubnets(item.members, topology);
  const routeGroups = routes ? groupRoutes(item.members, item.networkId ?? '', topology) : [];
  function entry(node: ArchitectureNode, content: ReactNode) {
    const [type] = describe(node.kind);
    const dimmed = hasEmphasis && matchedIds !== null && !matchedIds.has(node.id);
    return <button type="button" key={node.id} className="architecture-inventory-entry"
      data-stale={node.stale || undefined} data-dimmed={dimmed || undefined} aria-pressed={selected === node.id}
      aria-label={`${node.name}, ${type}`}
      aria-describedby={`${heading}-${encodeURIComponent(node.id)}`}
      ref={element => remember(node.id, element)} onClick={() => onSelect(node.id)}>
      <span id={`${heading}-${encodeURIComponent(node.id)}`} className="architecture-inventory-entry-copy">
        {content}
        {node.stale && <small className="architecture-inventory-stale">Last known</small>}
      </span>
      <ArrowUpRight size={14} aria-hidden="true" />
    </button>;
  }
  return <section id={panelId} className="architecture-inventory" style={bounds(position, network)} data-inventory={item.kind}
    aria-labelledby={heading}>
    <header>
      <Icon size={21} aria-hidden="true" />
      <div>
        <h3 id={heading} tabIndex={-1} ref={element => remember(`${item.id}:heading`, element)}>
          {item.title} <span>· {item.members.length}</span>
        </h3>
        <p>{routes ? 'Configured destinations and next hops' : 'Each subnet provides IP address ranges in one region.'}</p>
      </div>
      <button type="button" className="architecture-inventory-close" aria-label={`Close ${item.title.toLowerCase()}`} onClick={onClose}>
        <X size={16} aria-hidden="true" />
      </button>
    </header>
    <div className="architecture-inventory-scroll" tabIndex={0} role="group" aria-label={routes ? 'Routes by next hop' : 'Subnets by region'}>
      {routes && <div className="architecture-route-columns" aria-hidden="true">
        <span>Destination IP range</span><span>Next hop</span>
      </div>}
      {routeGroups.map(({ title, routes }, index) => <section key={title} role="group" aria-labelledby={`${heading}-route-${index}`}
        className="architecture-route-section">
        <h4 id={`${heading}-route-${index}`}>{title} <span>· {routes.length}</span></h4>
        {routes.map(({ node, destination, isDefault, nextHops, subnet }) => entry(node, <span className="architecture-route-line">
          <span><code>{destination ?? 'Range unavailable'}</code>
            {isDefault && <small>Default route</small>}</span>
          <ArrowRight size={14} aria-hidden="true" />
          <span>{nextHops.length ? nextHops.map(hop => <span key={hop}>{hop}</span>) : 'Next hop unavailable'}
            {subnet && <small>Matching subnet {subnet.name}{subnet.region && ` · ${subnet.region}`}</small>}</span>
        </span>))}
      </section>)}
      {!routes && <div className="architecture-region-grid">
        {subnetGroups.map(([region, entries], index) => <section key={region} role="group" aria-labelledby={`${heading}-region-${index}`}
          className="architecture-region-card">
          <h4 id={`${heading}-region-${index}`}>{region || 'Region unavailable'}{entries.length > 1 && <span> · {entries.length}</span>}</h4>
          {entries.map(({ node, ranges, workloads }) => entry(node, <>
            <strong><NodeName name={node.name} /></strong>
            {ranges.length ? ranges.map(range => <code key={range}>{range}</code>) : <small>IP range unavailable</small>}
            {workloads > 0 && <small>{workloads} discovered {workloads === 1 ? 'workload' : 'workloads'} linked</small>}
          </>))}
        </section>)}
      </div>}
    </div>
  </section>;
}

function SelectionDetails({
  node, topology, links, projectId, environmentId, resources, operations = [], liveDatabaseStates = {}, attention, onSelect, onClose, expanded, onExpand,
}: {
  node: ArchitectureNode; topology: ReturnType<typeof buildVisualTopology>; links: VisualLink[];
  projectId: string; environmentId?: string; resources: WorkspaceResource[];
  operations?: readonly OperationRecord[]; liveDatabaseStates?: Readonly<Record<string, LiveDatabaseState>>;
  attention?: NodeAttentionInfo;
  onSelect: (id: string) => void; onClose: () => void; expanded: boolean; onExpand: () => void;
}) {
  const [type, Icon] = describe(node.kind);
  const { incoming, outgoing } = traceDirectConnections(node.id, topology);
  const matchedResource = findMatchingWorkspaceResource(node, projectId, resources);
  const detailRoute = resolveDetailRoute(node, projectId, resources, environmentId);
  const nodeStatus = architectureNodeHasStatus(node, Boolean(matchedResource))
    ? statusFromArchitectureNode(
        node,
        matchedResource ? resourceDisplayStatus(matchedResource, operations, liveDatabaseStates) : null,
      )
    : null;
  const group = topology.groups.get(node.id);
  const collapsedLinks = links.filter(link => link.from === node.id && link.paths.some(path => path.length > 1));
  const visibleAttentionReasons = (attention?.reasons ?? []).filter(
    reason => !(node.stale && reason.startsWith('Last known configuration')),
  );
  return <aside className="architecture-detail" aria-label="Architecture details">
    <div className="architecture-detail-title">
      <Icon size={22} aria-hidden="true" />
      <div><span>{type}</span><h3><NodeName name={node.name} /></h3></div>
      <button type="button" aria-label="Close details" onClick={onClose}><X size={17} /></button>
    </div>
    {nodeStatus && <div className="mt-1"><StatusBadge status={nodeStatus} /></div>}
    {node.system && (
      <div className="mt-2 grid gap-1" data-system-node="">
        <SystemBadge reason={node.system.reason} className="w-fit" />
        <small className="text-muted-foreground">{node.system.reason}</small>
      </div>
    )}
    <p>{topology.layout.scopeByNode.get(node.id)}{node.region && !topology.layout.scopeByNode.get(node.id)?.includes(node.region) ? ` · ${node.region}` : ''}</p>
    {node.stale && <p className="architecture-earlier">Last known configuration. This source could not refresh.</p>}
    {visibleAttentionReasons.length > 0 && (
      <div className="architecture-attention-reasons">
        <strong>Attention</strong>
        <ul>{visibleAttentionReasons.map(reason => <li key={reason}>{reason}</li>)}</ul>
      </div>
    )}
    {detailRoute && (
      <Link href={detailRoute.href} className="architecture-detail-link">
        {detailRoute.label} <ArrowUpRight size={14} aria-hidden="true" />
      </Link>
    )}
    {group?.length ? <button type="button" className="architecture-detail-action" onClick={onExpand}>
      {expanded ? 'Hide' : 'Show'} {group.length} routing components
    </button> : null}
    {incoming.length > 0 && <section className="architecture-trace-section" aria-label="Incoming connections">
      <h4>Incoming connections · {incoming.length}</h4>
      <ul>{incoming.map(row => <li key={edgeKey(row.edge)}>
        <div className="architecture-trace-row">
          <button type="button" onClick={() => onSelect(row.neighbor.id)}
            aria-label={`Incoming from ${row.neighbor.name}, ${row.edge.label}`}>
            <ArrowRight size={13} aria-hidden="true" /><NodeName name={row.neighbor.name} />
          </button>
          <span className="architecture-trace-pill">{row.pill}</span>
        </div>
        <details className="architecture-trace-evidence">
          <summary>Evidence</summary>
          <small>{row.edge.label} · {row.edge.evidence}</small>
        </details>
      </li>)}</ul>
    </section>}
    {outgoing.length > 0 && <section className="architecture-trace-section" aria-label="Outgoing dependencies">
      <h4>Outgoing dependencies · {outgoing.length}</h4>
      <ul>{outgoing.map(row => <li key={edgeKey(row.edge)}>
        <div className="architecture-trace-row">
          <button type="button" onClick={() => onSelect(row.neighbor.id)}
            aria-label={`Outgoing to ${row.neighbor.name}, ${row.edge.label}`}>
            <ArrowRight size={13} aria-hidden="true" /><NodeName name={row.neighbor.name} />
          </button>
          <span className="architecture-trace-pill">{row.pill}</span>
        </div>
        <details className="architecture-trace-evidence">
          <summary>Evidence</summary>
          <small>{row.edge.label} · {row.edge.evidence}</small>
        </details>
      </li>)}</ul>
    </section>}
    {collapsedLinks.length > 0 && <details>
      <summary>Routing evidence · Via {collapsedLinks.reduce((sum, link) => sum + link.paths.length, 0)} configured routing {collapsedLinks.reduce((sum, link) => sum + link.paths.length, 0) === 1 ? 'path' : 'paths'}</summary>
      {collapsedLinks.flatMap(link => link.paths.map(path => <ol key={linkEvidenceKey(path)}>
        {path.map(edge => <li key={edgeKey(edge)}><small><NodeName name={topology.layout.nodes.get(edge.from)?.name ?? ''} /> → <NodeName name={topology.layout.nodes.get(edge.to)?.name ?? ''} /> · {edge.evidence}</small></li>)}
      </ol>))}
    </details>}
    {(node.source || node.observedAt || Object.keys(node.details ?? {}).length > 0) && <details>
      <summary>Technical details</summary>
      <dl>
        {node.source && <div><dt>Source</dt><dd>{node.source}</dd></div>}
        {node.observedAt && <div><dt>Observed</dt><dd><time dateTime={node.observedAt}>{node.observedAt}</time></dd></div>}
        {Object.entries(node.details ?? {}).map(([key, value]) => <div key={key}>
          <dt>{readable(key)}</dt><dd>{Array.isArray(value) ? value.join(', ') : String(value)}</dd>
        </div>)}
      </dl>
    </details>}
  </aside>;
}

const origin = { x: 0, y: 0, scale: 1 };

const LENSES: ReadonlyArray<{ id: ArchitectureLens; label: string }> = [
  { id: 'full', label: 'Full Topology' },
  { id: 'public', label: 'Public Surface' },
  { id: 'data', label: 'Data & Storage' },
  { id: 'attention', label: 'Problems and outside changes' },
];

/** A stable empty list, so the drawing is not rebuilt on every render when no resources are given. */
const NO_RESOURCES: WorkspaceResource[] = [];

function ArchitectureSnapshot({
  architecture, targetId, environmentId, resources, operations = [], liveDatabaseStates = {}, drift, onOpenAttention,
}: {
  architecture: ProjectArchitecture;
  targetId?: string;
  environmentId?: string;
  resources: WorkspaceResource[];
  operations?: readonly OperationRecord[];
  liveDatabaseStates?: Readonly<Record<string, LiveDatabaseState>>;
  drift?: ArchitectureDriftState;
  onOpenAttention?: () => void;
}) {
  const [width, setWidth] = useState(1060);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [inventoryId, setInventoryId] = useState<string>();
  const [selected, setSelected] = useState<string>();
  const [lens, setLens] = useState<ArchitectureLens>('full');
  const [focusedChipId, setFocusedChipId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [view, setView] = useState(origin);
  const [traced, setTraced] = useState(false);
  const viewport = useRef<HTMLDivElement>(null);
  const coverageDetailsRef = useRef<HTMLDetailsElement>(null);
  const coverageSummaryRef = useRef<HTMLElement>(null);
  const buttons = useRef(new Map<string, HTMLElement>());
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const dragged = useRef(false);
  const focusRequest = useRef<string | undefined>(undefined);
  const id = useId();
  const inventoryPanelId = `${id}-network-inventory`;
  const topology = useMemo(() => buildVisualTopology(architecture, expanded, resources), [architecture, expanded, resources]);
  const insights = useMemo(() => buildArchitectureInsights(architecture, topology, drift, resources), [architecture, topology, drift, resources]);
  const drawing = useMemo(() => positionTopology(topology, width, inventoryId), [topology, width, inventoryId]);
  const edges = useMemo(() => routeTopology(drawing, topology.links), [drawing, topology]);
  const selectedNode = selected ? topology.layout.nodes.get(selected) : undefined;
  const selectedParent = selected ? topology.parentOf.get(selected) : undefined;
  const activeLink = (edge: VisualLink) => selected === edge.from || selected === edge.to
    || Boolean(selectedParent && selectedParent === inventoryId && edge.paths.some(path => path.some(step => step.from === selected || step.to === selected)));
  const neighbors = new Set(selected ? [selected, ...(selectedParent === inventoryId && inventoryId ? [inventoryId] : []),
    ...edges.filter(activeLink)
    .flatMap(edge => [edge.from, edge.to])] : []);

  const focusedChip = focusedChipId ? insights.chips.find(c => c.id === focusedChipId) ?? null : null;
  const emphasisRawIds = useMemo<ReadonlySet<string> | null>(() => {
    if (focusedChip) return new Set(focusedChip.nodeIds);
    if (lens !== 'full') return insights.lensNodeIds[lens];
    return null;
  }, [focusedChip, insights.lensNodeIds, lens]);
  const hasLensOrFocus = emphasisRawIds !== null;
  const visualMatchCounts = useMemo(
    () => (emphasisRawIds ? projectMatchesToVisualItems(emphasisRawIds, topology) : null),
    [emphasisRawIds, topology],
  );
  const search = query.trim().toLowerCase();
  const matchesQuery = (value: unknown) => typeof value === 'string' && value.toLowerCase().includes(search);
  const matches = search ? [...topology.layout.nodes.values()].filter(node =>
    [node.name, node.id, node.kind, node.region, describe(node.kind)[0], describe(node.kind)[3],
      node.details?.destRange, node.details?.ipCidrRange, node.details?.ipv6CidrRange,
      ...(Array.isArray(node.details?.secondaryRanges) ? node.details.secondaryRanges : [])].some(matchesQuery),
  ).sort((a, b) => Number(b.name.toLowerCase() === search) - Number(a.name.toLowerCase() === search)
    || a.name.localeCompare(b.name, 'en')) : [];
  const hidden = architecture.nodes.length - topology.items.filter(item => item.node).length
    - (inventoryId ? topology.groups.get(inventoryId)?.length ?? 0 : 0);

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const measure = () => {
      const actual = Math.floor(element.getBoundingClientRect().width);
      if (actual >= 240) setWidth(actual);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (focusRequest.current) {
      buttons.current.get(focusRequest.current)?.focus();
      focusRequest.current = undefined;
    }
  }, [selected, expanded, searchOpen, inventoryId]);

  function fit() { setView(origin); }
  function clear() { setSelected(undefined); setTraced(false); }

  function reveal(target: string, jump = true) {
    if (jump) {
      focusRequest.current = target;
      fit();
    }
    const parent = topology.parentOf.get(target);
    if (parent && topology.items.some(item => item.id === parent && isNetworkInventory(item.kind))) setInventoryId(parent);
    else if (parent && !expanded.has(parent)) setExpanded(current => new Set([...current, parent]));
    if (jump && target === selected) buttons.current.get(target)?.focus();
    setSelected(target);
    setTraced(true);
    setSearchOpen(false);
  }

  function toggleInventory(target: string) {
    const closing = target === inventoryId;
    focusRequest.current = closing ? target : `${target}:heading`;
    clear();
    fit();
    setInventoryId(closing ? undefined : target);
  }

  function toggleGroup(target: string) {
    setExpanded(current => {
      const next = new Set(current);
      if (next.has(target)) next.delete(target);
      else next.add(target);
      return next;
    });
  }

  function zoom(multiplier: number) {
    setView(current => {
      const scale = Math.min(2.7, Math.max(.6, current.scale * multiplier));
      const ratio = scale / current.scale;
      const x = drawing.width / 2;
      const y = Math.min(drawing.height / 2, 290);
      return { scale, x: x - (x - current.x) * ratio, y: y - (y - current.y) * ratio };
    });
  }

  function keyboard(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      if (selected) buttons.current.get(selected)?.focus();
      else if (inventoryId && (event.target as Element).closest('.architecture-inventory')) {
        toggleInventory(inventoryId);
        return;
      }
      clear();
      setSearchOpen(false);
      return;
    }
    if ((event.target as HTMLElement).matches('input') || (event.target as Element).closest('.architecture-inventory')) return;
    if (event.key === '+' || event.key === '=') zoom(1.2);
    else if (event.key === '-') zoom(1 / 1.2);
    else if (event.key === '0') fit();
    else if (event.target === viewport.current) {
      const nudge = 34;
      const move = { ArrowLeft: [nudge, 0], ArrowRight: [-nudge, 0], ArrowUp: [0, nudge], ArrowDown: [0, -nudge] }[event.key];
      if (!move) return;
      setView(current => ({ ...current, x: current.x + move[0], y: current.y + move[1] }));
    } else return;
    event.preventDefault();
  }

  function pointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || (event.target as Element).closest('.architecture-inventory')) return;
    if (!pointers.current.size) dragged.current = false;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (event.target === event.currentTarget || event.pointerType === 'touch') {
      if (event.pointerType !== 'touch') event.currentTarget.setPointerCapture?.(event.pointerId);
    }
  }

  function pointerMove(event: PointerEvent<HTMLDivElement>) {
    const previous = pointers.current.get(event.pointerId);
    if (!previous) return;
    const dx = event.clientX - previous.x;
    const dy = event.clientY - previous.y;
    const other = [...pointers.current].find(([id]) => id !== event.pointerId)?.[1];
    if (!dragged.current && !other && Math.hypot(dx, dy) < 5) return;
    if (event.pointerType === 'touch' && view.scale === 1 && !other) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragged.current = true;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (other) {
      const ratio = Math.hypot(event.clientX - other.x, event.clientY - other.y) / Math.max(1, Math.hypot(previous.x - other.x, previous.y - other.y));
      const rect = event.currentTarget.getBoundingClientRect();
      const x = (previous.x + other.x) / 2 - rect.x;
      const y = (previous.y + other.y) / 2 - rect.y;
      setView(current => {
        const scale = Math.min(2.7, Math.max(.6, current.scale * ratio));
        return { scale, x: x + dx / 2 - (x - current.x) * scale / current.scale,
          y: y + dy / 2 - (y - current.y) * scale / current.scale };
      });
    } else setView(current => ({ ...current, x: current.x + dx, y: current.y + dy }));
  }

  function pointerUp(event: PointerEvent<HTMLDivElement>) {
    pointers.current.delete(event.pointerId);
  }

  function shape(position: MapPlacement, layout: 'symbol' | 'small' | 'header', relative?: MapRect) {
    const { item } = position;
    const matchCount = visualMatchCounts?.get(item.id) ?? 0;
    const dimmed = selected
      ? !neighbors.has(item.id)
      : Boolean(hasLensOrFocus && matchCount === 0);
    return <Shape key={item.id} position={position} origin={relative} layout={layout}
      active={item.id === selected} dimmed={dimmed} matchingCount={hasLensOrFocus ? matchCount : undefined}
      expanded={expanded.has(item.id) || item.id === inventoryId}
      controls={item.id === inventoryId ? inventoryPanelId : undefined}
      onActivate={() => {
        if (item.node) reveal(item.id, false);
        else if (isNetworkInventory(item.kind)) toggleInventory(item.id);
        else {
          focusRequest.current = item.members[0]?.id;
          clear();
          toggleGroup(item.id);
        }
      }}
      onFocus={() => {
        if (view === origin) return;
        const rect = viewport.current?.getBoundingClientRect();
        if (!rect) return;
        const x = view.x + position.x * view.scale;
        const y = view.y + position.y * view.scale;
        if (x < 0 || x + position.w * view.scale > rect.width || y < 0 || y + position.h * view.scale > rect.height) {
          setView(current => ({ ...current, x: rect.width / 2 - (position.x + position.w / 2) * current.scale,
            y: Math.min(rect.height / 2, 300) - (position.y + position.h / 2) * current.scale }));
        }
      }}
      nodeRef={element => remember(item.id, element)} />;
  }

  function remember(key: string, element: HTMLElement | null) {
    if (element) buttons.current.set(key, element);
    else buttons.current.delete(key);
  }

  function handleChipClick(chip: SummaryChip) {
    if (chip.action === 'coverage') {
      if (coverageDetailsRef.current) coverageDetailsRef.current.open = true;
      coverageSummaryRef.current?.focus();
      return;
    }
    if (chip.action === 'lens' && chip.lens) {
      setFocusedChipId(null);
      setLens(current => (current === chip.lens ? 'full' : chip.lens!));
      return;
    }
    setFocusedChipId(current => (current === chip.id ? null : chip.id));
  }

  return <div className="architecture-snapshot" onKeyDown={keyboard}>
    <div className="architecture-summary" aria-label="Project architecture summary">
      <div className="architecture-summary-chips">
        {insights.chips.map(chip => {
          const pressed = chip.action === 'focus'
            ? focusedChipId === chip.id
            : chip.action === 'lens'
              ? lens === chip.lens && focusedChipId === null
              : undefined;
          return <button
            key={chip.id}
            type="button"
            className="architecture-summary-chip"
            data-tone={chip.tone ?? 'neutral'}
            aria-pressed={pressed}
            onClick={() => handleChipClick(chip)}
          >
            {chip.label}
          </button>;
        })}
        {focusedChip && (
          <button type="button" className="architecture-summary-clear" onClick={() => setFocusedChipId(null)}>
            Clear focus
          </button>
        )}
      </div>
      <span className="architecture-summary-meta">
        Snapshot <time dateTime={architecture.discoveredAt}>{architecture.discoveredAt.slice(0, 10)}</time> · Configured resources, not live traffic.
      </span>
    </div>

    <div className="architecture-lenses-bar">
      <div className="architecture-lenses" role="group" aria-label="Architecture map lenses">
        {LENSES.map(item => (
          <button
            key={item.id}
            type="button"
            className="architecture-lens-btn"
            aria-pressed={lens === item.id && focusedChipId === null}
            onClick={() => {
              setFocusedChipId(null);
              setLens(item.id);
            }}
          >
            {item.label}
          </button>
        ))}
      </div>
      {selectedNode && (
        <span className="architecture-tracing-indicator">
          Tracing <strong className="font-mono"><NodeName name={selectedNode.name} /></strong>
          <button type="button" onClick={clear}>Clear trace</button>
        </span>
      )}
    </div>

    {lens === 'public' && !focusedChip && (
      <p className="architecture-lens-note" role="status">
        Highlights verified internet-facing configurations (not anonymous IAM access). Bucket access policies and custom-domain mappings are not fully assessed.
      </p>
    )}

    {lens === 'attention' && !focusedChip && (
      <div className="architecture-lens-note" role="status">
        {insights.lensNodeIds.attention.size === 0 && insights.unmatchedDriftItems.length === 0 ? (
          <span>Nothing needs attention in the resources Soldeck read.</span>
        ) : (
          <span>Showing resources that are stopped or unhealthy, or that changed outside Soldeck.</span>
        )}
        {insights.hasIncompleteAttentionEvidence && (
          <span> {insights.isBaselineOnlyDrift
            ? 'Soldeck needs one more full sync before it can spot changes made outside Soldeck.'
            : 'Soldeck couldn’t read everything in the latest sync, so this list may be incomplete.'}</span>
        )}
        {insights.unmatchedDriftItems.length > 0 && (
          <div className="architecture-unmatched-drift">
            <strong>{insights.unmatchedDriftItems.length} {insights.unmatchedDriftItems.length === 1 ? 'change' : 'changes'} outside Soldeck not shown on the diagram:</strong>{' '}
            {insights.unmatchedDriftItems.slice(0, 3).map(item => item.identity.nativeName).join(', ')}
            {insights.unmatchedDriftItems.length > 3 ? ` +${insights.unmatchedDriftItems.length - 3} more` : ''}
            {onOpenAttention
              ? <> · <button type="button" className="text-primary underline" onClick={onOpenAttention}>Review changes</button></>
              : targetId && <> · <Link href={projectHref(targetId, { tab: 'map', view: 'changes', env: environmentId })}>Review changes</Link></>}
          </div>
        )}
      </div>
    )}

    <div className="architecture-toolbar">
      <div className="architecture-search" onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setSearchOpen(false);
      }}>
        <label className="architecture-search-field">
          <Search size={16} aria-hidden="true" />
          <input type="search" aria-label="Search project resources" placeholder="Find a resource…" value={query}
            onFocus={() => setSearchOpen(true)} onChange={event => { setQuery(event.target.value); setSearchOpen(true); }}
            onKeyDown={event => {
              if (event.key === 'Enter' && matches[0]) { event.preventDefault(); reveal(matches[0].id); }
            }} />
        </label>
        {searchOpen && search && <div className="architecture-search-results" aria-label="Search results">
          {!matches.length && <p>No matching resources</p>}
          {matches.slice(0, 12).map(node => <button type="button" key={node.id} onClick={() => reveal(node.id)}>
            <strong><NodeName name={node.name} /></strong><span>{[describe(node.kind)[0], node.region].filter(Boolean).join(' · ')}</span>
          </button>)}
          {matches.length > 12 && <p>{matches.length} matches. Add a name or region to narrow the search.</p>}
        </div>}
      </div>
      <div className="architecture-map-actions">
        <div className="architecture-zoom" role="group" aria-label="Diagram controls">
          <button type="button" aria-label="Zoom out" title="Zoom out (−)" disabled={view.scale <= .6} onClick={() => zoom(1 / 1.2)}><Minus size={17} /></button>
          <button type="button" aria-label="Fit diagram" title="Fit diagram (0)" onClick={fit}><Maximize size={15} /></button>
          <button type="button" aria-label="Zoom in" title="Zoom in (+)" disabled={view.scale >= 2.7} onClick={() => zoom(1.2)}><Plus size={17} /></button>
        </div>
        {(expanded.size > 0 || inventoryId) && <button type="button" className="architecture-reset" onClick={() => {
          if (inventoryId) focusRequest.current = inventoryId;
          setExpanded(new Set());
          setInventoryId(undefined);
          clear();
          fit();
        }}>Collapse groups</button>}
      </div>
    </div>
    <figure className="architecture-figure">
      <div className="architecture-viewport" ref={viewport} tabIndex={0} role="region" aria-label="Project diagram"
        data-compact={drawing.compact || undefined}
        data-zoomed={view.scale !== 1 || undefined} data-zoom={Math.round(view.scale * 100)}
        style={{ height: drawing.height }}
        onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp}
        onPointerCancel={pointerUp} onLostPointerCapture={pointerUp}
        onClickCapture={event => {
          if (dragged.current) { event.preventDefault(); event.stopPropagation(); dragged.current = false; }
        }}
        onClick={event => { if (!(event.target as Element).closest('button, .architecture-inventory')) clear(); }}>
        <div className="architecture-drawing" style={{ width: drawing.width, height: drawing.height,
          transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}>
          <svg className="architecture-lines" aria-hidden="true" width={drawing.width} height={drawing.height}>
            <defs>{(['public', 'private', 'data', 'network', 'reference'] as const).map(tone =>
              <marker key={tone} id={`${id}-${tone}`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5" markerHeight="5"
                orient="auto"><path data-tone={tone} d="M 0 0 L 8 4 L 0 8 Z" /></marker>,
            )}</defs>
            {edges.map(edge => {
              const active = activeLink(edge);
              const edgeDimmed = selected
                ? !active
                : Boolean(hasLensOrFocus && !(visualMatchCounts?.get(edge.from) && visualMatchCounts?.get(edge.to)));
              return <g key={edge.id} data-tone={edge.tone} data-dimmed={edgeDimmed || undefined}
                data-from={edge.from} data-to={edge.to}>
                <title>{edge.label}</title>
                <path className="architecture-line" d={edge.path} markerEnd={`url(#${id}-${edge.tone})`} />
                {traced && active && <path key={selected} className="architecture-trace" pathLength={100} d={edge.path} />}
                {edge.labelPoint && <g className="architecture-line-label" transform={`translate(${edge.labelPoint.x} ${edge.labelPoint.y})`}>
                  <rect x={-edge.textWidth / 2} y={-10} width={edge.textWidth} height={20} rx={6} />
                  <text textAnchor="middle" dominantBaseline="central">{edge.label.length > 24 ? edge.label.slice(0, 22) + '…' : edge.label}</text>
                </g>}
              </g>;
            })}
          </svg>
          {drawing.outside.map(position => shape(position, 'symbol'))}
          <section className="architecture-project-boundary" style={bounds(drawing.project)} aria-label="Google Cloud project">
            <div className="architecture-project-caption"><Cloud size={17} aria-hidden="true" />
              <span>Google Cloud project<strong><Sensitive value={architecture.projectId} what="project ID" kind="project-id" interactive={false} /></strong></span>
            </div>
            {drawing.services.map(position => shape(position, 'symbol', drawing.project))}
            {drawing.networks.map(network => <section key={network.header.item.id} className="architecture-network-boundary"
              style={bounds(network, drawing.project)} aria-label={`VPC ${network.header.item.title}`}>
              {shape(network.header, 'header', network)}
              {network.members.map(position => shape(position, 'small', network))}
              {network.subnets.map(subnet => <section key={subnet.header.item.id} className="architecture-subnet-boundary"
                style={bounds(subnet, network)} aria-label={`Subnet ${subnet.header.item.title} ${subnet.header.item.node?.region ?? ''}`.trim()}>
                {shape(subnet.header, 'header', subnet)}
                {subnet.members.map(position => shape(position, 'small', subnet))}
              </section>)}
              {network.inventory && <NetworkInventory key={network.inventory.item.id} position={network.inventory} network={network} panelId={inventoryPanelId}
                topology={topology} selected={selected} matchedIds={emphasisRawIds} hasEmphasis={hasLensOrFocus && !selected}
                onSelect={target => reveal(target, false)}
                onClose={() => toggleInventory(network.inventory!.item.id)} remember={remember} />}
            </section>)}
          </section>
        </div>
      </div>
      {selectedNode && <SelectionDetails node={selectedNode} topology={topology} links={edges}
        projectId={architecture.projectId} environmentId={environmentId} resources={resources}
        operations={operations} liveDatabaseStates={liveDatabaseStates}
        attention={insights.attentionByNode.get(selectedNode.id)}
        onSelect={reveal}
        onClose={() => { clear(); buttons.current.get(selectedNode.id)?.focus(); }} expanded={expanded.has(selectedNode.id)}
        onExpand={() => toggleGroup(selectedNode.id)} />}
      <figcaption>
        <span><i aria-hidden="true" /> Arrows show configured links. Live traffic isn’t measured.</span>
        <span>{architecture.nodes.length} {architecture.nodes.length === 1 ? 'item' : 'items'} found in GCP{hidden > 0 ? ` · ${hidden} shown inside groups` : ''}</span>
      </figcaption>
    </figure>
    <div className="architecture-discovery">
      <span>Snapshot <time dateTime={architecture.discoveredAt}>{architecture.discoveredAt.slice(0, 10)}</time></span>
      <Coverage coverage={architecture.coverage} detailsRef={coverageDetailsRef} summaryRef={coverageSummaryRef} />
    </div>
  </div>;
}

export function ProjectArchitectureMap({
  architecture, projectId, targetId, environmentId, resources = NO_RESOURCES, operations = [], liveDatabaseStates = {}, drift, ready, loadError, syncing, onSync, onRetry, showResources,
  showSyncButton = true, onOpenAttention,
}: {
  /** Opens the list of changes detected outside Soldeck in place. Without it, a link to the Map tab's Attention view is shown. */
  onOpenAttention?: () => void;
  /** Set to false where the page already has a Sync button, such as the workspace header. */
  showSyncButton?: boolean;
  architecture: ProjectArchitecture | null; projectId: string; targetId?: string; environmentId?: string;
  resources?: WorkspaceResource[]; operations?: readonly OperationRecord[]; liveDatabaseStates?: Readonly<Record<string, LiveDatabaseState>>;
  drift?: ArchitectureDriftState;
  ready: boolean; loadError?: string; syncing: boolean;
  onSync?: () => void; onRetry?: () => void; showResources?: ReactNode;
}) {
  const heading = useId();
  return <section className="architecture-map" aria-labelledby={heading}>
    <header className="architecture-heading">
      <div><h2 id={heading}>Architecture map</h2>{!architecture && <p><Sensitive value={projectId} what="project ID" kind="project-id" /></p>}</div>
      <div className="architecture-heading-actions">
        {showResources}
        {onSync && showSyncButton && <Button type="button" onClick={onSync} variant="outline" size="sm" disabled={syncing}>
          <RefreshCw className={syncing ? 'motion-safe:animate-spin' : undefined} aria-hidden="true" />
          {syncing ? 'Syncing…' : 'Sync'}
        </Button>}
      </div>
    </header>
    {loadError && <div className="architecture-load-error" role="status">
      <span>{architecture ? 'Could not refresh discovery. Showing the last loaded snapshot.' : 'Could not load project discovery.'} {loadError}</span>
      {onRetry && <Button type="button" size="xs" variant="outline" onClick={onRetry}>Retry</Button>}
    </div>}
    {architecture?.nodes.length ? <MapProject.Provider value={architecture.projectId}>
      <ArchitectureSnapshot key={architecture.projectId} architecture={architecture} targetId={targetId} environmentId={environmentId} resources={resources} operations={operations} liveDatabaseStates={liveDatabaseStates} drift={drift} onOpenAttention={onOpenAttention} />
    </MapProject.Provider> : <>
      <EmptyState icon={<Network size={18} aria-hidden="true" />}
        title={!ready ? 'Loading project topology' : loadError ? 'Project topology unavailable' : architecture ? 'No topology resources discovered' : 'No architecture snapshot yet'}
        description={!ready || loadError ? undefined : onSync ? 'Sync to load this project’s topology and configuration links.' : 'Connect this project to load its topology.'} />
      {architecture && <Coverage coverage={architecture.coverage} />}
    </>}
  </section>;
}
