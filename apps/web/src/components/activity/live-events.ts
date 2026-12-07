/**
 * Merges the workspace's live records (structural changes, Deployments, Operations,
 * teardowns, cost scans, syncs) with the audit history from GET /api/activity, so the
 * project Activity tab shows one row per record with its freshest state.
 */
import { compareEventsNewestFirst, scopeHref, type ActivityEvent } from '@/lib/activity';
import type { ActivityCategory, ActivityEventCategory } from '@/lib/audit-labels';
import { projectHref } from '@/lib/workspace-urls';
import { isLiveActive, type LiveItem, type LiveSource } from '@/components/workspace/model';
import type { ActivityTimelineEvent } from './activity-timeline';

const LIVE_CATEGORY: Record<LiveSource, ActivityEventCategory> = {
  change: 'infrastructure',
  ownership: 'infrastructure',
  teardown: 'infrastructure',
  deployment: 'deployments',
  operation: 'operations',
  audit: 'billing',
  sync: 'sync',
};

/** Event id a live item shares with its merged audit history. */
export function liveEventId(item: LiveItem): string {
  return item.source === 'audit' ? `cost-scan:${item.recordId}` : `${item.source}:${item.recordId}`;
}

export function liveItemCategory(item: LiveItem): ActivityEventCategory {
  return LIVE_CATEGORY[item.source];
}

/**
 * A live record's headline in the timeline's form: the action, with the resource name shown
 * next to it (as history rows do), so a row reads the same before and after its history loads.
 */
export function liveTitleParts(item: Pick<LiveItem, 'title' | 'subject'>): { title: string; subject: string | null } {
  const subject = item.subject?.trim() || null;
  if (subject && item.title.endsWith(` ${subject}`)) {
    return { title: item.title.slice(0, -(subject.length + 1)), subject };
  }
  return { title: item.title, subject: null };
}

export function activityEventFromLiveItem(
  item: LiveItem,
  scope: { cloudTargetId: string; projectId: string; projectName: string; environmentId: string; environmentName: string },
): ActivityTimelineEvent {
  const ids = {
    ...(item.source === 'operation' ? { operationId: item.recordId } : {}),
    ...(item.source === 'deployment' ? { deploymentId: item.recordId } : {}),
    ...(item.source === 'change' ? { changeId: item.recordId } : {}),
    ...(item.source === 'teardown' ? { teardownId: item.recordId } : {}),
  };
  const { title, subject } = liveTitleParts(item);
  return {
    id: liveEventId(item),
    kind: item.source === 'audit' || item.source === 'sync' ? 'entry' : item.source === 'ownership' ? 'ownership' : item.source,
    category: liveItemCategory(item),
    action: '',
    title,
    subject,
    outcome: item.status,
    statusLabel: item.statusLabel,
    tone: item.tone,
    actor: '',
    startedBy: item.startedBy ?? null,
    occurredAt: item.completedAt ?? item.startedAt,
    startedAt: item.startedAt,
    project: { cloudTargetId: scope.cloudTargetId, projectId: scope.projectId, name: scope.projectName },
    environment: { id: scope.environmentId, name: scope.environmentName },
    ...ids,
    href: scopeHref(scope.cloudTargetId, scope.environmentId),
    resourceHref: item.source === 'deployment'
      ? scopeHref(scope.cloudTargetId, scope.environmentId, { tab: 'deployments' })
      : item.source === 'audit' ? projectHref(scope.cloudTargetId, { tab: 'billing', env: scope.environmentId }) : null,
    entries: [],
    live: item,
  };
}

/**
 * One list, newest activity first. Live records replace their audit rows but keep
 * the audit entries and actor. Live records older than the last loaded audit page wait
 * for "Load more", so the list never jumps back in time.
 */
export function mergeLiveAndHistory(
  liveEvents: readonly ActivityTimelineEvent[],
  history: readonly ActivityEvent[],
  options: { category: ActivityCategory; historyComplete: boolean },
): ActivityTimelineEvent[] {
  const byId = new Map<string, ActivityTimelineEvent>();
  for (const event of history) byId.set(event.id, event);
  const oldest = history.length > 0 ? history[history.length - 1].occurredAt : null;
  for (const live of liveEvents) {
    if (options.category !== 'all' && live.category !== options.category) continue;
    const audited = byId.get(live.id);
    if (audited) {
      const latest = compareEventsNewestFirst(audited, live) > 0 ? live.occurredAt : audited.occurredAt;
      // The row keeps the history's title (the same title function as the org timeline), so it does
      // not change name when the live record arrives; the live record's status is the fresher one.
      byId.set(live.id, {
        ...audited,
        subject: audited.subject ?? live.subject,
        startedBy: live.startedBy ?? audited.startedBy,
        outcome: live.outcome,
        statusLabel: live.statusLabel,
        tone: live.tone,
        occurredAt: latest,
        live: live.live,
      });
      continue;
    }
    // Settled cost scans and syncs are already in the audit history under their own rows.
    if (live.live && (live.live.source === 'audit' || live.live.source === 'sync') && !isLiveActive(live.live)) continue;
    if (!options.historyComplete && oldest && Date.parse(live.occurredAt) < Date.parse(oldest)) continue;
    byId.set(live.id, live);
  }
  return [...byId.values()].sort(compareEventsNewestFirst);
}
