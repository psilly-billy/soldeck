/**
 * One answer to "which Services and Jobs is this data resource bound to, and do they still exist?".
 * Used by the Resources row, the database and secret detail pages and the Edit sheet so a binding
 * to a removed workload reads the same everywhere. Pure module: no React.
 */
import type { ManagedResource } from '@soldeck/core';

export interface BoundWorkload {
  name: string;
  /** Kind of the workload that still exists, or null when it is gone. */
  kind: 'service' | 'job' | null;
  /** True when no Service or Job with this name exists in the environment any more. */
  removed: boolean;
}

type WorkloadLike = Pick<ManagedResource, 'name' | 'resourceType'> & { releasedAt?: string | null };

/** Bound workload names from a resource spec; anything malformed is ignored, duplicates dropped. */
export function boundWorkloadNames(spec: Record<string, unknown> | null | undefined): string[] {
  const value = spec?.boundWorkloads;
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === 'string' && item.length > 0))];
}

/**
 * Resolves each bound name against the environment's current Managed Services and Jobs.
 * A released (handed back to GCP) workload no longer counts as existing.
 */
export function resolveBoundWorkloads(
  names: readonly string[],
  managed: readonly WorkloadLike[],
): BoundWorkload[] {
  const workloads = new Map<string, 'service' | 'job'>();
  for (const item of managed) {
    if ((item.resourceType === 'service' || item.resourceType === 'job') && !item.releasedAt && !workloads.has(item.name)) {
      workloads.set(item.name, item.resourceType);
    }
  }
  return names.map(name => {
    const kind = workloads.get(name) ?? null;
    return { name, kind, removed: kind === null };
  });
}

/** Display text for one bound workload: `demo-test-web (removed)` when it is gone. */
export function boundWorkloadLabel(workload: Pick<BoundWorkload, 'name' | 'removed'>): string {
  return workload.removed ? `${workload.name} (removed)` : workload.name;
}

/** The names of bound workloads that no longer exist. */
export function removedBoundWorkloads(workloads: readonly BoundWorkload[]): string[] {
  return workloads.filter(item => item.removed).map(item => item.name);
}
