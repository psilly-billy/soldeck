'use client';

/**
 * "N resources changed since this scan": shared by Cost & Billing (cost scan) and Map (GCP sync).
 * Both views are snapshots; when Soldeck created, changed or removed resources after the snapshot,
 * the view says so instead of silently showing old numbers.
 */
import type { StructuralChange } from '@soldeck/core';
import { LoaderCircle, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { parseTimestamp } from '@/lib/time';
import { InlineAlert } from './primitives';

/**
 * Distinct resources with a Soldeck change (create, update or remove) that finished after `since`.
 * Only finished changes count: they carry a reliable `completedAt`. Returns 0 when `since` is
 * missing or unreadable, so no notice is shown on a guess.
 */
export function resourcesChangedSince(since: string | null | undefined, changes: readonly StructuralChange[]): number {
  const sinceTime = parseTimestamp(since ?? null)?.getTime();
  if (sinceTime === undefined || Number.isNaN(sinceTime)) return 0;
  const changed = new Set<string>();
  for (const change of changes) {
    if (change.status !== 'succeeded' || !change.completedAt) continue;
    const completed = parseTimestamp(change.completedAt)?.getTime();
    if (completed !== undefined && completed > sinceTime) changed.add(change.resourceId);
  }
  return changed.size;
}

export function staleScanMessage(count: number, snapshot: 'scan' | 'sync'): string {
  const subject = `${count} ${count === 1 ? 'resource' : 'resources'} changed`;
  return snapshot === 'scan' ? `${subject} since this scan.` : `${subject} since the last sync.`;
}

/** Warning with the tab's own refresh action (Rescan for cost, Sync for the map). */
export function StaleScanNotice({ count, snapshot, actionLabel, busyLabel, busy, disabled, onAction, className }: {
  count: number;
  snapshot: 'scan' | 'sync';
  actionLabel: string;
  busyLabel: string;
  busy: boolean;
  /** Hides the action, for example while the project is disconnected. */
  disabled?: boolean;
  onAction: () => void;
  className?: string;
}) {
  if (count <= 0) return null;
  return (
    <InlineAlert tone="warning" title={staleScanMessage(count, snapshot)} className={className}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span>
          {snapshot === 'scan'
            ? 'The estimate below does not include them yet.'
            : 'The map below may not show them yet.'}
        </span>
        {!disabled && (
          <Button type="button" variant="outline" size="xs" disabled={busy} aria-busy={busy || undefined} onClick={onAction}>
            {busy
              ? <LoaderCircle className="size-3 animate-spin" aria-hidden="true" />
              : <RefreshCw className="size-3" aria-hidden="true" />}
            {busy ? busyLabel : actionLabel}
          </Button>
        )}
      </div>
    </InlineAlert>
  );
}
