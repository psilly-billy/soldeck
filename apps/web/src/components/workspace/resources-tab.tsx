'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { ArrowRight } from 'lucide-react';
import { cn } from 'cn';
import { ORIGIN_LABELS } from '@/lib/ui-labels';
import { projectHref, type ResourceKindFilter } from '@/lib/workspace-urls';
import { RESOURCE_KINDS, isManageableKind, type ResourceKind } from './model';
import { KindIcon } from './primitives';
import { splitSystemResources } from './system-resources';
import { EnvironmentEmptyState, ResourceSection, ResourceToolbar, SyncLink, type OriginFilter } from './resource-list';
import { useWorkspace } from './workspace-context';
import { DeletedDatabaseBackups } from './deleted-database-backups';
import { InventoryCoverageNotice } from './inventory-coverage-notice';
import { BlueprintSetupStatusList } from './blueprint-setup-status';

const ALL_KINDS: readonly ResourceKind[] = ['service', 'job', 'database', 'bucket', 'secret', 'topic', 'alert', 'schedule'];
const WORKLOAD_KINDS: readonly ResourceKind[] = ['service', 'job'];
const DATA_KINDS: readonly ResourceKind[] = ['database', 'bucket', 'secret', 'topic', 'alert'];

const TOOLBAR_THRESHOLD = 5;

type KindChipValue = 'all' | ResourceKind;

const KIND_CHIPS: readonly { value: KindChipValue; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'service', label: RESOURCE_KINDS.service.plural },
  { value: 'job', label: RESOURCE_KINDS.job.plural },
  { value: 'database', label: RESOURCE_KINDS.database.plural },
  { value: 'bucket', label: RESOURCE_KINDS.bucket.plural },
  { value: 'secret', label: RESOURCE_KINDS.secret.plural },
  { value: 'topic', label: RESOURCE_KINDS.topic.plural },
  { value: 'alert', label: RESOURCE_KINDS.alert.plural },
  // Shown only when the environment has one (see `visibleChips`): Soldeck does not create schedules as resources.
  { value: 'schedule', label: RESOURCE_KINDS.schedule.plural },
];

export function kindsForFilter(filter: ResourceKindFilter | ResourceKind): readonly ResourceKind[] {
  if (filter === 'all') return ALL_KINDS;
  if (filter === 'workloads') return WORKLOAD_KINDS;
  if (filter === 'data') return DATA_KINDS;
  return [filter];
}

export function isKindChipSelected(chip: KindChipValue, filter: ResourceKindFilter | ResourceKind): boolean {
  if (chip === 'all') return filter === 'all';
  if (filter === 'workloads') return WORKLOAD_KINDS.includes(chip);
  if (filter === 'data') return DATA_KINDS.includes(chip);
  return filter === chip;
}

export function parseOriginFilter(raw: string | null | undefined): OriginFilter {
  if (raw === 'managed' || raw === 'external') return raw;
  return 'all';
}

/**
 * Merged Resources tab: Services, Jobs, Databases, Buckets, and Secrets in one list,
 * with always-visible kind filter chips and the shared search/origin toolbar.
 */
export function ResourcesTab() {
  const workspace = useWorkspace();
  const { target, environment, resources, ready, inventoryReady, locked, lockReason, openForm, askRemove, notify } = workspace;
  // Linked existing GCP resources arrive with the inventory: until both have loaded, "none" is unknown.
  const loaded = ready && inventoryReady !== false;
  // Same count as the Map's "Not in any environment": Soldeck's own resources are set aside there.
  const unassignedResources = splitSystemResources(workspace.unassignedResources ?? []).ordinary;
  const resourceKind: ResourceKindFilter = workspace.resourceKind ?? 'all';
  const setResourceKind = workspace.setResourceKind;

  const [query, setQuery] = useState('');
  const [origin, setOrigin] = useState<OriginFilter>('all');
  const deepLinkHandledRef = useRef(false);

  // Read initial `?origin=external|managed` filter from the URL once on mount.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    const fromUrl = parseOriginFilter(url.searchParams.get('origin'));
    if (fromUrl !== 'all') setOrigin(fromUrl);
  }, []);

  const updateOrigin = useCallback((next: OriginFilter) => {
    setOrigin(next);
    if (typeof window === 'undefined' || !window.history?.replaceState) return;
    try {
      const url = new URL(window.location.href);
      if (next === 'all') url.searchParams.delete('origin');
      else url.searchParams.set('origin', next);
      window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    } catch {
      // Ignore synthetic test URLs that cannot be updated via replaceState.
    }
  }, []);

  // Handle `?resource=<id>&action=edit|delete` deep links from resource detail Settings tabs.
  useEffect(() => {
    if (deepLinkHandledRef.current || !ready || typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    const resourceId = url.searchParams.get('resource');
    const action = url.searchParams.get('action');
    if (!resourceId || (action !== 'edit' && action !== 'delete')) {
      deepLinkHandledRef.current = true;
      return;
    }
    deepLinkHandledRef.current = true;

    url.searchParams.delete('resource');
    url.searchParams.delete('action');
    try {
      window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    } catch {
      // Ignore synthetic test URLs that cannot be updated via replaceState.
    }

    const targetResource = resources.find(item => item.id === resourceId);
    if (!targetResource) return;

    const kindLabel = RESOURCE_KINDS[targetResource.kind].label;
    const canEdit = targetResource.origin === 'managed' && !targetResource.adopted;
    // A resource Soldeck did not create can be deleted (not edited): its dialog asks first.
    if (action === 'delete' && targetResource.origin !== 'managed') {
      askRemove(targetResource);
      return;
    }
    if (!canEdit) {
      notify({
        tone: 'info',
        title: `Cannot ${action} ${targetResource.name}`,
        description: targetResource.adopted
          ? `Adopted ${kindLabel}s cannot be edited or deleted structurally.`
          : `Only Managed ${kindLabel}s can be edited in Soldeck.`,
      });
      return;
    }

    const structuralReason = targetResource.busy
      ? `A change to this ${kindLabel} is in progress.`
      : locked ? (lockReason ?? 'Changes are paused.') : null;
    if (structuralReason !== null) {
      notify({
        tone: 'info',
        title: `Cannot ${action} ${targetResource.name}`,
        description: structuralReason,
      });
      return;
    }

    if (action === 'edit') openForm(targetResource.kind, targetResource);
    else askRemove(targetResource);
  }, [askRemove, lockReason, locked, notify, openForm, ready, resources]);

  const kindCounts = useMemo<Record<KindChipValue, number>>(() => {
    const counts: Record<KindChipValue, number> = {
      all: resources.length,
      service: 0,
      job: 0,
      database: 0,
      bucket: 0,
      secret: 0,
      topic: 0,
      alert: 0,
      schedule: 0,
    };
    for (const resource of resources) {
      counts[resource.kind] += 1;
    }
    return counts;
  }, [resources]);

  // A kind Soldeck cannot create gets a chip only when there is something to show for it.
  const visibleChips = KIND_CHIPS.filter(chip => chip.value === 'all' || isManageableKind(chip.value) ||
    kindCounts[chip.value] > 0 || resourceKind === chip.value);

  const visibleKinds = useMemo(() => kindsForFilter(resourceKind), [resourceKind]);
  const inSelection = useMemo(
    () => resources.filter(resource => visibleKinds.includes(resource.kind)),
    [resources, visibleKinds],
  );

  // Kind chips are always visible; search and origin filters appear above the 5-resource threshold
  // or whenever an origin/search filter is active (for example via `?origin=external`).
  const showToolbar = resources.length > TOOLBAR_THRESHOLD || origin !== 'all' || query !== '';
  const needle = showToolbar ? query.trim().toLowerCase() : '';
  const activeOrigin = origin;
  const filtering = needle !== '' || activeOrigin !== 'all';

  const named = needle
    ? inSelection.filter(resource => resource.name.toLowerCase().includes(needle))
    : inSelection;
  const visible = activeOrigin === 'all'
    ? named
    : named.filter(resource => resource.origin === activeOrigin);

  const originCounts: Record<OriginFilter, number> = {
    all: named.length,
    managed: named.filter(resource => resource.origin === 'managed').length,
    external: named.filter(resource => resource.origin === 'external').length,
  };

  // Under "All" only kinds that have rows get a section; a selected kind chip always shows its kind.
  const kindFiltered = resourceKind !== 'all';
  const sectionKinds = !loaded || kindFiltered
    ? visibleKinds
    : visibleKinds.filter(kind => inSelection.some(resource => resource.kind === kind));
  const environmentEmpty = loaded && resources.length === 0 && !kindFiltered;

  return (
    <div className="grid gap-5">
      <div className="grid gap-3">
        <div
          role="group"
          aria-label="Filter by resource kind"
          className="flex flex-wrap items-center gap-1.5"
        >
          {visibleChips.map(chip => {
            const selected = isKindChipSelected(chip.value, resourceKind);
            return (
              <button
                key={chip.value}
                type="button"
                aria-pressed={selected}
                onClick={() => setResourceKind?.(chip.value as ResourceKindFilter)}
                className={cn(
                  'inline-flex h-8 items-center gap-1.5 rounded-xl border px-3 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring',
                  selected
                    ? 'border-primary/40 bg-primary/[0.08] text-foreground shadow-xs'
                    : 'border-border bg-card text-muted-foreground hover:bg-muted/50 hover:text-foreground',
                )}
              >
                {chip.value !== 'all' && (
                  <KindIcon
                    kind={chip.value}
                    size={13}
                    className={selected ? 'text-primary' : 'text-muted-foreground'}
                  />
                )}
                <span>{chip.label}</span>
                <span
                  className={cn(
                    'rounded-md px-1.5 py-0.5 font-mono text-[11px] leading-none tabular-nums',
                    selected ? 'bg-primary/15 text-foreground' : 'bg-muted text-muted-foreground',
                  )}
                >
                  {kindCounts[chip.value]}
                </span>
              </button>
            );
          })}
        </div>

        {showToolbar && (
          <ResourceToolbar
            query={query}
            onQueryChange={setQuery}
            origin={origin}
            onOriginChange={updateOrigin}
            counts={originCounts}
            onClear={filtering ? () => { setQuery(''); updateOrigin('all'); } : undefined}
          />
        )}
      </div>

      {unassignedResources.length > 0 && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border bg-muted/30 px-4 py-2.5 text-xs text-muted-foreground sm:px-5"
          data-unassigned-link=""
        >
          <span>
            Existing GCP resources that do not belong to an environment are listed at the project level.
          </span>
          <Link
            href={projectHref(target.id, { tab: 'map', view: 'unassigned', env: environment.id })}
            className="inline-flex items-center gap-1 font-medium text-foreground underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            {unassignedResources.length} project {unassignedResources.length === 1 ? 'resource' : 'resources'} not in any environment
            <ArrowRight className="size-3.5" aria-hidden="true" />
          </Link>
        </div>
      )}

      <InventoryCoverageNotice kinds={visibleKinds} />

      {/* A Blueprint launch whose database setup has not finished: what happens next, and "Try setup again". */}
      <BlueprintSetupStatusList environmentId={environment.id}
        refreshKey={(workspace.changes ?? []).map(change => `${change.id}:${change.status}`).join(',')} />

      {environmentEmpty ? (
        <EnvironmentEmptyState />
      ) : (
        <div className="grid gap-8">
          {sectionKinds.map(kind => (
            <ResourceSection
              key={kind}
              kind={kind}
              all={inSelection.filter(resource => resource.kind === kind)}
              visible={visible.filter(resource => resource.kind === kind)}
              filtering={filtering}
              loading={!loaded && inSelection.every(resource => resource.kind !== kind)}
            />
          ))}
        </div>
      )}

      {/* Kept backups belong to the project, so they show under Databases in every environment. */}
      {(resourceKind === 'database' || resourceKind === 'all') && (
        <DeletedDatabaseBackups targetId={target.id} hideWhenEmpty={resourceKind === 'all'} />
      )}

      {loaded && !environmentEmpty && sectionKinds.length < visibleKinds.length && (
        <p className="text-xs leading-relaxed text-muted-foreground">
          Existing GCP resources linked to this environment appear here as “{ORIGIN_LABELS.external}”; unassigned project resources live on the project Map.{' '}
          <SyncLink />
        </p>
      )}
    </div>
  );
}
