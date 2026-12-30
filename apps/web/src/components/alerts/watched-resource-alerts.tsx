'use client';

/**
 * Shows the Cloud Monitoring alerts watching a single service, job or database on its detail page,
 * with a shortcut to add a new alert pre-filled for that resource (gated on ALERT_PERMISSION).
 */
import { Bell, Pencil, Plus } from 'lucide-react';
import type { ManagedResource } from '@soldeck/core';
import { Button } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { useProjectAccess } from '@/components/project-access';
import { Panel } from '@/components/workspace/primitives';
import {
  ALERT_PERMISSION,
  alertSummary,
  alertsWatching,
  type AlertTargetType,
} from '../../../../../packages/core/src/alerts';

export function WatchedResourceAlertsPanel({
  targetType,
  targetName,
  managed,
  disconnected = false,
  locked = false,
  lockReason = null,
  onAddAlert,
  onEditAlert,
}: {
  targetType: AlertTargetType;
  targetName: string;
  managed: readonly ManagedResource[];
  disconnected?: boolean;
  locked?: boolean;
  lockReason?: string | null;
  onAddAlert?: () => void;
  onEditAlert?: (alertName: string) => void;
}) {
  const { gate } = useProjectAccess();
  const watching = alertsWatching(managed, targetType, targetName);
  const blockedReason = disconnected
    ? 'Reconnect this project to add or edit alerts.'
    : locked
      ? (lockReason ?? 'Changes are paused.')
      : gate(ALERT_PERMISSION);

  return (
    <Panel className="grid content-start gap-3 p-5" data-testid="watched-resource-alerts">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-1.5 text-sm font-semibold tracking-tight text-foreground">
          <Bell size={14} className="text-muted-foreground" aria-hidden="true" />
          Alerts
          {watching.length > 0 && (
            <span className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-muted-foreground">
              {watching.length}
            </span>
          )}
        </h2>
        {onAddAlert && (
          <GatedButton type="button" variant="outline" size="xs" reason={blockedReason} onClick={onAddAlert}>
            <Plus className="size-3.5" aria-hidden="true" />
            Add alert
          </GatedButton>
        )}
      </div>

      {watching.length === 0 ? (
        <p className="text-xs leading-relaxed text-muted-foreground">
          No alerts watch this {targetType} yet.
        </p>
      ) : (
        <ul className="grid gap-2">
          {watching.map(alert => (
            <li
              key={alert.name}
              className="flex flex-wrap items-start justify-between gap-2 rounded-xl border border-border bg-muted/25 px-3 py-2.5"
            >
              <div className="grid min-w-0 flex-1 gap-0.5">
                <span className="break-all font-mono text-xs font-semibold text-foreground">{alert.name}</span>
                <span className="text-xs leading-relaxed text-muted-foreground">{alertSummary(alert)}</span>
              </div>
              {onEditAlert && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={blockedReason !== null}
                  title={blockedReason ?? undefined}
                  aria-label={`Edit alert ${alert.name}`}
                  onClick={() => onEditAlert(alert.name)}
                >
                  <Pencil className="size-3" aria-hidden="true" />
                  Edit
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
