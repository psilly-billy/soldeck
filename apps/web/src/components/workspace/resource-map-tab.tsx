'use client';

import { useId, useMemo, useState } from 'react';
import Link from 'next/link';
import { ArrowDownLeft, ArrowRight, ArrowUpRight, Clock3, Lock, Network, RefreshCw, TriangleAlert } from 'lucide-react';
import { cn } from 'cn';
import { RelativeTime } from '@/components/relative-time';
import { DetailErrorState } from '@/components/resource-detail/detail-states';
import { Button, buttonVariants } from '@/components/ui/button';
import { ORIGIN_LABELS, ORIGIN_SHORT_LABELS, VERBS } from '@/lib/ui-labels';
import { hasResourceDetailPage, resourceDetailHref } from '@/lib/workspace-urls';
import { RESOURCE_KINDS } from './model';
import { EmptyState, KindIcon, StatusBadge } from './primitives';
import { buildResourceMap, type MapConnection, type MapNode, type MapScope } from './resource-map-model';
import { resourceDisplayStatus, statusFromExternalResource, statusFromStructuralResource } from './resource-status';
import type { ClaimOptions } from './claim-resource-sheet';
import { SystemResourcesGroup } from './system-resources';
import { useProjectResources } from './use-project-resources';
import { useWorkspace } from './workspace-context';

const ALL_ENVIRONMENTS = 'all';

const ROW_START = 60;
const ROW_GAP = 76;
const CENTER_OFFSET = 31;

function edgePath(from: MapNode, to: MapNode, positions: Map<string, number>) {
  const y1 = positions.get(from.key)! + CENTER_OFFSET;
  const y2 = positions.get(to.key)! + CENTER_OFFSET;
  if (from.kind === 'database') {
    return `M 662 ${y1} C 530 ${y1}, 530 ${y2}, 656 ${y2}`;
  }
  if (RESOURCE_KINDS[from.kind].group === 'workloads' && RESOURCE_KINDS[to.kind].group === 'workloads') {
    return `M 350 ${y1} C 482 ${y1}, 482 ${y2}, 356 ${y2}`;
  }
  return `M 350 ${y1} C 491 ${y1}, 509 ${y2}, 656 ${y2}`;
}

const order = { service: 0, job: 1, database: 2, secret: 3, bucket: 4, topic: 5, schedule: 6, alert: 7 } as const;

function byKindAndName(a: MapNode, b: MapNode) {
  return order[a.kind] - order[b.kind] || a.name.localeCompare(b.name) || a.region.localeCompare(b.region);
}

function nodeStatusOf(node: MapNode) {
  if (node.statusInfo) return node.statusInfo;
  if (node.kind === 'topic' || node.kind === 'alert') return statusFromStructuralResource({ status: node.status, provisioned: true });
  return statusFromExternalResource({ resourceType: node.kind, status: node.status });
}

function GraphNode({ id, node, selected, related, top, onSelect }: {
  id: string; node: MapNode; selected: boolean; related: boolean; top: number; onSelect: () => void;
}) {
  const workload = RESOURCE_KINDS[node.kind].group === 'workloads';
  const nodeStatus = nodeStatusOf(node);
  return (
    <button
      type="button"
      id={id}
      aria-pressed={selected}
      aria-label={`${node.name}, ${RESOURCE_KINDS[node.kind].label}, ${node.region}, ${nodeStatus.label}, ${ORIGIN_LABELS[node.origin]}`}
      className={cn('resource-map-node', workload ? 'resource-map-workload' : 'resource-map-data')}
      style={{ top }}
      data-related={related || undefined}
      onClick={onSelect}
    >
      <span className={cn('resource-map-icon', workload && 'resource-map-compute-icon')}><KindIcon kind={node.kind} /></span>
      <span className="min-w-0">
        <span className="block truncate font-mono text-xs font-semibold" title={node.name}>{node.name}</span>
        <span className="mt-1 flex min-w-0 items-center gap-1.5">
          <StatusBadge status={nodeStatus} truncate className="max-w-full" />
          <span className="resource-map-node-kind truncate text-[11px] text-muted-foreground">
            {ORIGIN_SHORT_LABELS[node.origin]}
          </span>
        </span>
      </span>
    </button>
  );
}

function ResourceDetails({ node, connections, nodes, onSelect, environment, environmentId, environmentNames }: {
  node: MapNode; connections: MapConnection[]; nodes: Map<string, MapNode>; onSelect: (key: string) => void;
  environment: string; environmentId?: string; environmentNames?: ReadonlyMap<string, string>;
}) {
  const nodeStatus = nodeStatusOf(node);
  const nodeEnvironment = (node.environmentId && environmentNames?.get(node.environmentId)) || environment;
  return (
    <aside className="resource-map-details" aria-label="Selected resource">
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <KindIcon kind={node.kind} /> {RESOURCE_KINDS[node.kind].gcpName}
      </div>
      <h3 className="mt-2 break-all font-mono text-base font-semibold tracking-tight">{node.name}</h3>
      <div className="mt-2"><StatusBadge status={nodeStatus} /></div>
      <dl className="mt-4 grid grid-cols-[auto_1fr] gap-x-5 gap-y-2 text-xs">
        <dt className="text-muted-foreground">Origin</dt>
        <dd className="break-all">{node.origin === 'managed' ? `${ORIGIN_LABELS.managed} (${nodeEnvironment})` : ORIGIN_LABELS.external}</dd>
        <dt className="text-muted-foreground">Region</dt>
        <dd className="break-all font-mono">{node.region}</dd>
        {node.resource && (
          <>
            <dt className="text-muted-foreground">{node.origin === 'managed' ? 'Updated' : 'Last synced'}</dt>
            <dd><RelativeTime value={node.resource.updatedAt} /></dd>
          </>
        )}
        {node.schedule && (
          <>
            <dt className="inline-flex items-center gap-1 text-muted-foreground"><Clock3 size={12} aria-hidden="true" />Schedule</dt>
            <dd className="font-mono">{node.schedule} {node.scheduleTimeZone && node.scheduleTimeZone !== 'Etc/UTC' ? node.scheduleTimeZone : 'UTC'}</dd>
          </>
        )}
        {node.runs && (
          <>
            <dt className="inline-flex items-center gap-1 text-muted-foreground"><Clock3 size={12} aria-hidden="true" />Runs</dt>
            <dd className="break-words font-mono">{node.runs}</dd>
          </>
        )}
        {node.starts && (
          <>
            <dt className="text-muted-foreground">Target</dt>
            <dd className="break-all">{node.starts}</dd>
          </>
        )}
      </dl>
      <div className="mt-5 border-t border-border pt-4">
        <h4 className="text-xs font-semibold">Connections <span className="ml-1 font-mono font-normal text-muted-foreground">{connections.length}</span></h4>
        {connections.length === 0 ? (
          <p className="mt-2 text-xs leading-relaxed text-muted-foreground">No known connections in this view.</p>
        ) : (
          <ul className="mt-2 space-y-1">
            {connections.map(connection => {
              const outgoing = connection.from === node.key;
              const other = nodes.get(outgoing ? connection.to : connection.from)!;
              const Icon = outgoing ? ArrowRight : ArrowDownLeft;
              return (
                <li key={JSON.stringify([connection.from, connection.to, connection.label])}>
                  <button
                    type="button"
                    className="resource-map-detail-link"
                    data-private={connection.privateNetwork || undefined}
                    onClick={() => onSelect(other.key)}
                    aria-label={`${outgoing ? 'Outgoing to' : 'Incoming from'} ${other.name}. ${connection.label}. ${connection.evidence}`}
                  >
                    <Icon size={13} className="mt-0.5 shrink-0 text-primary" aria-hidden="true" />
                    <span className="min-w-0 text-left">
                      <span className="flex items-center gap-1.5">
                        <span className="block break-all font-mono text-xs font-medium">{other.name}</span>
                        {connection.privateNetwork && (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                            <Lock size={10} aria-hidden="true" /> Private
                          </span>
                        )}
                      </span>
                      <span className="mt-0.5 block text-[11px] leading-tight text-muted-foreground">{connection.label} · {connection.evidence}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {node.resource && hasResourceDetailPage(node.kind) && (
        <Link
          href={resourceDetailHref({ kind: node.kind, origin: node.resource.origin, id: node.resource.id },
            { environmentId: node.environmentId ?? environmentId })}
          className={cn(buttonVariants({ size: 'sm', variant: 'outline' }), 'mt-5')}
        >
          Open resource <ArrowUpRight aria-hidden="true" />
        </Link>
      )}
    </aside>
  );
}

export function ResourceMap({ map, environment, environmentId, ready, lastSyncedAt, syncing, onSync, environments, failedEnvironmentIds, claim }: {
  /** `system` is optional so a caller can pass a map without Soldeck's own resources. */
  map: Omit<ReturnType<typeof buildResourceMap>, 'system'> & { system?: ReturnType<typeof buildResourceMap>['system'] };
  environment: string; environmentId?: string; ready: boolean;
  lastSyncedAt: string | null; syncing: boolean; onSync?: () => void;
  /** Every Environment in the project. With more than one, the map is project-wide with a filter. */
  environments?: ReadonlyArray<{ id: string; name: string }>;
  /** Environments whose resources could not be read; marked in the filter. */
  failedEnvironmentIds?: ReadonlySet<string>;
  /** Offers "This is mine" on rows another Soldeck install manages. */
  claim?: ClaimOptions;
}) {
  const [scope, setScope] = useState<MapScope>('all');
  const [environmentFilter, setEnvironmentFilter] = useState<string>(ALL_ENVIRONMENTS);
  const environmentNames = useMemo(() => new Map((environments ?? []).map(item => [item.id, item.name])), [environments]);
  const projectWide = (environments?.length ?? 0) > 1;
  const filteredEnvironment = projectWide && environmentFilter !== ALL_ENVIRONMENTS
    ? environments!.find(item => item.id === environmentFilter) ?? null : null;
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const id = useId();
  const nodeId = (key: string) => `${id}-${encodeURIComponent(key)}`;
  const selectFromDetails = (key: string) => {
    setSelectedKey(key);
    document.getElementById(nodeId(key))?.focus();
  };
  const visible = map.nodes.filter(node => (scope === 'all' || node.origin === scope) &&
    (!filteredEnvironment || node.origin === 'external' || node.environmentId === filteredEnvironment.id));
  const nodes = new Map(visible.map(node => [node.key, node]));
  const connections = map.connections.filter(connection => nodes.has(connection.from) && nodes.has(connection.to));
  const hasPrivateCalls = connections.some(connection => connection.privateNetwork);
  const selected = (selectedKey ? nodes.get(selectedKey) : undefined) ?? nodes.get(connections[0]?.from) ?? visible[0];
  const selectedConnections = connections.filter(connection => connection.from === selected?.key || connection.to === selected?.key);
  const neighbors = new Set(selectedConnections.flatMap(connection => [connection.from, connection.to]));
  const workloads = visible.filter(node => RESOURCE_KINDS[node.kind].group === 'workloads').sort(byKindAndName);
  const data = visible.filter(node => RESOURCE_KINDS[node.kind].group === 'data').sort(byKindAndName);
  const positions = new Map([...workloads.map((node, index) => [node.key, ROW_START + index * ROW_GAP] as const),
    ...data.map((node, index) => [node.key, ROW_START + index * ROW_GAP] as const)]);
  const height = Math.max(308, ROW_START + Math.max(workloads.length, data.length) * ROW_GAP + 16);
  const scopes: { value: MapScope; label: string }[] = [
    { value: 'all', label: 'All resources' },
    { value: 'managed', label: ORIGIN_LABELS.managed },
    { value: 'external', label: ORIGIN_LABELS.external },
  ];

  return (
    <section aria-labelledby={id}>
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id={id} className="flex items-center gap-2 text-sm font-semibold tracking-tight">
            <Network size={16} className="text-primary" aria-hidden="true" /> Resource map
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            {projectWide && !filteredEnvironment
              ? <>Resources Soldeck manages in every Environment of this project, plus resources marked “{ORIGIN_LABELS.external}”.</>
              : <>Resources Soldeck manages in <span className="font-mono text-foreground">{filteredEnvironment?.name ?? environment}</span>, plus resources marked “{ORIGIN_LABELS.external}”.</>}
          </p>
        </div>
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
          {projectWide && (
            <div className="resource-map-scopes max-w-full overflow-x-auto" role="group" aria-label="Environment">
              {[{ id: ALL_ENVIRONMENTS, name: 'All environments' }, ...environments!].map(item => (
                <button type="button" key={item.id} aria-pressed={environmentFilter === item.id} onClick={() => setEnvironmentFilter(item.id)}
                  data-load-failed={failedEnvironmentIds?.has(item.id) || undefined}>
                  {item.name}
                  {failedEnvironmentIds?.has(item.id) && (
                    <>
                      <TriangleAlert size={12} className="ml-1 inline text-destructive" aria-hidden="true" />
                      {' '}<span className="sr-only">(not loaded)</span>
                    </>
                  )}
                </button>
              ))}
            </div>
          )}
          <div className="resource-map-scopes" role="group" aria-label="Resource scope">
            {scopes.map(item => (
              <button type="button" key={item.value} aria-pressed={scope === item.value} onClick={() => setScope(item.value)}>
                {item.label}
              </button>
            ))}
          </div>
        </div>
      </div>
      {!selected ? (
        <EmptyState
          icon={<Network size={18} aria-hidden="true" />}
          title={!ready ? 'Loading resource map' : scope === 'all' ? 'No deployed resources found' : scope === 'managed' ? 'No resources managed by Soldeck found' : 'No existing GCP resources synced yet'}
          description={ready && scope !== 'managed' ? 'Sync the project to pull existing GCP resources.' : undefined}
          action={ready && scope !== 'managed' && onSync && (
            <Button type="button" variant="outline" size="sm" onClick={onSync} disabled={syncing}>
              <RefreshCw className={cn(syncing && 'motion-safe:animate-spin')} aria-hidden="true" />
              {syncing ? VERBS.syncing : VERBS.sync}
            </Button>
          )}
        />
      ) : (
        <div className="resource-map-frame">
          <div className="resource-map-legend">
            <span className="font-mono tabular-nums">{visible.length} {visible.length === 1 ? 'resource' : 'resources'}</span>
            <span className="font-mono tabular-nums">{connections.length} {connections.length === 1 ? 'connection' : 'connections'}</span>
            <span className="resource-map-legend-key"><i aria-hidden="true" /> {ORIGIN_LABELS.managed}</span>
            <span className="resource-map-legend-key"><i className="resource-map-observed-key" aria-hidden="true" /> {ORIGIN_LABELS.external}</span>
            {hasPrivateCalls && (
              <span className="resource-map-legend-key" data-testid="resource-map-private-legend">
                <Lock size={11} className="text-primary" aria-hidden="true" /> Private network call
              </span>
            )}
            {lastSyncedAt && <span className="sm:ml-auto">GCP synced <RelativeTime value={lastSyncedAt} /></span>}
          </div>
          <div className="resource-map-body">
            <div className="resource-map-scroll" tabIndex={0} role="region" aria-label="Resource topology">
              <div className="resource-map-chart" style={{ height }}>
                <div className="resource-map-lane resource-map-workload"><span>Workloads</span><span>{workloads.length}</span></div>
                <div className="resource-map-lane resource-map-data"><span>Data &amp; Secrets</span><span>{data.length}</span></div>
                {workloads.length === 0 && <p className="resource-map-lane-empty resource-map-workload">No workloads in view</p>}
                {data.length === 0 && <p className="resource-map-lane-empty resource-map-data">No data resources in view</p>}
                <svg width="100%" height={height} viewBox={`0 0 1000 ${height}`} preserveAspectRatio="none" aria-hidden="true" className="resource-map-edges">
                  <defs>
                    <marker id={`${id}-arrow`} markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
                      <path d="M 0 0 L 6 3 L 0 6 z" fill="context-stroke" />
                    </marker>
                  </defs>
                  {connections.map(connection => {
                    const highlighted = connection.from === selected.key || connection.to === selected.key;
                    const d = edgePath(nodes.get(connection.from)!, nodes.get(connection.to)!, positions);
                    return (
                      <g key={JSON.stringify([connection.from, connection.to, connection.label])}>
                        <path
                          className="resource-map-line"
                          data-selected={highlighted || undefined}
                          data-observed={connection.evidence === 'GCP discovery' || undefined}
                          data-private={connection.privateNetwork || undefined}
                          style={connection.privateNetwork ? { strokeDasharray: '6 2 2 2' } : undefined}
                          d={d}
                          markerEnd={`url(#${id}-arrow)`}
                        />
                        {highlighted && (
                          <path key={selected.key} className="resource-map-trace" d={d} pathLength={100} />
                        )}
                      </g>
                    );
                  })}
                </svg>
                {[...workloads, ...data].map(node => (
                  <GraphNode key={node.key} id={nodeId(node.key)} node={node} top={positions.get(node.key)!} selected={selected.key === node.key}
                    related={neighbors.has(node.key)} onSelect={() => setSelectedKey(node.key)} />
                ))}
              </div>
            </div>
            <ResourceDetails node={selected} connections={selectedConnections} nodes={nodes} onSelect={selectFromDetails}
              environment={environment} environmentId={environmentId} environmentNames={environmentNames} />
          </div>
        </div>
      )}
      {selected && (
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
          Lines show known configuration links. Select a resource to see what each link represents.
        </p>
      )}
      <SystemResourcesGroup resources={map.system ?? []} environmentId={environmentId} className="mt-6" claim={claim} />
    </section>
  );
}

export function ResourceMapTab({ disconnected = false }: { disconnected?: boolean }) {
  const {
    target, environment, environments, contextEnvParam, external, changes, ready, lastSyncedAt, syncing, sync, operations,
    refreshInventory,
  } = useWorkspace();
  // Project-wide: every Environment's managed resources, filtered in the view (default "All environments").
  const project = useProjectResources();
  const managed = project.managed;
  const liveDatabaseStates = project.liveDatabaseStates;
  const map = useMemo(() => {
    const built = buildResourceMap({
      managed, external, changes, environmentId: null, targetId: target.id,
      projectId: target.projectId, region: target.defaultRegion,
    });
    // Same canonical status as the Resources tab row: live Cloud SQL state, lifecycle Operations, valueless Secret.
    return {
      ...built,
      nodes: built.nodes.map(node => {
        if (!node.resource) return node;
        const statusInfo = resourceDisplayStatus(node.resource, operations ?? [], liveDatabaseStates ?? {});
        return { ...node, status: statusInfo.label, tone: statusInfo.tone, statusInfo };
      }),
    };
  }, [changes, external, liveDatabaseStates, managed, operations, target.defaultRegion, target.id, target.projectId]);

  const failedIds = useMemo(
    () => new Set(project.failedEnvironments.map(item => item.environmentId)),
    [project.failedEnvironments],
  );

  if (project.error) {
    return (
      <section aria-label="Resource map">
        <DetailErrorState
          title="Couldn't load the resource list"
          cause={project.error}
          onRetry={project.retry}
          retrying={project.retrying}
        />
      </section>
    );
  }

  return (
    <>
      {project.failedEnvironments.length > 0 && (
        <div className="mb-4 grid gap-2" data-testid="map-environment-errors">
          {project.failedEnvironments.map(item => (
            <DetailErrorState
              key={item.environmentId}
              title={`Couldn't load resources in ${item.name}`}
              cause={`${item.error} The other environments are shown below.`}
              action={{
                label: item.retrying ? `Retrying ${item.name}…` : `Retry ${item.name}`,
                onSelect: () => project.retryEnvironment(item.environmentId),
                busy: item.retrying,
              }}
            />
          ))}
        </div>
      )}
      <ResourceMap map={map} environment={environment.name} environmentId={contextEnvParam ?? environment.id} ready={ready && project.ready}
        lastSyncedAt={lastSyncedAt} environments={environments} failedEnvironmentIds={failedIds}
        syncing={syncing} onSync={disconnected ? undefined : () => void sync()}
        claim={{ environments: environments ?? [environment], disconnected, onSettled: () => void refreshInventory() }} />
    </>
  );
}

