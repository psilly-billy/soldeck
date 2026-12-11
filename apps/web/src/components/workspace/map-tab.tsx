'use client';

/**
 * Map tab: one place for how the project fits together and what changed in it.
 * - Diagram: the architecture diagram of the GCP project.
 * - List: the resources this environment uses and how they connect.
 * - Outside changes: changes detected outside Soldeck (the drift review), with the open count on
 *   the toggle. Its URL value is `view=changes`; the old `view=attention` still opens it.
 *
 * The view lives in the URL (`?tab=map&view=list`) through `useWorkspace().mapView`.
 */
import { useMemo, useState, type ReactNode } from 'react';
import { Boxes, List, Network, RefreshCw, Search, TriangleAlert, X } from 'lucide-react';
import { cn } from 'cn';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { VERBS } from '@/lib/ui-labels';
import { DriftReviewTab } from './drift-review-tab';
import { RESOURCE_KINDS, type ResourceKind } from './model';
import { openDriftBadge, useOpenDrift } from './open-drift-context';
import { EmptyState, KindIcon, Panel, SectionHeader } from './primitives';
import { ProjectArchitectureMap } from './project-architecture-map';
import { ResourceRow } from './resource-list';
import { ResourceMapTab } from './resource-map-tab';
import { resourcesChangedSince, StaleScanNotice } from './scan-staleness';
import { splitSystemResources, SystemResourcesGroup } from './system-resources';
import { useWorkspace, type MapView } from './workspace-context';
import { InventoryCoverageNotice } from './inventory-coverage-notice';

const VIEWS: readonly { id: MapView; label: string; icon: ReactNode }[] = [
  { id: 'diagram', label: 'Diagram', icon: <Network size={14} aria-hidden="true" /> },
  { id: 'list', label: 'List', icon: <List size={14} aria-hidden="true" /> },
  { id: 'unassigned', label: 'Not in any environment', icon: <Boxes size={14} aria-hidden="true" /> },
  { id: 'changes', label: 'Outside changes', icon: <TriangleAlert size={14} aria-hidden="true" /> },
];

const UNASSIGNED_KINDS: readonly ResourceKind[] = ['service', 'job', 'database', 'bucket', 'secret', 'schedule'];

/** Count badge for tab triggers and toggles. */
export function CountBadge({ value, tone = 'warning', label }: { value: string; tone?: 'warning' | 'muted'; label: string }) {
  return (
    <span
      className={cn(
        'rounded-md px-1.5 py-0.5 font-mono text-[11px] font-medium leading-none tabular-nums',
        tone === 'warning' ? 'bg-warning/15 text-warning' : 'bg-muted text-muted-foreground',
      )}
    >
      {value}
      <span className="sr-only"> {label}</span>
    </span>
  );
}

/** Open changes detected outside Soldeck, as a badge on the workspace's Map tab trigger. */
export function MapTabBadge() {
  const badge = openDriftBadge(useOpenDrift());
  return badge ? <CountBadge value={badge} label="open changes detected outside Soldeck" /> : null;
}

function MapViewToggle() {
  const { mapView, setMapView, unassignedResources } = useWorkspace();
  const badge = openDriftBadge(useOpenDrift());
  const unassignedCount = splitSystemResources(unassignedResources ?? []).ordinary.length;
  return (
    <div
      role="group"
      aria-label="Map view"
      className="inline-flex w-fit flex-wrap items-center gap-1 rounded-xl border border-border bg-muted/40 p-1"
    >
      {VIEWS.map(view => {
        const active = mapView === view.id;
        return (
          <button
            key={view.id}
            type="button"
            aria-pressed={active}
            onClick={() => setMapView(view.id)}
            className={cn(
              'inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors',
              'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring',
              active ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {view.icon}
            {view.label}
            {view.id === 'unassigned' && unassignedCount > 0 && (
              <CountBadge value={String(unassignedCount)} tone="muted" label="project resources not in any environment" />
            )}
            {view.id === 'changes' && badge && <CountBadge value={badge} label="open changes detected outside Soldeck" />}
          </button>
        );
      })}
    </div>
  );
}

function UnassignedResourcesView({ disconnected }: { disconnected: boolean }) {
  const {
    target, environment, environments, contextEnvParam, unassignedResources, inventoryReady, syncing, sync, refreshInventory,
  } = useWorkspace();
  // Soldeck's own resources (state bucket, GitHub source bucket…) get their own group, never "Existing in GCP".
  const { ordinary: items, system } = useMemo(() => splitSystemResources(unassignedResources ?? []), [unassignedResources]);
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const visible = useMemo(
    () => (needle ? items.filter(resource => resource.name.toLowerCase().includes(needle)) : items),
    [items, needle],
  );
  const presentKinds = UNASSIGNED_KINDS.filter(kind => visible.some(resource => resource.kind === kind));

  return (
    <section className="grid min-w-0 gap-5" aria-label="Not in any environment">
      <SectionHeader
        title="Not in any environment"
        count={items.length}
        icon={<Boxes size={15} className="text-muted-foreground" aria-hidden="true" />}
        description={`Resources discovered in ${target.projectId} that are not managed by Soldeck or linked to an environment.`}
      />

      <InventoryCoverageNotice />

      {items.length > 5 && (
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-64">
            <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
            <Input
              type="search"
              value={query}
              onChange={event => setQuery(event.target.value)}
              placeholder="Filter by name"
              aria-label="Filter unassigned project resources by name"
              autoComplete="off"
              spellCheck={false}
              className="pl-8 text-[13px] md:text-[13px] [&::-webkit-search-cancel-button]:appearance-none"
            />
          </div>
          {needle && (
            <Button type="button" variant="ghost" size="sm" className="text-muted-foreground" onClick={() => setQuery('')}>
              <X className="size-3.5" aria-hidden="true" />
              Clear filter
            </Button>
          )}
        </div>
      )}

      {items.length === 0 && system.length > 0 ? (
        <p className="rounded-2xl border border-dashed border-border px-4 py-3 text-[13px] text-muted-foreground sm:px-5">
          Every other discovered resource in this GCP project is managed by Soldeck or linked to an environment.
        </p>
      ) : items.length === 0 ? (
        <EmptyState
          icon={<Boxes size={18} aria-hidden="true" />}
          title={inventoryReady ? 'No unassigned project resources' : 'Loading project resources…'}
          description={inventoryReady
            ? 'Every discovered resource in this GCP project is either managed by Soldeck or linked to an environment.'
            : undefined}
          action={inventoryReady && !disconnected ? (
            <Button type="button" variant="outline" size="sm" disabled={syncing} onClick={() => void sync()}>
              <RefreshCw className={cn('size-3.5', syncing && 'animate-spin')} aria-hidden="true" />
              {syncing ? VERBS.syncing : VERBS.sync}
            </Button>
          ) : undefined}
        />
      ) : visible.length === 0 ? (
        <p className="rounded-2xl border border-dashed border-border px-4 py-3 text-[13px] text-muted-foreground sm:px-5">
          No unassigned project resources match this filter.
        </p>
      ) : (
        <div className="grid gap-6">
          {presentKinds.map(kind => {
            const kindRows = visible.filter(resource => resource.kind === kind);
            return (
              <section key={kind} className="grid gap-2.5" aria-label={RESOURCE_KINDS[kind].plural}>
                <SectionHeader
                  title={RESOURCE_KINDS[kind].plural}
                  count={kindRows.length}
                  icon={<KindIcon kind={kind} className="text-muted-foreground" />}
                />
                <Panel className="@container overflow-hidden">
                  <ul className="divide-y divide-border">
                    {kindRows.map(resource => (
                      <ResourceRow key={resource.key} resource={resource} />
                    ))}
                  </ul>
                </Panel>
              </section>
            );
          })}
        </div>
      )}

      <SystemResourcesGroup resources={system} environmentId={contextEnvParam ?? environment.id}
        claim={{ environments: environments ?? [environment], disconnected, onSettled: () => void refreshInventory() }} />
    </section>
  );
}

function DiagramView({ disconnected }: { disconnected: boolean }) {
  const {
    target, environment, contextEnvParam, architecture, allResources, resources, operations, liveDatabaseStates,
    inventoryReady, inventoryError, syncing, sync, refreshInventory, setMapView,
    architectureReady = true, architectureError = '',
  } = useWorkspace();
  const drift = useOpenDrift() ?? undefined;
  return (
    <ProjectArchitectureMap
      architecture={architecture}
      projectId={target.projectId}
      targetId={target.id}
      environmentId={contextEnvParam ?? environment.id}
      resources={allResources ?? resources}
      operations={operations}
      liveDatabaseStates={liveDatabaseStates}
      drift={drift}
      ready={inventoryReady && architectureReady}
      loadError={inventoryError || architectureError}
      syncing={syncing}
      onSync={disconnected ? undefined : () => void sync()}
      showSyncButton={false}
      onRetry={() => void refreshInventory()}
      onOpenAttention={() => setMapView('changes')}
    />
  );
}

export function MapTab({ disconnected = false }: { disconnected?: boolean }) {
  const { mapView, lastSyncedAt, changes, syncing, sync } = useWorkspace();
  return (
    <div className="grid min-w-0 gap-4">
      <MapViewToggle />
      {mapView !== 'changes' && (
        <StaleScanNotice
          count={resourcesChangedSince(lastSyncedAt, changes ?? [])}
          snapshot="sync"
          actionLabel={VERBS.sync}
          busyLabel={VERBS.syncing}
          busy={syncing}
          disabled={disconnected}
          onAction={() => void sync()}
        />
      )}
      {mapView === 'changes'
        ? <DriftReviewTab disconnected={disconnected} />
        : mapView === 'unassigned'
          ? <UnassignedResourcesView disconnected={disconnected} />
          : mapView === 'list'
            ? <ResourceMapTab disconnected={disconnected} />
            : <DiagramView disconnected={disconnected} />}
    </div>
  );
}
