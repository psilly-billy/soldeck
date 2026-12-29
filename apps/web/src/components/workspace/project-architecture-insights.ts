import { isArchitectureCoverageGap, serviceExposure, type DriftReviewItem, type ProjectArchitecture } from '@soldeck/core';
import { hasResourceDetailPage, resourceDetailHref, type ResourceDetailKind } from '@/lib/workspace-urls';
import type { WorkspaceResource } from './model';
import { edgeKey, type ArchitectureEdge, type ArchitectureNode } from './project-architecture-model';
import type { VisualTopology } from './project-architecture-visual-model';
import { DRIFT_KIND_LABEL } from './drift-review-model';
import type { ArchitectureDriftState } from './use-architecture-drift';

export type ArchitectureLens = 'full' | 'public' | 'data' | 'attention';

export interface SummaryChip {
  id: string;
  label: string;
  nodeIds: string[];
  completeness: 'complete' | 'partial' | 'unknown';
  action: 'focus' | 'lens' | 'coverage';
  lens?: ArchitectureLens;
  tone?: 'neutral' | 'warning' | 'danger' | 'public';
}

export interface NodeAttentionInfo {
  reasons: string[];
  driftItems: DriftReviewItem[];
}

export interface ConnectionTraceRow {
  edge: ArchitectureEdge;
  direction: 'incoming' | 'outgoing';
  neighbor: ArchitectureNode;
  pill: string;
}

export interface DetailRouteMatch {
  href: string;
  label: string;
}

export interface ArchitectureInsights {
  chips: SummaryChip[];
  lensNodeIds: Record<ArchitectureLens, Set<string>>;
  attentionByNode: Map<string, NodeAttentionInfo>;
  unmatchedDriftItems: DriftReviewItem[];
  coverageGaps: ProjectArchitecture['coverage'];
  hasIncompleteAttentionEvidence: boolean;
  isBaselineOnlyDrift: boolean;
}

function isResourceNode(node: ArchitectureNode): boolean {
  return node.kind !== 'internet' && node.kind !== 'external-reference';
}

function coverageState(
  coverage: ProjectArchitecture['coverage'],
  sources: string[],
): 'complete' | 'partial' | 'unknown' {
  if (!coverage.length) return 'unknown';
  const bySource = new Map(coverage.map(item => [item.source, item.status]));
  let anyPartial = false;
  for (const src of sources) {
    const status = bySource.get(src);
    if (!status || status === 'failed' || status === 'denied' || status === 'unavailable') {
      return 'unknown';
    }
    if (status === 'partial') anyPartial = true;
  }
  return anyPartial ? 'partial' : 'complete';
}

function classifyServiceIngress(
  node: ArchitectureNode,
  nodes: Map<string, ArchitectureNode>,
  edges: ArchitectureEdge[],
): 'public' | 'internal' | 'unknown' {
  const ingress = String(node.details?.ingress ?? '');
  if (ingress === 'INGRESS_TRAFFIC_INTERNAL_ONLY') return 'internal';
  const hasVerifiedInternetEdge = edges.some(
    edge => edge.to === node.id && nodes.get(edge.from)?.kind === 'internet',
  );
  if (ingress === 'INGRESS_TRAFFIC_ALL') {
    if (node.details?.defaultUriDisabled === true && !hasVerifiedInternetEdge) return 'unknown';
    return 'public';
  }
  if (ingress === 'INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER') return 'unknown';
  if (hasVerifiedInternetEdge) return 'public';
  return 'unknown';
}

/**
 * Who may call a Cloud Run service that takes internet traffic: `anyone` when its invoker check is
 * off (read from Google) or Soldeck set it Public; `sign_in` when Soldeck set it Authenticated
 * (callers need Google Cloud permission); `unknown` otherwise. The map reads ingress, not the
 * service's IAM policy, so a service Soldeck does not manage is never called public or private on a guess.
 */
export type ServiceCallers = 'anyone' | 'sign_in' | 'unknown';

export function serviceCallers(
  node: ArchitectureNode,
  projectId: string,
  resources: readonly WorkspaceResource[],
): ServiceCallers {
  if (node.details?.invokerIamDisabled === true) return 'anyone';
  const match = findMatchingWorkspaceResource(node, projectId, resources);
  const exposure = match?.origin === 'managed' ? serviceExposure(match.managed?.spec) : null;
  return exposure === 'public' ? 'anyone' : exposure === 'authenticated' ? 'sign_in' : 'unknown';
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function isStoppedSql(node: ArchitectureNode): boolean {
  if (node.kind !== 'cloud-sql') return false;
  const policy = String(node.details?.activationPolicy ?? '').toUpperCase();
  const state = String(node.details?.state ?? '').toUpperCase();
  return policy === 'NEVER' || state === 'SUSPENDED';
}

function isUnhealthyNode(node: ArchitectureNode): string | null {
  if (node.kind === 'cloud-sql') {
    const policy = String(node.details?.activationPolicy ?? '').toUpperCase();
    const state = String(node.details?.state ?? '').toUpperCase();
    if (policy === 'NEVER') return 'Stopped configuration (activationPolicy: NEVER)';
    if (state && state !== 'RUNNABLE') return `Cloud SQL state: ${state}`;
  }
  const state = String(node.details?.state ?? node.details?.status ?? '').toUpperCase();
  if (['FAILED', 'ERROR', 'DEGRADED', 'TERMINATED', 'STOPPED'].includes(state)) {
    return `Status: ${state}`;
  }
  if (node.stale) return 'Last known configuration (source could not refresh)';
  return null;
}

const LB_CHAIN_KINDS = new Set([
  'forwarding-rule',
  'load-balancer-proxy',
  'url-map',
  'backend-service',
  'backend-bucket',
  'network-endpoint-group',
  'instance-group',
  'cloud-run',
  'bucket',
  'vm',
  'gke-cluster',
]);

function computePublicSurfaceNodes(nodes: Map<string, ArchitectureNode>, edges: ArchitectureEdge[]): Set<string> {
  const matched = new Set<string>();
  const outgoing = new Map<string, ArchitectureEdge[]>();
  const incoming = new Map<string, ArchitectureEdge[]>();

  for (const edge of edges) {
    // Exclude outbound NAT / Internet gateway egress from inbound public exposure.
    const fromNode = nodes.get(edge.from);
    const toNode = nodes.get(edge.to);
    if (toNode?.kind === 'internet' || fromNode?.kind === 'nat') continue;
    outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge]);
    incoming.set(edge.to, [...(incoming.get(edge.to) ?? []), edge]);
  }

  const queue: string[] = [];
  const enqueue = (id: string) => {
    const node = nodes.get(id);
    if (!node || matched.has(id)) return;
    if (node.kind === 'cloud-run' && String(node.details?.ingress ?? '') === 'INGRESS_TRAFFIC_INTERNAL_ONLY') {
      return;
    }
    matched.add(id);
    queue.push(id);
  };

  for (const node of nodes.values()) {
    if (node.kind === 'cloud-run' && classifyServiceIngress(node, nodes, edges) === 'public') {
      enqueue(node.id);
    }
    if (
      node.kind === 'forwarding-rule' &&
      String(node.details?.loadBalancingScheme ?? '').toUpperCase().startsWith('EXTERNAL')
    ) {
      enqueue(node.id);
    }
  }

  // Include internet-sourced inbound edges (resolved by node kind, never outbound NAT/gateway).
  for (const edge of edges) {
    if (nodes.get(edge.from)?.kind === 'internet') {
      const target = nodes.get(edge.to);
      if (target && target.kind !== 'nat' && target.kind !== 'route') {
        enqueue(target.id);
      }
    }
  }

  // Walk downstream along explicit load-balancer routing chains.
  while (queue.length > 0) {
    const current = queue.shift()!;
    const currentNode = nodes.get(current);
    if (!currentNode || !LB_CHAIN_KINDS.has(currentNode.kind)) continue;
    for (const edge of outgoing.get(current) ?? []) {
      const next = nodes.get(edge.to);
      if (next && LB_CHAIN_KINDS.has(next.kind)) {
        enqueue(next.id);
      }
    }
  }

  // Include DNS records with verified public-zone ancestry that point to a matched public target.
  const publicZones = new Set<string>();
  for (const node of nodes.values()) {
    if (node.kind === 'dns-zone' && String(node.details?.visibility ?? '').toLowerCase() === 'public') {
      publicZones.add(node.id);
    }
  }
  for (const node of nodes.values()) {
    if (node.kind !== 'dns-record') continue;
    const inPublicZone = (incoming.get(node.id) ?? []).some(e => publicZones.has(e.from)) ||
      (outgoing.get(node.id) ?? []).some(e => publicZones.has(e.to));
    const pointsToPublic = (outgoing.get(node.id) ?? []).some(e => matched.has(e.to));
    if (inPublicZone && pointsToPublic) {
      matched.add(node.id);
    }
  }

  return matched;
}

const DATA_KINDS = new Set(['cloud-sql', 'bucket', 'secret']);
const WORKLOAD_KINDS = new Set(['cloud-run', 'cloud-run-job', 'vm', 'gke-cluster']);

function computeDataStorageNodes(nodes: Map<string, ArchitectureNode>, edges: ArchitectureEdge[]): Set<string> {
  const matched = new Set<string>();
  for (const node of nodes.values()) {
    if (DATA_KINDS.has(node.kind)) matched.add(node.id);
  }
  for (const edge of edges) {
    const from = nodes.get(edge.from);
    const to = nodes.get(edge.to);
    if (!from || !to) continue;
    if (DATA_KINDS.has(from.kind) && WORKLOAD_KINDS.has(to.kind)) matched.add(to.id);
    if (DATA_KINDS.has(to.kind) && WORKLOAD_KINDS.has(from.kind)) matched.add(from.id);
  }
  return matched;
}

const DRIFT_KIND_MAP: Record<string, string> = {
  cloud_run_service: 'cloud-run',
  cloud_run_job: 'cloud-run-job',
  cloud_sql_instance: 'cloud-sql',
  gcs_bucket: 'bucket',
  secret_manager_secret: 'secret',
  service: 'cloud-run',
  job: 'cloud-run-job',
  database: 'cloud-sql',
  bucket: 'bucket',
  secret: 'secret',
};

function flattenConnections(connections: Map<string, ArchitectureEdge[]>): ArchitectureEdge[] {
  const seen = new Map<string, ArchitectureEdge>();
  for (const list of connections.values()) {
    for (const edge of list) {
      const key = edgeKey(edge);
      if (!seen.has(key)) seen.set(key, edge);
    }
  }
  return [...seen.values()];
}

function matchDriftItemToNode(item: DriftReviewItem, nodes: Map<string, ArchitectureNode>): ArchitectureNode | null {
  const expectedKind = DRIFT_KIND_MAP[item.identity.resourceType];
  if (!expectedKind) return null;
  const candidates = [...nodes.values()].filter(node => {
    if (node.kind !== expectedKind || node.name !== item.identity.nativeName) return false;
    if (expectedKind === 'cloud-run' || expectedKind === 'cloud-run-job') {
      return !item.identity.region || !node.region || node.region === item.identity.region;
    }
    return true;
  });
  return candidates.length === 1 ? candidates[0] : null;
}

export function buildArchitectureInsights(
  architecture: ProjectArchitecture,
  topology: VisualTopology,
  drift?: ArchitectureDriftState,
  resources: readonly WorkspaceResource[] = [],
): ArchitectureInsights {
  const nodes = topology.layout.nodes;
  const edges = flattenConnections(topology.layout.connections);
  const allResourceIds = new Set([...nodes.values()].filter(isResourceNode).map(n => n.id));

  const publicNodes = computePublicSurfaceNodes(nodes, edges);
  const dataNodes = computeDataStorageNodes(nodes, edges);

  const attentionByNode = new Map<string, NodeAttentionInfo>();
  const addAttention = (nodeId: string, reason: string, driftItem?: DriftReviewItem) => {
    const existing = attentionByNode.get(nodeId) ?? { reasons: [], driftItems: [] };
    if (!existing.reasons.includes(reason)) existing.reasons.push(reason);
    if (driftItem && !existing.driftItems.some(d => d.id === driftItem.id)) existing.driftItems.push(driftItem);
    attentionByNode.set(nodeId, existing);
  };

  for (const node of nodes.values()) {
    if (!isResourceNode(node)) continue;
    const reason = isUnhealthyNode(node);
    if (reason) addAttention(node.id, reason);
  }

  const unmatchedDriftItems: DriftReviewItem[] = [];
  for (const item of drift?.items ?? []) {
    const matched = matchDriftItemToNode(item, nodes);
    if (matched) {
      addAttention(matched.id, `${DRIFT_KIND_LABEL[item.kind]} outside Soldeck: ${item.identity.nativeName}`, item);
    } else {
      unmatchedDriftItems.push(item);
    }
  }

  const attentionNodes = new Set(attentionByNode.keys());
  // A type whose API is not enabled in the project has nothing to read: optional, not a gap.
  const coverageGaps = architecture.coverage.filter(isArchitectureCoverageGap);

  const chips: SummaryChip[] = [];

  // Services
  const serviceCoverage = coverageState(architecture.coverage, ['run.locations', 'run.services']);
  const services = [...nodes.values()].filter(n => n.kind === 'cloud-run');
  if (serviceCoverage !== 'unknown' || services.length > 0) {
    const publicServices = services.filter(s => classifyServiceIngress(s, nodes, edges) === 'public');
    const internalServices = services.filter(s => classifyServiceIngress(s, nodes, edges) === 'internal');
    if (publicServices.length > 0 || (serviceCoverage === 'complete' && services.length > 0)) {
      // Say who may call them: a service that needs sign-in is not called public.
      const callers = publicServices.map(s => serviceCallers(s, architecture.projectId, resources));
      const count = (kind: ServiceCallers) => callers.filter(c => c === kind).length;
      const parts = [
        count('anyone') && plural(count('anyone'), 'public service', 'public services'),
        count('sign_in') && `${count('sign_in')} sign-in required`,
        count('unknown') && `${count('unknown')} sign-in unknown`,
      ].filter((part): part is string => Boolean(part));
      const label = parts.length ? parts.join(' · ') : '0 internet-facing services';
      chips.push({
        id: 'public-services',
        label: serviceCoverage === 'complete' ? label : `${label} · partial`,
        nodeIds: publicServices.map(s => s.id),
        completeness: serviceCoverage,
        action: 'focus',
        tone: count('anyone') + count('unknown') > 0 ? 'public' : 'neutral',
      });
    }
    if (internalServices.length > 0) {
      chips.push({
        id: 'internal-services',
        label: serviceCoverage === 'complete'
          ? `${internalServices.length} internal ${internalServices.length === 1 ? 'service' : 'services'}`
          : `${internalServices.length} internal observed · partial`,
        nodeIds: internalServices.map(s => s.id),
        completeness: serviceCoverage,
        action: 'focus',
      });
    }
  }

  // Jobs
  const jobCoverage = coverageState(architecture.coverage, ['run.locations', 'run.jobs']);
  const jobs = [...nodes.values()].filter(n => n.kind === 'cloud-run-job');
  if (jobs.length > 0) {
    chips.push({
      id: 'jobs',
      label: jobCoverage === 'complete'
        ? `${jobs.length} ${jobs.length === 1 ? 'job' : 'jobs'}`
        : `${jobs.length} ${jobs.length === 1 ? 'job' : 'jobs'} observed · partial`,
      nodeIds: jobs.map(j => j.id),
      completeness: jobCoverage,
      action: 'focus',
    });
  }

  // Databases
  const sqlCoverage = coverageState(architecture.coverage, ['sql.instances']);
  const dbs = [...nodes.values()].filter(n => n.kind === 'cloud-sql');
  const stoppedDbs = dbs.filter(isStoppedSql);
  if (dbs.length > 0) {
    const base = `${dbs.length} ${dbs.length === 1 ? 'database' : 'databases'}`;
    const stoppedSuffix = stoppedDbs.length > 0 ? ` · ${stoppedDbs.length} stopped` : '';
    const partialSuffix = sqlCoverage !== 'complete' ? ' · partial' : '';
    chips.push({
      id: 'databases',
      label: `${base}${stoppedSuffix}${partialSuffix}`,
      nodeIds: dbs.map(d => d.id),
      completeness: sqlCoverage,
      action: 'focus',
      tone: stoppedDbs.length > 0 ? 'warning' : 'neutral',
    });
  }

  // Buckets
  const bucketCoverage = coverageState(architecture.coverage, ['storage.buckets']);
  const buckets = [...nodes.values()].filter(n => n.kind === 'bucket');
  if (buckets.length > 0) {
    chips.push({
      id: 'buckets',
      label: bucketCoverage === 'complete'
        ? `${buckets.length} ${buckets.length === 1 ? 'bucket' : 'buckets'}`
        : `${buckets.length} ${buckets.length === 1 ? 'bucket' : 'buckets'} observed · partial`,
      nodeIds: buckets.map(b => b.id),
      completeness: bucketCoverage,
      action: 'focus',
    });
  }

  // Drift chip
  if (drift && drift.status !== 'idle') {
    const driftCount = drift.items.length;
    if (drift.status === 'complete' && driftCount > 0) {
      chips.push({
        id: 'open-drift',
        label: `${driftCount} ${driftCount === 1 ? 'change' : 'changes'} outside Soldeck`,
        nodeIds: [...attentionNodes],
        completeness: 'complete',
        action: 'lens',
        lens: 'attention',
        tone: 'warning',
      });
    } else if (drift.status === 'partial') {
      chips.push({
        id: 'open-drift',
        label: `${driftCount}+ changes outside Soldeck · partial`,
        nodeIds: [...attentionNodes],
        completeness: 'partial',
        action: 'lens',
        lens: 'attention',
        tone: 'warning',
      });
    } else if (drift.status === 'loading') {
      chips.push({
        id: 'open-drift',
        label: 'Checking for outside changes…',
        nodeIds: [],
        completeness: 'unknown',
        action: 'lens',
        lens: 'attention',
      });
    }
  }

  // Coverage gaps chip
  if (coverageGaps.length > 0) {
    chips.push({
      id: 'coverage-gaps',
      label: `${coverageGaps.length} ${coverageGaps.length === 1 ? 'source' : 'sources'} not fully read`,
      nodeIds: [],
      completeness: 'partial',
      action: 'coverage',
      tone: 'warning',
    });
  }

  const scopeResults = drift?.latestComparison?.scopeResults ?? [];
  const isBaselineOnlyDrift = scopeResults.length > 0 && scopeResults.every(s => s.status === 'baseline');
  const hasUnknownDriftScopes = scopeResults.some(s => s.status === 'unknown');
  const hasIncompleteAttentionEvidence =
    architecture.coverage.length === 0 ||
    coverageGaps.length > 0 ||
    !drift ||
    drift.status === 'idle' ||
    drift.status === 'loading' ||
    drift.status === 'partial' ||
    drift.status === 'error' ||
    hasUnknownDriftScopes ||
    isBaselineOnlyDrift;

  return {
    chips,
    lensNodeIds: {
      full: allResourceIds,
      public: publicNodes,
      data: dataNodes,
      attention: attentionNodes,
    },
    attentionByNode,
    unmatchedDriftItems,
    coverageGaps,
    hasIncompleteAttentionEvidence,
    isBaselineOnlyDrift,
  };
}

export function projectMatchesToVisualItems(
  matchedNodeIds: ReadonlySet<string>,
  topology: VisualTopology,
): Map<string, number> {
  const visibleItemIds = new Set(topology.items.map(item => item.id));
  const counts = new Map<string, number>();
  for (const nodeId of matchedNodeIds) {
    const visualId = visibleItemIds.has(nodeId) ? nodeId : (topology.parentOf.get(nodeId) ?? nodeId);
    counts.set(visualId, (counts.get(visualId) ?? 0) + 1);
  }
  return counts;
}

export function relationshipPill(edge: ArchitectureEdge, neighbor: ArchitectureNode): string {
  const text = `${edge.label} ${edge.evidence}`.toLowerCase();
  if (neighbor.kind === 'cloud-sql' || text.includes('sql')) return 'SQL';
  if (neighbor.kind === 'secret' || text.includes('secret')) return 'Secret';
  if (neighbor.kind === 'bucket' || text.includes('bucket')) return 'Bucket';
  if (neighbor.kind === 'dns-zone' || neighbor.kind === 'dns-record' || text.includes('dns')) return 'DNS';
  if (
    neighbor.kind === 'network' ||
    neighbor.kind === 'subnet' ||
    neighbor.kind === 'vpc-connector' ||
    neighbor.kind === 'peering' ||
    text.includes('vpc') ||
    text.includes('network')
  ) return 'VPC';
  if (
    neighbor.kind === 'forwarding-rule' ||
    neighbor.kind === 'load-balancer-proxy' ||
    neighbor.kind === 'url-map' ||
    neighbor.kind === 'backend-service' ||
    neighbor.kind === 'backend-bucket' ||
    text.includes('load balanc') ||
    text.includes('backend')
  ) return 'Load balancing';
  if (text.includes('https')) return 'HTTPS';
  return 'Configured link';
}

export function traceDirectConnections(
  nodeId: string,
  topology: VisualTopology,
): { incoming: ConnectionTraceRow[]; outgoing: ConnectionTraceRow[] } {
  const incoming: ConnectionTraceRow[] = [];
  const outgoing: ConnectionTraceRow[] = [];
  for (const edge of topology.layout.connections.get(nodeId) ?? []) {
    if (edge.from === nodeId) {
      const neighbor = topology.layout.nodes.get(edge.to);
      if (neighbor) {
        outgoing.push({ edge, direction: 'outgoing', neighbor, pill: relationshipPill(edge, neighbor) });
      }
    } else if (edge.to === nodeId) {
      const neighbor = topology.layout.nodes.get(edge.from);
      if (neighbor) {
        incoming.push({ edge, direction: 'incoming', neighbor, pill: relationshipPill(edge, neighbor) });
      }
    }
  }
  return { incoming, outgoing };
}

const ARCH_TO_WORKSPACE_KIND: Record<string, ResourceDetailKind> = {
  'cloud-run': 'service',
  'cloud-run-job': 'job',
  'cloud-sql': 'database',
  bucket: 'bucket',
  secret: 'secret',
  'pubsub-topic': 'topic',
};

export function findMatchingWorkspaceResource(
  node: ArchitectureNode,
  projectId: string,
  resources: readonly WorkspaceResource[],
): WorkspaceResource | null {
  const kind = ARCH_TO_WORKSPACE_KIND[node.kind];
  if (!kind) return null;

  const matches = resources.filter(resource => {
    if (resource.kind !== kind) return false;
    const nativeName = resource.origin === 'managed'
      ? (resource.managed?.adoption?.identity.nativeName ?? resource.name)
      : (resource.external?.nativeName ?? resource.name);
    if (nativeName !== node.name) return false;
    if (kind === 'service' || kind === 'job') {
      if (!node.region || !resource.region || resource.region !== node.region) return false;
    } else if (kind === 'database' && node.region && resource.region && resource.region !== node.region) {
      return false;
    }
    const explicitProject = resource.origin === 'external'
      ? (resource.external as { projectId?: string } | undefined)?.projectId
      : resource.managed?.adoption?.identity.projectId;
    if (explicitProject && explicitProject !== projectId) return false;
    return true;
  });

  return matches.length === 1 ? matches[0] : null;
}

export function resolveDetailRoute(
  node: ArchitectureNode,
  projectId: string,
  resources: WorkspaceResource[],
  environmentId?: string | null,
): DetailRouteMatch | null {
  const match = findMatchingWorkspaceResource(node, projectId, resources);
  if (!match || !hasResourceDetailPage(match.kind)) return null;
  return {
    href: resourceDetailHref({ kind: match.kind, origin: match.origin, id: match.id }, { environmentId }),
    label: `Open ${match.kind} detail`,
  };
}
