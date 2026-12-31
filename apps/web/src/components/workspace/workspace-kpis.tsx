'use client';

/** The project summary strip (services, jobs, data, last sync). Shown on the Overview. */
import type { ReactNode } from 'react';
import { Boxes, Database, Play, RefreshCw } from 'lucide-react';
import { cn } from 'cn';
import { RelativeTime } from '@/components/relative-time';
import type { OperationRecord } from '@soldeck/core';
import { ORIGIN_LABELS, ORIGIN_SHORT_LABELS, VERBS } from '@/lib/ui-labels';
import type { ResourceKind, WorkspaceResource } from './model';
import { resourceDisplayStatus } from './resource-status';
import { useWorkspace, type LiveDatabaseState } from './workspace-context';

function countBy(
  resources: readonly WorkspaceResource[],
  kind: ResourceKind,
  operations: readonly OperationRecord[],
  liveDatabaseStates: Readonly<Record<string, LiveDatabaseState>>,
) {
  const matching = resources.filter(resource => resource.kind === kind);
  const states = matching.map(resource => resourceDisplayStatus(resource, operations, liveDatabaseStates).state);
  return {
    total: matching.length,
    managed: matching.filter(resource => resource.origin === 'managed').length,
    external: matching.filter(resource => resource.origin === 'external').length,
    failing: states.filter(state => state === 'failed').length,
    needsValue: states.filter(state => state === 'needs_value').length,
  };
}

function originSplit(count: { total: number; managed: number; external: number }) {
  if (count.total === 0) return 'None yet';
  return [
    count.managed > 0 && (
      <span key="managed" title={ORIGIN_LABELS.managed}>{count.managed} {ORIGIN_SHORT_LABELS.managed}</span>
    ),
    count.external > 0 && (
      <span key="external" title={ORIGIN_LABELS.external}>{count.external} {ORIGIN_SHORT_LABELS.external}</span>
    ),
  ].filter(Boolean).flatMap((part, index) => index === 0 ? [part] : [<span key={`sep-${index}`} aria-hidden="true">·</span>, part]);
}

function plural(count: number, noun: string) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function Kpi({ label, icon, value, detail, alert, onClick, loading }: {
  label: string; icon: ReactNode; value: ReactNode; detail: ReactNode; alert?: string; onClick?: () => void; loading?: boolean;
}) {
  const body = (
    <>
      <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">{icon}{label}</span>
      <span className="mt-1.5 block text-[1.375rem] font-semibold leading-none tracking-tight tabular-nums text-foreground">
        {loading ? <span className="inline-block h-5 w-8 animate-pulse rounded-md bg-muted align-middle" aria-label="Loading" /> : value}
      </span>
      <span className="mt-1.5 flex min-h-4 flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
        {loading ? <span className="inline-block h-3 w-20 animate-pulse rounded bg-muted" /> : detail}
        {!loading && alert && <span className="font-medium text-destructive">{alert}</span>}
      </span>
    </>
  );
  const className = 'block min-w-0 bg-card px-4 py-3.5 text-left';
  if (!onClick) return <div className={className}>{body}</div>;
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(className, 'transition-colors hover:bg-muted/50 focus-visible:relative focus-visible:z-10 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring')}
    >
      {body}
    </button>
  );
}

export function WorkspaceKpis({ className }: { className?: string }) {
  const { resources, external, operations, liveDatabaseStates, lastSyncedAt, ready, inventoryReady, inventoryError, syncing, openResources } = useWorkspace();
  // Counts include existing GCP resources linked to this environment, which arrive with the inventory.
  const countsLoading = !ready || inventoryReady === false;
  const ops = operations ?? [];
  const liveDbs = liveDatabaseStates ?? {};

  const services = countBy(resources, 'service', ops, liveDbs);
  const jobs = countBy(resources, 'job', ops, liveDbs);
  const databases = countBy(resources, 'database', ops, liveDbs);
  const secrets = countBy(resources, 'secret', ops, liveDbs);
  const buckets = countBy(resources, 'bucket', ops, liveDbs);
  const topics = countBy(resources, 'topic', ops, liveDbs);
  const alerts = countBy(resources, 'alert', ops, liveDbs);
  const dataTotal = databases.total + secrets.total + buckets.total + topics.total + alerts.total;
  const dataFailing = databases.failing + secrets.failing + buckets.failing + topics.failing + alerts.failing;

  return (
    <div
      className={cn('grid grid-cols-2 gap-px overflow-hidden rounded-2xl border border-border bg-border lg:grid-cols-4', className)}
      aria-label="Project summary"
    >
      <Kpi
        label="Services"
        icon={<Boxes size={13} aria-hidden="true" />}
        value={services.total}
        detail={originSplit(services)}
        alert={services.failing > 0 ? `${services.failing} failing` : undefined}
        loading={countsLoading}
        onClick={() => openResources('service')}
      />
      <Kpi
        label="Jobs"
        icon={<Play size={13} aria-hidden="true" />}
        value={jobs.total}
        detail={originSplit(jobs)}
        alert={jobs.failing > 0 ? `${jobs.failing} failing` : undefined}
        loading={countsLoading}
        onClick={() => openResources('job')}
      />
      <Kpi
        label="Data & Secrets"
        icon={<Database size={13} aria-hidden="true" />}
        value={dataTotal}
        detail={dataTotal === 0
          ? 'None yet'
          : [
            databases.total > 0 && plural(databases.total, 'database'),
            secrets.total > 0 && (secrets.needsValue > 0
              ? `${plural(secrets.total, 'secret')} (${secrets.needsValue} ${secrets.needsValue === 1 ? 'needs' : 'need'} a value)`
              : plural(secrets.total, 'secret')),
            buckets.total > 0 && plural(buckets.total, 'bucket'),
            topics.total > 0 && plural(topics.total, 'topic'),
            alerts.total > 0 && plural(alerts.total, 'alert'),
          ].filter(Boolean).join(' · ')}
        alert={dataFailing > 0 ? `${dataFailing} failing` : undefined}
        loading={countsLoading}
        onClick={() => openResources('data')}
      />
      <Kpi
        label="Last synced"
        icon={<RefreshCw size={13} className={cn(syncing && 'animate-spin')} aria-hidden="true" />}
        value={syncing
          ? VERBS.syncing
          : lastSyncedAt
            ? <RelativeTime value={lastSyncedAt} />
            : inventoryError ? 'Unknown' : 'Never'}
        detail={lastSyncedAt || external.length > 0
          // Discovery is project-wide: this counts every resource the last sync found in the GCP project,
          // including ones that belong to no environment (listed on the project Map).
          ? `${plural(external.length, 'resource')} found in the GCP project`
          : inventoryError
            ? 'Could not load the last sync'
            : 'Sync to find existing GCP resources'}
        // Until the inventory has loaded we do not know whether a sync ever happened.
        loading={!syncing && !inventoryReady && !lastSyncedAt}
      />
    </div>
  );
}
