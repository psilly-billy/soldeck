/**
 * History labels for Deployments, shared by the Deployments tab rows and the inspector.
 * Pure module: no React.
 */
import { summarizeEffectiveTraffic, type Deployment, type ObservedServiceOverview } from '@soldeck/core';
import { deploymentWasStaged } from '../services/deployment-outcome';

/** `promoted`: a staged Deployment whose revision now serves traffic, so it is the live one. */
export type HistoryStatus = 'superseded' | 'removed' | 'promoted';

/**
 * Revisions that serve traffic, per Service id, from observed Cloud Run traffic. A Service that is
 * missing was not read (or not needed); its staged Deployments keep reading as staged.
 */
export type ServingRevisions = ReadonlyMap<string, ReadonlySet<string>>;

const NO_SERVING: ServingRevisions = new Map();

/** True when the observed traffic routes to this staged Deployment's revision. */
export function stagedDeploymentServes(
  deployment: Pick<Deployment, 'managedResourceId' | 'revisionName'>,
  serving: ServingRevisions = NO_SERVING,
): boolean {
  return Boolean(deployment.revisionName && serving.get(deployment.managedResourceId)?.has(deployment.revisionName));
}

/**
 * Honest History labels for successful Deployments, which would otherwise all read "Live". One whose
 * Service or Job no longer exists is "Removed". A staged Deployment whose revision serves traffic
 * (`serving`) was promoted: it counts as the live one and is "promoted". An older successful
 * Deployment of a resource with a newer live one is "Superseded": only the newest can be live. That
 * includes a staged Deployment that was never promoted. A staged Deployment with no newer live one,
 * failed and in-flight Deployments keep their own status. `history` is newest first; `existing` holds current resource ids.
 */
export function deploymentHistoryStatuses(
  history: readonly Deployment[],
  existing: ReadonlySet<string>,
  serving: ServingRevisions = NO_SERVING,
): Map<string, HistoryStatus> {
  const statuses = new Map<string, HistoryStatus>();
  const newestLive = new Set<string>();
  for (const deployment of history) {
    if (deployment.status !== 'succeeded') continue;
    if (!existing.has(deployment.managedResourceId)) {
      statuses.set(deployment.id, 'removed');
      continue;
    }
    if (deploymentWasStaged(deployment)) {
      if (!stagedDeploymentServes(deployment, serving)) {
        // Never promoted. Under a newer live Deployment it can no longer be promoted usefully:
        // it is Superseded. The newest staged candidate keeps reading Staged with its Promote step.
        if (newestLive.has(deployment.managedResourceId)) statuses.set(deployment.id, 'superseded');
        continue;
      }
      statuses.set(deployment.id, newestLive.has(deployment.managedResourceId) ? 'superseded' : 'promoted');
      newestLive.add(deployment.managedResourceId);
      continue;
    }
    if (newestLive.has(deployment.managedResourceId)) statuses.set(deployment.id, 'superseded');
    else newestLive.add(deployment.managedResourceId);
  }
  return statuses;
}

/**
 * Services whose observed traffic decides a label: those with a successful staged Deployment newer
 * than their newest successful non-staged one. Only these need a Cloud Run read; an older staged
 * Deployment under a newer live one never changes the labels. `history` is newest first.
 */
export function servicesWithStagedDeployments(history: readonly Deployment[], serviceIds: ReadonlySet<string>): string[] {
  const settled = new Set<string>();
  const ids = new Set<string>();
  for (const deployment of history) {
    const id = deployment.managedResourceId;
    if (deployment.status !== 'succeeded' || settled.has(id) || !serviceIds.has(id)) continue;
    if (deploymentWasStaged(deployment)) {
      if (deployment.revisionName) ids.add(id);
    } else {
      settled.add(id);
    }
  }
  return [...ids];
}

/** Revisions with a share of the observed traffic, or null when the traffic cannot be resolved. */
export function servingRevisionsFromOverview(
  overview: Pick<ObservedServiceOverview, 'effectiveTraffic' | 'latestReadyRevision'> | null | undefined,
): Set<string> | null {
  if (!overview?.effectiveTraffic) return null;
  const summary = summarizeEffectiveTraffic(overview.effectiveTraffic, overview.latestReadyRevision);
  if (!summary) return null;
  return new Set([...summary.weights].filter(([, percent]) => percent > 0).map(([revision]) => revision));
}

/**
 * The name a History row shows for its Service or Job. A removed one keeps the name recorded with
 * the Deployment ("web (removed)"); "Removed resource" only when no name was ever recorded.
 */
export function deploymentResourceLabel(
  deployment: Pick<Deployment, 'resourceName'>,
  known: { name: string } | undefined,
  removed: boolean,
): string {
  const name = known?.name ?? deployment.resourceName ?? null;
  if (!name) return 'Removed resource';
  return removed ? `${name} (removed)` : name;
}
