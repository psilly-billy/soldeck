/**
 * Traffic of a Cloud Run Service, for the Operations that change it (a traffic split, a rollback):
 * the shapes the worker and the adapter exchange, and the pure checks that compare the traffic
 * Soldeck asked for with what Cloud Run reports.
 */
import { isValidCloudRunRevisionName, type ObservedServiceTrafficAllocation } from './external-resources';
import { InvalidOperationError } from './operation-errors';
import type { OperationOwnership } from './operations';

export interface ServiceTrafficTarget {
  type: 'revision';
  revision: string;
  percent: number;
  tag?: string;
}

export interface ServiceTrafficControlState {
  projectId: string;
  region: string;
  nativeName: string;
  externalWritesEnabled: boolean;
  externalWritesUpdatedBy: string | null;
  externalWritesUpdatedAt: string | null;
  autoPromotePaused: boolean;
  promotionGeneration: number;
  pausedReason: string | null;
  pausedAt: string | null;
  lastVerifiedTraffic: ObservedServiceTrafficAllocation[] | null;
  previousTraffic: ObservedServiceTrafficAllocation[] | null;
  lastOperationId: string | null;
}

export interface ServiceTrafficExecutionInput {
  operationId: string;
  organizationId: string;
  ownership: OperationOwnership;
  operationType: 'service_traffic_update' | 'service_rollback' | 'external_revision_rollback';
  resourceId: string;
  nativeName: string;
  projectId: string;
  region: string;
  desiredTraffic: ServiceTrafficTarget[];
  expectedTraffic?: ObservedServiceTrafficAllocation[];
  expectedDesiredTraffic?: ObservedServiceTrafficAllocation[];
  expectedEtag?: string;
  preserveUnrelatedTags?: boolean;
}

export interface ServiceTrafficExecutionResult {
  previousTraffic: ObservedServiceTrafficAllocation[];
  effectiveTraffic: ObservedServiceTrafficAllocation[];
  desiredTraffic: ObservedServiceTrafficAllocation[];
  etag?: string;
  logs: string[];
}

export interface CloudRunOperationHandle {
  projectId: string;
  operationName: string;
}

export interface LiveServiceTrafficSnapshot {
  etag?: string;
  reconciling?: boolean;
  latestReadyRevision?: string;
  readyRevisions: string[];
  desiredTraffic: ObservedServiceTrafficAllocation[];
  effectiveTraffic: ObservedServiceTrafficAllocation[];
}

export interface DurableServiceTrafficExecutionContext {
  runCloudRunTrafficStep(
    stepKey: string,
    step: {
      prepare: () => Promise<{
        expectedTraffic: ObservedServiceTrafficAllocation[];
        finalTraffic: ServiceTrafficTarget[];
        preMutationTraffic: ObservedServiceTrafficAllocation[];
        preMutationDesiredTraffic?: ObservedServiceTrafficAllocation[];
        etag?: string;
      }>;
      submit: (prepared: {
        finalTraffic: ServiceTrafficTarget[];
        etag?: string;
      }) => Promise<CloudRunOperationHandle>;
      verifySettled: (prepared: {
        finalTraffic: ServiceTrafficTarget[];
      }) => Promise<LiveServiceTrafficSnapshot>;
    },
  ): Promise<{
    previousTraffic: ObservedServiceTrafficAllocation[];
    snapshot: LiveServiceTrafficSnapshot;
  }>;
}

export function parseExpectedTrafficSnapshot(input: unknown): ObservedServiceTrafficAllocation[] {
  if (!Array.isArray(input)) throw new InvalidOperationError('Expected traffic must be an array.');
  return Array.from(input, entry => {
    if (!entry || !['latest', 'revision', 'unknown'].includes(entry.type) ||
        !Number.isInteger(entry.percent) || entry.percent < 0 || entry.percent > 100 ||
        (entry.revision !== undefined && (typeof entry.revision !== 'string' || !isValidCloudRunRevisionName(entry.revision))) ||
        (entry.tag !== undefined && (typeof entry.tag !== 'string' || !/^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(entry.tag)))) {
      throw new InvalidOperationError('Invalid traffic allocation.');
    }
    return { type: entry.type, revision: entry.revision, percent: entry.percent, tag: entry.tag };
  });
}

export function parseServiceTrafficTargets(input: unknown): ServiceTrafficTarget[] {
  if (!Array.isArray(input) || input.length < 1 || input.length > 10) {
    throw new InvalidOperationError('Specify between 1 and 10 traffic targets.');
  }
  const entries = parseExpectedTrafficSnapshot(input);
  const tags = new Set<string>();
  const targets = new Set<string>();
  const parsed = entries.map(({ type, revision, percent, tag }): ServiceTrafficTarget => {
    const key = JSON.stringify([revision, tag]);
    if (type !== 'revision' || !revision || targets.has(key) || (tag && tags.has(tag))) {
      throw new InvalidOperationError('Traffic targets must pin revisions and use unique allocations and tags.');
    }
    targets.add(key);
    if (tag) tags.add(tag);
    return { type, revision, percent, ...(tag ? { tag } : {}) };
  });
  if (parsed.reduce((sum, target) => sum + target.percent, 0) !== 100) {
    throw new InvalidOperationError('Traffic percentages must total 100.');
  }
  return parsed;
}

export function pinnedTrafficMapsMatch(
  reviewed: readonly ServiceTrafficTarget[],
  current: readonly ServiceTrafficTarget[],
): boolean {
  const keys = (targets: readonly ServiceTrafficTarget[]) => targets
    .map(({ revision, percent, tag }) => JSON.stringify([revision, percent, tag ?? null])).sort();
  return JSON.stringify(keys(reviewed)) === JSON.stringify(keys(current));
}

export function trafficAllocationsMatch(
  expected: readonly ObservedServiceTrafficAllocation[],
  live: readonly ObservedServiceTrafficAllocation[],
  latestReadyRevision?: string,
): boolean {
  const normalize = (entries: readonly ObservedServiceTrafficAllocation[]) => {
    const weights = new Map<string, number>();
    for (const entry of entries) {
      if (entry.percent === 0 && !entry.tag) continue;
      const revision = entry.revision ?? (entry.type === 'latest' ? latestReadyRevision : undefined) ?? entry.type;
      const key = JSON.stringify([revision, entry.tag ?? '']);
      weights.set(key, (weights.get(key) ?? 0) + entry.percent);
    }
    return [...weights.entries()].sort(([a], [b]) => a.localeCompare(b));
  };
  return JSON.stringify(normalize(expected)) === JSON.stringify(normalize(live));
}

export function desiredTrafficConfigurationsMatch(
  expected: readonly ObservedServiceTrafficAllocation[],
  live: readonly ObservedServiceTrafficAllocation[],
): boolean {
  const keys = (entries: readonly ObservedServiceTrafficAllocation[]) => entries
    .map(({ type, revision, percent, tag }) => JSON.stringify([type, revision ?? null, percent, tag ?? null])).sort();
  return JSON.stringify(keys(expected)) === JSON.stringify(keys(live));
}

export function summarizeEffectiveTraffic(
  entries: readonly ObservedServiceTrafficAllocation[],
  latestReadyRevision?: string,
) {
  const tags = new Map<string, string>();
  const weights = new Map<string, number>();
  const seenPercents = new Map<string, Set<number>>();
  const duplicatedStatus = entries.reduce((sum, entry) => sum + entry.percent, 0) > 100;
  for (const entry of entries) {
    if (entry.percent === 0 && !entry.tag) continue;
    const revision = entry.revision ?? (entry.type === 'latest' ? latestReadyRevision : undefined);
    if (!revision) return null;
    if (entry.tag) {
      const binding = tags.get(entry.tag);
      if (binding && binding !== revision) return null;
      tags.set(entry.tag, revision);
    }
    if (entry.percent === 0) continue;
    const seen = seenPercents.get(revision) ?? new Set<number>();
    // A revision percentage can appear on several reported tag targets.
    if (duplicatedStatus && seen.has(entry.percent)) continue;
    seen.add(entry.percent);
    seenPercents.set(revision, seen);
    weights.set(revision, (weights.get(revision) ?? 0) + entry.percent);
  }
  if (duplicatedStatus && [...weights.values()].reduce((sum, weight) => sum + weight, 0) !== 100) return null;
  return { weights, tags };
}

export function effectiveTrafficMatches(
  expected: readonly ObservedServiceTrafficAllocation[],
  live: readonly ObservedServiceTrafficAllocation[],
  latestReadyRevision?: string,
): boolean {
  const normalize = (entries: readonly ObservedServiceTrafficAllocation[]) => {
    const summary = summarizeEffectiveTraffic(entries, latestReadyRevision);
    return summary ? JSON.stringify([Array.from(summary.weights).sort(), Array.from(summary.tags).sort()]) : null;
  };
  const expectedConfig = normalize(expected);
  return expectedConfig !== null && expectedConfig === normalize(live);
}

export function mergePreservedTrafficTags(
  desired: readonly ServiceTrafficTarget[],
  liveTraffic: readonly ObservedServiceTrafficAllocation[],
): ServiceTrafficTarget[] {
  const tags = new Set(desired.map(target => target.tag));
  const result = [...desired];
  for (const { revision, tag } of liveTraffic) {
    if (revision && tag && !tags.has(tag)) {
      result.push({ type: 'revision', revision, percent: 0, tag });
      tags.add(tag);
    }
  }
  return result;
}

export function settledServiceTrafficMatches(
  finalTraffic: readonly ServiceTrafficTarget[],
  live: LiveServiceTrafficSnapshot,
): boolean {
  return !live.reconciling &&
    live.desiredTraffic.every(entry => entry.type === 'revision' && !!entry.revision) &&
    desiredTrafficConfigurationsMatch(finalTraffic, live.desiredTraffic) &&
    effectiveTrafficMatches(finalTraffic, live.effectiveTraffic, live.latestReadyRevision);
}

export function prepareServiceTraffic(
  input: ServiceTrafficExecutionInput,
  live: LiveServiceTrafficSnapshot,
) {
  if ((input.expectedEtag !== undefined && input.expectedEtag !== live.etag) ||
      (input.expectedTraffic && !effectiveTrafficMatches(input.expectedTraffic, live.effectiveTraffic, live.latestReadyRevision)) ||
      (input.expectedDesiredTraffic && !desiredTrafficConfigurationsMatch(input.expectedDesiredTraffic, live.desiredTraffic))) {
    throw new InvalidOperationError(`Service traffic changed. Refresh before retrying. Live traffic: ${JSON.stringify(live.effectiveTraffic)}`);
  }
  for (const target of input.desiredTraffic) {
    if (!live.readyRevisions.includes(target.revision)) {
      throw new InvalidOperationError(`Revision "${target.revision}" is not Ready on this Service.`);
    }
  }
  const pinned = new Map<string, ObservedServiceTrafficAllocation>();
  const effective = summarizeEffectiveTraffic(live.effectiveTraffic, live.latestReadyRevision);
  if (!effective) throw new InvalidOperationError('Cloud Run did not identify unambiguous live revision weights and tag bindings.');
  const desiredMatches = live.desiredTraffic.length && effectiveTrafficMatches(
    live.desiredTraffic, live.effectiveTraffic, live.latestReadyRevision,
  );
  // Preserve the exact configured targets where the observed routing confirms them.
  const baseline: readonly ObservedServiceTrafficAllocation[] = desiredMatches ? live.desiredTraffic
    : live.effectiveTraffic.reduce((sum, entry) => sum + entry.percent, 0) <= 100 ? live.effectiveTraffic
      : [
        ...[...effective.weights].map(([revision, percent]) => ({ type: 'revision' as const, revision, percent })),
        ...[...effective.tags].map(([tag, revision]) => ({ type: 'revision' as const, revision, percent: 0, tag })),
      ];
  for (const allocation of baseline) {
    const entry = { ...allocation };
    const revision = entry.revision ?? (entry.type === 'latest' ? live.latestReadyRevision : undefined);
    if (!revision && entry.percent === 0 && !entry.tag) continue;
    if (!revision) throw new InvalidOperationError('Cloud Run did not identify the revision receiving latest traffic.');
    entry.type = 'revision';
    entry.revision = revision;
    const key = JSON.stringify([entry.type, entry.revision, entry.tag]);
    const previous = pinned.get(key);
    if (previous) previous.percent += entry.percent;
    else pinned.set(key, entry);
  }
  const preMutationTraffic = [...pinned.values()];
  return {
    expectedTraffic: live.effectiveTraffic,
    preMutationTraffic,
    preMutationDesiredTraffic: live.desiredTraffic,
    finalTraffic: input.preserveUnrelatedTags === false ? input.desiredTraffic :
      parseServiceTrafficTargets(mergePreservedTrafficTags(
        input.desiredTraffic,
        live.effectiveTraffic.map(entry => ({
          ...entry, revision: entry.revision ?? (entry.type === 'latest' ? live.latestReadyRevision : undefined),
        })),
      )),
    etag: live.etag,
  };
}
