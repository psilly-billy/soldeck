/**
 * How the workspace snapshot (`GET /api/environments/{id}/workspace`) travels: the sections, and
 * how the lists that change while work runs are split so a poll sends only the items in flight.
 * Shared by the server (apps/web/src/workspace-snapshot-api.ts) and the page
 * (components/workspace/workspace-snapshot.ts).
 *
 * Structural changes, Deployments and Operations are long histories in which only the items still
 * in flight change from one poll to the next. Each is sent as two sections:
 * - the history, in its order, where an item in flight is only `{ id, inFlight: true }`;
 * - the items in flight, whole.
 * While a change applies, its status and output change every few seconds; the history does not,
 * so a poll carries the one item instead of the whole list. Which statuses are settled is only an
 * optimisation: an unknown status counts as in flight, and a settled item that changes after all
 * changes the history's digest, so it is sent again with it.
 */

/** Sections in the order the digests and the ETag list them. */
export const WIRE_SECTIONS = [
  'managed', 'changes', 'changesInFlight', 'ownershipChanges', 'deployments', 'deploymentsInFlight',
  'teardowns', 'operations', 'operationsInFlight', 'worker', 'recordsCopy',
] as const;

/** The `worker` section: whether the background worker reports in, as `GET /api/health` says it. */
export interface WireWorker { status: 'fresh' | 'stale' | 'missing' | 'unknown' }
export type WireSection = typeof WIRE_SECTIONS[number];

/** Request header with the digests the page already holds: `changes=<digest>,operations=<digest>`. */
export const KNOWN_SECTIONS_HEADER = 'X-Soldeck-Known';

export const SETTLED_CHANGE = new Set(['succeeded', 'failed', 'discarded']);
export const SETTLED_DEPLOYMENT = new Set(['succeeded', 'failed', 'rolled_back']);
export const SETTLED_OPERATION = new Set(['succeeded', 'failed']);

export interface InFlightMarker { id: string; inFlight: true }
type Item = { id: string; status: string };

/** The history with items in flight replaced by markers, and those items. */
export function splitInFlight<T extends Item>(items: readonly T[], settled: ReadonlySet<string>): [(T | InFlightMarker)[], T[]] {
  const inFlight = items.filter(item => !settled.has(item.status));
  return [items.map(item => settled.has(item.status) ? item : { id: item.id, inFlight: true as const }), inFlight];
}

function isMarker(value: unknown): value is InFlightMarker {
  return Boolean(value) && typeof value === 'object' && (value as { inFlight?: unknown }).inFlight === true;
}

/** The whole list again, in the history's order. Null when an item in flight is missing (ask again in full). */
export function joinInFlight<T extends Item>(history: readonly (T | InFlightMarker)[], inFlight: readonly T[]): T[] | null {
  const byId = new Map(inFlight.map(item => [item.id, item]));
  const joined: T[] = [];
  for (const entry of history) {
    if (!isMarker(entry)) { joined.push(entry); continue; }
    const item = byId.get(entry.id);
    if (!item) return null;
    joined.push(item);
  }
  return joined;
}
