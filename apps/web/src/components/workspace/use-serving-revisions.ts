'use client';

/**
 * Which revisions serve traffic for the Services whose labels depend on it: a Deployment staged
 * without traffic reads "Staged · not serving" until someone promotes its
 * revision, and "Live" after. Soldeck records the staging but not a later traffic change, so the
 * observed Cloud Run traffic (`/observe`, the same read the rollback review uses) decides.
 *
 * Only Services with a staged Deployment newer than their newest live one are read, so most
 * environments make no request. Reads are shared by every caller on the page (the Deployments tab
 * and the inspector) and are read again when the Service's newest Operation or Deployment changes,
 * for example after a promotion. While a read is pending the last answer is kept; a failed read
 * leaves the Service out, so its staged Deployments keep reading as staged.
 */
import { useEffect, useState } from 'react';
import type { Deployment, ObservedServiceOverview } from '@soldeck/core';
import { fetchJson } from '@/lib/api';
import {
  servicesWithStagedDeployments, servingRevisionsFromOverview, type ServingRevisions,
} from './deployment-history';
import { useWorkspace } from './workspace-context';

const MAX_CACHED = 50;
const reads = new Map<string, Promise<ReadonlySet<string> | null>>();

function readServing(environmentId: string, resourceId: string, version: string): Promise<ReadonlySet<string> | null> {
  const key = `${environmentId}:${resourceId}:${version}`;
  let read = reads.get(key);
  if (!read) {
    read = fetchJson<{ serviceOverview?: ObservedServiceOverview }>(
      `/api/environments/${encodeURIComponent(environmentId)}/observe?resourceId=${encodeURIComponent(resourceId)}&includeLogs=false&revisionsPageSize=1`,
    )
      .then(observation => servingRevisionsFromOverview(observation?.serviceOverview))
      .catch(() => {
        reads.delete(key);
        return null;
      });
    reads.set(key, read);
    if (reads.size > MAX_CACHED) reads.delete(reads.keys().next().value as string);
  }
  return read;
}

/** Test helper: forgets earlier reads. */
export function resetServingRevisionsForTests() {
  reads.clear();
}

/**
 * Serving revisions for the staged Services among `history` (newest first). `enabled` false skips
 * every read, for a caller that is not showing a Deployment right now.
 */
export function useServingRevisions(history: readonly Deployment[], enabled = true): ServingRevisions {
  const { environment, managed, operations, deployments } = useWorkspace();
  const services = new Set((managed ?? []).filter(resource => resource.resourceType === 'service').map(resource => resource.id));
  const needed = enabled ? servicesWithStagedDeployments(history, services).sort() : [];
  // A newer Operation (a promotion, a rollback) or Deployment of the Service asks for a fresh read.
  const versionOf = (resourceId: string) => [
    (operations ?? []).find(operation => operation.resourceId === resourceId),
    (deployments ?? []).find(deployment => deployment.managedResourceId === resourceId),
  ].map(record => record ? `${record.id}.${record.status}` : '-').join('/');
  const signature = needed.map(id => `${id}@${versionOf(id)}`).join('|');
  const environmentId = environment.id;
  const [state, setState] = useState<{ environmentId: string; serving: ServingRevisions }>({ environmentId, serving: new Map() });

  useEffect(() => {
    if (!signature) return;
    let cancelled = false;
    const requests = signature.split('|').map(entry => {
      const at = entry.indexOf('@');
      return { resourceId: entry.slice(0, at), version: entry.slice(at + 1) };
    });
    void Promise.all(requests.map(async ({ resourceId, version }) =>
      [resourceId, await readServing(environmentId, resourceId, version)] as const,
    )).then(results => {
      if (cancelled) return;
      const serving = new Map<string, ReadonlySet<string>>();
      for (const [resourceId, revisions] of results) if (revisions) serving.set(resourceId, revisions);
      setState({ environmentId, serving });
    });
    return () => { cancelled = true; };
  }, [environmentId, signature]);

  if (state.environmentId !== environmentId || !signature) return EMPTY;
  return state.serving;
}

const EMPTY: ServingRevisions = new Map();
