'use client';

import { useState } from 'react';
import type { ObservedDatabaseOverview } from '@soldeck/core';
import { Sensitive } from '@/components/sensitive';
import { RelativeTime } from '@/components/relative-time';
import { Button } from '@/components/ui/button';
import { humanizeStatus, toneForStatus, type WorkspaceResource } from './model';
import { InlineAlert, StatusBadge, StatusPill } from './primitives';
import { statusFromCloudSqlState } from './resource-status';
import { specList } from './resource-list';
import { BoundWorkloadsFact } from './bound-workloads';
import { type InstanceDetails, type QueueOperation, Section } from './database-panel-parts';
import { databaseInstanceFacts, formatDuration, formatOpType } from './database-instance-model';

/**
 * Instance lifecycle controls. Each one asks for an inline confirmation first: Stop, Restart and
 * Fail over disconnect clients (destructive), and Start resumes billing for the instance.
 */
const instanceActions = [
  {
    type: 'db_start', label: 'Start', destructive: false,
    warning: (name: string) => `Starting ${name} resumes billing for the instance: compute charges resume while it runs.`,
  },
  { type: 'db_stop', label: 'Stop', destructive: true, warning: () => 'Stopping this instance disconnects clients until it starts again.' },
  { type: 'db_restart', label: 'Restart', destructive: true, warning: () => 'Restarting temporarily disconnects clients.' },
  {
    type: 'db_failover', label: 'Fail over', destructive: true,
    warning: () => 'Failover moves the primary to the standby zone and temporarily disconnects clients.',
  },
] as const;

/**
 * The one instance overview of a database: runtime state, facts, the Start / Stop / Restart /
 * Fail over controls, bound workloads, and recent Cloud SQL operations. Lives on the Overview tab
 * of the database page; the Connect tab only explains how to connect.
 */
export function DatabaseInstanceOverview({ resource, details, observed, queue, busy }: {
  resource: WorkspaceResource;
  /** Cloud SQL Admin API read. `null` while it loads or after it failed. */
  details: InstanceDetails | null;
  /** Observation read: backup window, deletion protection, recent operations. */
  observed?: ObservedDatabaseOverview;
  queue: QueueOperation;
  busy: boolean;
}) {
  const [pending, setPending] = useState<typeof instanceActions[number] | null>(null);
  const state = details?.state ?? observed?.state;
  const activationPolicy = details?.activationPolicy ?? observed?.activationPolicy;
  const canChangeState = details?.state === 'RUNNABLE';
  const runnable = state === 'RUNNABLE';
  const stopped = runnable && activationPolicy === 'NEVER';
  const actionDisabled = (type: typeof instanceActions[number]['type']) =>
    !details || busy || !canChangeState || (type === 'db_start' ? !stopped : stopped) ||
    (type === 'db_failover' && details.availabilityType !== 'REGIONAL');
  const info = databaseInstanceFacts(details, observed);
  // Storage that grows on its own with no limit: said here, because Soldeck keeps it until someone sets one.
  const unlimitedGrowth = (details ? details.diskAutoresize : observed?.diskAutoresize) === true
    && (details ? details.diskAutoresizeLimitGb : observed?.diskAutoresizeLimitGb) === 0;
  const bound = specList(resource.managed?.spec?.boundWorkloads);
  const recentOperations = observed?.recentOperations ?? [];
  const activePending = pending && !actionDisabled(pending.type) ? pending : null;
  return <>
    <Section title="Instance" status={
      <div className="flex flex-wrap items-center gap-1.5">
        {details?.readOnly && <StatusPill tone="neutral">Read-only replica</StatusPill>}
        {state && <StatusBadge status={statusFromCloudSqlState({ state, activationPolicy, provisioned: true })} />}
      </div>
    }>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
        {info.map(([label, value]) => {
          const sensitiveWhat = label === 'Private IP' && value !== 'None'
            ? 'private IP address'
            : label === 'Public IP' && value !== 'Disabled'
              ? 'public IP address'
              : label === 'Connection name'
                ? 'connection name'
                : null;
          return (
            <div key={label} className="min-w-0">
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="break-all font-mono text-xs">
                {sensitiveWhat ? <Sensitive value={value} what={sensitiveWhat} className="break-all" /> : value}
              </dd>
            </div>
          );
        })}
      </dl>
      {unlimitedGrowth && (
        <p className="text-xs leading-relaxed text-warning" data-testid="unlimited-storage-growth">
          Storage on this database increases on its own with no limit, and Cloud SQL storage can never be made smaller.
          {resource.managed
            ? ' Soldeck keeps it this way until you set a storage growth limit in the database settings; new databases get a limit by default.'
            : ' Set a storage growth limit in Google Cloud to cap it.'}
        </p>
      )}
      {bound.length > 0 && <BoundWorkloadsFact resource={resource} />}
      {details && (
        <div className="flex flex-wrap gap-2 border-t border-border pt-3">
          {instanceActions.map(action => <Button key={action.type} type="button" size="sm" variant="outline"
            disabled={actionDisabled(action.type)}
            onClick={() => setPending(action)}
          >{action.label}</Button>)}
        </div>
      )}
      {details && !canChangeState && (
        <p className="text-xs leading-relaxed text-muted-foreground">
          Cloud SQL is currently transitioning this instance ({humanizeStatus(details.state)}). Controls re-enable automatically once it is ready.
        </p>
      )}
      {activePending && <div className="grid gap-2">
        <InlineAlert tone={activePending.destructive ? 'warning' : 'info'}>{activePending.warning(resource.name)}</InlineAlert>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant={activePending.destructive ? 'destructive' : 'default'} disabled={busy || actionDisabled(activePending.type)} onClick={async () => {
            if (await queue(activePending.type)) setPending(null);
          }}>{activePending.label} instance</Button>
          <Button size="sm" variant="outline" onClick={() => setPending(null)}>Cancel</Button>
        </div>
      </div>}
    </Section>
    {recentOperations.length > 0 && (
      <Section title="Recent Cloud SQL operations" status={
        <span className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] font-medium leading-none tabular-nums text-muted-foreground">
          {recentOperations.length}
        </span>
      }>
        <ul className="divide-y divide-border">
          {recentOperations.map(op => {
            const duration = formatDuration(op.startedAt, op.endedAt);
            return (
              <li key={op.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-foreground">{formatOpType(op.operationType)}</p>
                  <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[11px] text-muted-foreground">
                    <RelativeTime value={op.startedAt} />
                    {duration && (
                      <>
                        <span aria-hidden="true" className="text-muted-foreground/50">·</span>
                        <span className="font-mono">{duration}</span>
                      </>
                    )}
                  </p>
                </div>
                <StatusPill tone={toneForStatus(op.status === 'done' ? 'succeeded' : op.status)}>
                  {op.status === 'done' ? 'Done' : humanizeStatus(op.status)}
                </StatusPill>
              </li>
            );
          })}
        </ul>
      </Section>
    )}
  </>;
}
