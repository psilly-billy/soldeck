'use client';

/**
 * Open drift review items ("changes detected outside Soldeck"), loaded once per workspace.
 * The Overview, the Map tab badge, the Attention toggle and the diagram all read the same
 * list, so their counts always agree. Reloads after every sync and after a review action.
 */
import { createContext, useContext, type ReactNode } from 'react';
import { useArchitectureDrift, type ArchitectureDrift } from './use-architecture-drift';

const OpenDriftContext = createContext<ArchitectureDrift | null>(null);

export function OpenDriftProvider({ targetId, refreshKey, children }: {
  targetId: string;
  /** Changes when the open items may have changed, for example the time of the last sync. */
  refreshKey?: string;
  children: ReactNode;
}) {
  const drift = useArchitectureDrift(targetId, refreshKey);
  return <OpenDriftContext.Provider value={drift}>{children}</OpenDriftContext.Provider>;
}

/** The shared open drift items, or null outside `OpenDriftProvider`. */
export function useOpenDrift(): ArchitectureDrift | null {
  return useContext(OpenDriftContext);
}

/** Number of open drift items, or null while unknown (loading, failed, or outside the provider). */
export function openDriftCount(drift: ArchitectureDrift | null): number | null {
  if (!drift) return null;
  if (drift.status === 'complete' || drift.status === 'partial') return drift.items.length;
  return null;
}

/** Badge text for a count: nothing for zero or unknown, `N+` when only part of the list loaded. */
export function openDriftBadge(drift: ArchitectureDrift | null): string | null {
  const count = openDriftCount(drift);
  if (!count) return null;
  return drift?.status === 'partial' ? `${count}+` : String(count);
}
