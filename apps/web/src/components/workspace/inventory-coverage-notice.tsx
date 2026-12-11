'use client';

/**
 * What the last sync could not read in the project, and why, shown next to the resource lists
 * (the environment's Resources tab and the project Map's "Not in any environment" view).
 *
 * The data is the last finished sync's inventory coverage (`inventoryCoverage` on
 * `GET /api/external-resources?cloudTargetId=`): one entry per resource kind and region that was
 * not read in full, with the sentence the sync wrote (for an API that is off, how to turn it on).
 * It comes with the resource list, under the same account rules: a hidden project has neither.
 * A kind that was not read is not "empty": its list may be missing resources.
 */
import { AlertTriangle } from 'lucide-react';
import type { InventoryCoverage } from '@soldeck/core';
import type { InventoryCoverageSummary } from '../../../../../packages/db/src/external-resources';
import { RESOURCE_KINDS, type ResourceKind } from './model';
import { useWorkspace } from './workspace-context';

export type CoverageReason = 'api_off' | 'location_policy' | 'denied' | 'partial' | 'failed';

/** Why one kind was not read in full, in plain words. */
export const COVERAGE_REASON_LABELS: Record<CoverageReason, string> = {
  api_off: 'API is turned off',
  location_policy: 'Closed by a location policy',
  denied: 'Permission denied',
  partial: 'Only partly read',
  failed: 'Could not be read',
};

export function coverageReason(entry: Pick<InventoryCoverage, 'status' | 'message'>): CoverageReason {
  if (entry.status === 'unavailable') return 'api_off';
  if (/location policy/i.test(entry.message ?? '')) return 'location_policy';
  if (entry.status === 'denied') return 'denied';
  if (entry.status === 'partial') return 'partial';
  return 'failed';
}

export interface CoverageLine {
  kind: ResourceKind | null;
  kindLabel: string;
  reason: CoverageReason;
  /** The regions concerned, or empty for the whole project. */
  scopes: string[];
  message: string | null;
  /** API off only: the command that turns it on (syncs from before this field have none). */
  enableCommand: string | null;
}

/** One line per kind and reason, regions merged, in the order the sync wrote them. */
export function coverageLines(summary: InventoryCoverageSummary | null | undefined): CoverageLine[] {
  if (!summary) return [];
  const lines = new Map<string, CoverageLine>();
  for (const entry of summary.gaps) {
    const reason = coverageReason(entry);
    const kind = (entry.resourceType in RESOURCE_KINDS ? entry.resourceType : null) as ResourceKind | null;
    const key = `${entry.resourceType}|${reason}|${reason === 'api_off' ? '' : entry.message ?? ''}`;
    const line = lines.get(key) ?? {
      kind, kindLabel: kind ? RESOURCE_KINDS[kind].plural : entry.resourceType,
      reason, scopes: [], message: entry.message, enableCommand: null,
    };
    if (reason === 'api_off' && entry.enableCommand && !line.enableCommand) line.enableCommand = entry.enableCommand;
    if (entry.scope && entry.scope !== '*' && !line.scopes.includes(entry.scope)) line.scopes.push(entry.scope);
    lines.set(key, line);
  }
  return [...lines.values()];
}

export function InventoryCoverageNotice({ kinds }: { kinds?: readonly ResourceKind[] }) {
  const { inventoryCoverage } = useWorkspace();
  const lines = coverageLines(inventoryCoverage).filter(line => !kinds || !line.kind || kinds.includes(line.kind));
  const failed = inventoryCoverage?.status === 'failed' && lines.length === 0;
  if (!failed && lines.length === 0) return null;
  return (
    <div role="note" aria-label="Not read by the last sync" data-inventory-coverage=""
      className="grid gap-2 rounded-2xl border border-warning/30 bg-warning/5 px-4 py-3 text-xs sm:px-5">
      <p className="flex items-center gap-2 font-medium text-foreground">
        <AlertTriangle className="size-3.5 text-warning" aria-hidden="true" />
        {failed ? 'The last sync could not read the resources in this project' : 'The last sync could not read everything in this project'}
      </p>
      {failed ? (
        <p className="text-muted-foreground">{inventoryCoverage?.errorMessage ?? 'Try Sync again.'} The lists below may be out of date.</p>
      ) : (
        <>
          <ul className="grid gap-1.5">
            {lines.map(line => (
              <li key={`${line.kindLabel}|${line.reason}|${line.message ?? ''}`} className="grid gap-0.5">
                <span className="text-foreground">
                  <strong className="font-medium">{line.kindLabel}</strong>: {COVERAGE_REASON_LABELS[line.reason]}
                  {line.scopes.length > 0 && <span className="text-muted-foreground"> ({line.scopes.join(', ')})</span>}
                </span>
                {line.message && <span className="text-muted-foreground">{line.message}</span>}
                {line.enableCommand && !line.message?.includes(line.enableCommand) && (
                  <code className="w-fit select-all rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">{line.enableCommand}</code>
                )}
              </li>
            ))}
          </ul>
          <p className="text-muted-foreground">What an earlier sync found of these kinds is kept; anything added since may be missing below.</p>
        </>
      )}
    </div>
  );
}
