/**
 * GET /api/activity: read-only, org-scoped history built on the audit explorer.
 *
 * Query parameters (all optional): cloudTargetId, environmentId, category, action, outcome,
 * from, to, limit (1-100, default 25), cursor, raw.
 *
 * By default audit entries that belong to the same Operation, Deployment, structural
 * change, teardown, or request are merged into one event showing the latest state. With
 * `raw=1` every audit entry is its own event. The cursor is an audit entry id; pages never
 * repeat an event.
 */
import type { ActorContext } from '../../../packages/core/src/actor';
import {
  AUDIT_DETAIL_REF_KEYS,
  InvalidAuditLogFilter,
  parseAuditLogFilter,
  type AuditDetailRef,
  type AuditDetailRefKey,
  type AuditLogEntry,
  type AuditLogFilter,
  type AuditLogPage,
} from '../../../packages/core/src/audit-log';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { getAuditLogExplorer } from './audit-log-api';
import {
  activityEventFromEntries, activityGroupId, activityRefOf, categoryAuditFilter, entryMatchesFilter, lookupMissingTargets,
  withRemovedLinks, type ActivityEvent, type ActivityPage, type ActivityTargetFinder,
} from './lib/activity';
import { INTERNAL_APPLICATION_ACTIONS, actionsWithSameLabel, isActivityCategory, type ActivityCategory } from './lib/audit-labels';

/** The part of the audit explorer the Activity endpoint reads. */
export interface ActivityAuditSource {
  query(filter: AuditLogFilter | Record<string, unknown>): Promise<AuditLogPage>;
  /**
   * Which link targets no longer exist, in one lookup per page (`packages/db/src/audit-log.ts`).
   * Without it every link is assumed to work.
   */
  findMissingLinkTargets?: ActivityTargetFinder;
}

async function markRemovedLinks(source: ActivityAuditSource, page: ActivityPage, raw: boolean): Promise<ActivityPage> {
  if (!source.findMissingLinkTargets) return page;
  return { ...page, events: await withRemovedLinks(page.events, targets => lookupMissingTargets(source.findMissingLinkTargets, targets), { raw }) };
}

export type GetActivityAuditSource = (actor: ActorContext) => Promise<ActivityAuditSource>;

const BATCH_SIZE = 100;
const MAX_BATCHES = 5;
const MAX_MEMBER_PAGES = 10;

export interface ActivityQuery {
  filter: AuditLogFilter;
  limit: number;
  cursor?: string;
  raw: boolean;
  category: ActivityCategory;
}

export function parseActivityQuery(params: URLSearchParams): ActivityQuery {
  const base = parseAuditLogFilter(params);
  const rawCategory = params.get('category')?.trim() ?? '';
  if (rawCategory && !isActivityCategory(rawCategory)) {
    throw new InvalidAuditLogFilter('category must be one of all, deployments, infrastructure, operations, access, billing, sync.');
  }
  const category: ActivityCategory = rawCategory ? rawCategory as ActivityCategory : 'all';
  const rawParam = params.get('raw')?.trim() ?? '';
  const raw = rawParam === '1' || rawParam === 'true';
  const { limit, cursor, action, ...rest } = base;
  const categoryFilter = categoryAuditFilter(category);
  // The Action filter offers each label once: "Check connection" matches its request and its result.
  const sameLabel = action ? actionsWithSameLabel(action) : null;
  let actionFilter: Pick<AuditLogFilter, 'actions' | 'excludeActions'> = categoryFilter;
  if (sameLabel) {
    const inCategory = categoryFilter.actions ? categoryFilter.actions.filter(item => sameLabel.includes(item)) : sameLabel;
    // An action outside the chosen category matches nothing.
    actionFilter = { ...categoryFilter, actions: inCategory.length ? inCategory : ['__no_matching_action__'] };
  } else if (!raw && !actionFilter.actions) {
    // Hide implicit application_* bookkeeping rows from the merged timeline (raw mode still shows every step).
    actionFilter = {
      ...actionFilter,
      excludeActions: [...new Set([...(actionFilter.excludeActions ?? []), ...INTERNAL_APPLICATION_ACTIONS])],
    };
  }
  return {
    filter: { ...rest, ...actionFilter },
    limit: limit ?? 25,
    ...(cursor ? { cursor } : {}),
    raw,
    category,
  };
}

function idOf(entry: AuditLogEntry): bigint {
  return /^\d+$/.test(entry.id) ? BigInt(entry.id) : 0n;
}

const SQL_DETAIL_REF_KEYS = new Set<string>(AUDIT_DETAIL_REF_KEYS);

/** Every entry of the referenced records, newest first. */
async function loadMembers(source: ActivityAuditSource, entries: readonly AuditLogEntry[]): Promise<Map<string, AuditLogEntry[]>> {
  const byKey = new Map<AuditDetailRefKey, Set<string>>();
  const syncDiscoveryIds = new Set<string>();
  const syncTargetIds = new Set<string>();
  for (const entry of entries) {
    const ref = activityRefOf(entry);
    if (!ref) continue;
    if (SQL_DETAIL_REF_KEYS.has(ref.key)) {
      const key = ref.key as AuditDetailRefKey;
      const values = byKey.get(key) ?? new Set<string>();
      values.add(ref.value);
      byKey.set(key, values);
    } else if (ref.key === 'discoveryId') {
      syncDiscoveryIds.add(ref.value);
      if (entry.cloudTargetId) syncTargetIds.add(entry.cloudTargetId);
    }
  }
  const members = new Map<string, AuditLogEntry[]>();
  const add = (entry: AuditLogEntry) => {
    const group = activityGroupId(entry);
    const list = members.get(group) ?? [];
    if (!list.some(item => item.id === entry.id)) list.push(entry);
    members.set(group, list);
  };
  entries.forEach(add);

  if (byKey.size > 0) {
    const detailRefs: AuditDetailRef[] = [...byKey].map(([key, values]) => ({ key, values: [...values] }));
    let cursor: string | undefined;
    for (let page = 0; page < MAX_MEMBER_PAGES; page++) {
      const result = await source.query({ detailRefs, limit: BATCH_SIZE, ...(cursor ? { cursor } : {}) });
      result.entries.forEach(add);
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }
  }

  // `discoveryId` is not yet in `AUDIT_DETAIL_REF_KEYS`, so if a sync request/complete pair
  // wasn't already loaded together in the current batch, fetch recent sync entries to pair them.
  const incompleteSyncIds = new Set(
    [...syncDiscoveryIds].filter(id => (members.get(`sync:${id}`)?.length ?? 0) < 2),
  );
  if (incompleteSyncIds.size > 0) {
    const singleTargetId = syncTargetIds.size === 1 ? [...syncTargetIds][0] : undefined;
    let cursor: string | undefined;
    for (let page = 0; page < 2; page++) {
      const result = await source.query({
        actions: ['discovery_requested', 'discovered', 'outside_change_auto_resolved'],
        ...(singleTargetId ? { cloudTargetId: singleTargetId } : {}),
        limit: BATCH_SIZE,
        ...(cursor ? { cursor } : {}),
      });
      for (const item of result.entries) {
        const ref = activityRefOf(item);
        if (ref?.key === 'discoveryId' && incompleteSyncIds.has(ref.value)) {
          add(item);
        }
      }
      const remaining = [...incompleteSyncIds].some(id => (members.get(`sync:${id}`)?.length ?? 0) < 2);
      if (!remaining || !result.nextCursor) break;
      cursor = result.nextCursor;
    }
  }

  return members;
}

/**
 * One page of Activity. Links whose page no longer exists (a removed resource, a deleted
 * Deployment, a disconnected project with nothing left) come back as `hrefRemoved` /
 * `resourceRemoved` / `removedTargets` instead of a link, decided with one lookup per page.
 */
export async function loadActivityPage(source: ActivityAuditSource, query: ActivityQuery): Promise<ActivityPage> {
  return markRemovedLinks(source, await loadActivityEvents(source, query), query.raw);
}

async function loadActivityEvents(source: ActivityAuditSource, query: ActivityQuery): Promise<ActivityPage> {
  if (query.raw) {
    const page = await source.query({ ...query.filter, limit: query.limit, ...(query.cursor ? { cursor: query.cursor } : {}) });
    return {
      events: page.entries.map(entry => activityEventFromEntries([entry], { raw: true })),
      nextCursor: page.nextCursor,
    };
  }

  const requestCursor = query.cursor ? BigInt(query.cursor) : null;
  const events: ActivityEvent[] = [];
  const seen = new Set<string>();
  let cursor = query.cursor;
  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    const page = await source.query({ ...query.filter, limit: BATCH_SIZE, ...(cursor ? { cursor } : {}) });
    const fresh = page.entries.filter(entry => !seen.has(activityGroupId(entry)));
    // Every entry on a project-filtered page belongs to the chosen project, whichever connection recorded it.
    const filterProjectId = query.filter.cloudTargetId
      ? page.entries.find(entry => entry.cloudTargetProjectId)?.cloudTargetProjectId ?? null : null;
    const members = await loadMembers(source, fresh);
    for (const entry of page.entries) {
      const group = activityGroupId(entry);
      if (seen.has(group)) continue;
      seen.add(group);
      const all = members.get(group) ?? [entry];
      // A record whose newer entries matched an earlier page was already shown there.
      const shownEarlier = requestCursor !== null && all.some(item => idOf(item) >= requestCursor && entryMatchesFilter(item, query.filter, filterProjectId));
      if (!shownEarlier) events.push(activityEventFromEntries(all));
      if (events.length >= query.limit) {
        const last = page.entries[page.entries.length - 1];
        const more = entry !== last || page.nextCursor !== null;
        return { events, nextCursor: more ? entry.id : null };
      }
    }
    if (!page.nextCursor) return { events, nextCursor: null };
    cursor = page.nextCursor;
  }
  return { events, nextCursor: cursor ?? null };
}

export function queryActivity(
  request: Request,
  get: GetActivityAuditSource = getAuditLogExplorer,
): Promise<Response> {
  return respond(async () => {
    const actor = await authorizeRequest(request);
    const query = parseActivityQuery(new URL(request.url).searchParams);
    return loadActivityPage(await get(actor), query);
  }, {
    failure: 'Activity request failed. Try again.',
    errors: error => error instanceof InvalidAuditLogFilter
      ? jsonNoStore({ error: error.message }, { status: 400 })
      : null,
  });
}
