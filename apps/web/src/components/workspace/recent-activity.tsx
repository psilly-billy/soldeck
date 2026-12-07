'use client';

/**
 * The last few things that happened in this environment, for the Overview. Built on the same
 * pieces as the Activity tab (`useActivityFeed`, live records, `mergeLiveAndHistory`), shown
 * as a compact list with a link to the full timeline.
 */
import { useMemo } from 'react';
import { History } from 'lucide-react';
import type { ActivityTimelineEvent } from '@/components/activity/activity-timeline';
import { activityEventFromLiveItem, mergeLiveAndHistory } from '@/components/activity/live-events';
import { useActivityFeed } from '@/components/activity/use-activity-feed';
import { inspectEvent } from '@/components/activity/use-inspector';
import { RelativeTime } from '@/components/relative-time';
import { Sensitive } from '@/components/sensitive';
import { StartedByText } from '@/components/started-by';
import { Button } from '@/components/ui/button';
import { isLiveActive } from './model';
import { EmptyState, InlineAlert, Panel, SectionHeader, StatusPill } from './primitives';
import { useWorkspace } from './workspace-context';

export const RECENT_ACTIVITY_LIMIT = 5;

export function RecentActivity({ limit = RECENT_ACTIVITY_LIMIT }: { limit?: number }) {
  const { target, environment, liveItems, auditEntries, activeItems, openActivity, setTab } = useWorkspace();
  const feed = useActivityFeed(
    { cloudTargetId: target.id, category: 'all', raw: false },
    { refreshKey: `${auditEntries[0]?.id ?? ''}|${activeItems.length}`, pageSize: 10 },
  );

  // Show the loading state until the first page of history arrives, so rows don't change or move.
  const historyPending = feed.loading && feed.events.length === 0 && !feed.error;
  const events = useMemo(() => {
    if (historyPending) return [];
    const scope = {
      cloudTargetId: target.id,
      projectId: target.projectId,
      projectName: target.displayName,
      environmentId: environment.id,
      environmentName: environment.name,
    };
    const history = feed.events.filter(event => !event.environment || event.environment.id === environment.id);
    const live = liveItems.map(item => activityEventFromLiveItem(item, scope));
    return mergeLiveAndHistory(live, history, { category: 'all', historyComplete: !feed.nextCursor }).slice(0, limit);
  }, [environment.id, environment.name, feed.events, feed.nextCursor, historyPending, limit, liveItems, target.displayName, target.id, target.projectId]);

  /**
   * Opens a row in the inspector, in place. Live work that is still running (or waiting for a typed
   * confirmation) opens on the Activity tab instead, where its card holds the confirmation form.
   */
  function open(event: ActivityTimelineEvent) {
    if (!event.operationId && event.live && isLiveActive(event.live)) openActivity({ itemId: event.live.id });
    else inspectEvent(event);
  }

  return (
    <section className="grid content-start gap-3" aria-label="Recent activity">
      <SectionHeader
        title="Recent activity"
        icon={<History size={15} className="text-muted-foreground" aria-hidden="true" />}
        actions={(
          <Button type="button" variant="ghost" size="xs" onClick={() => setTab('activity')}>
            View all activity
          </Button>
        )}
      />
      {feed.error && events.length === 0 && (
        <InlineAlert title="Could not load activity">{feed.error}</InlineAlert>
      )}
      {events.length === 0 ? (
        historyPending || feed.loading ? (
          <Panel className="grid gap-2 p-4" aria-busy="true">
            {[0, 1, 2].map(index => <span key={index} className="h-8 animate-pulse rounded-lg bg-muted/70" />)}
          </Panel>
        ) : feed.error ? null : (
          <EmptyState
            icon={<History size={18} aria-hidden="true" />}
            title="No activity yet"
            description="Deployments, Operations and changes in this environment show up here as they happen."
          />
        )
      ) : (
        <Panel className="overflow-hidden">
          <ul className="divide-y divide-border">
            {events.map(event => (
              <li key={event.id}>
                <button
                  type="button"
                  onClick={() => open(event)}
                  className="flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-muted/40 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:px-5"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] text-foreground">
                      {event.title}
                      {event.subject && <>{' '}<span className="ml-1 font-mono text-[12px] text-foreground/80">{event.subject}</span></>}
                    </span>
                    <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
                      {(event.startedBy || event.actor) && <>
                        {event.startedBy
                          ? <StartedByText startedBy={event.startedBy} interactive={false} className="truncate" />
                          : event.actor?.includes('@')
                            ? <Sensitive value={event.actor} what="email address" interactive={false} className="truncate" />
                            : <span className="truncate">{event.actor}</span>}
                        <span aria-hidden="true">·</span>
                      </>}
                      {!event.environment && event.project && (
                        <><span title="Happened at the project level, not in one environment.">Project</span><span aria-hidden="true">·</span></>
                      )}
                      <RelativeTime value={event.occurredAt} />
                    </span>
                  </span>
                  <StatusPill tone={event.tone} className="shrink-0">{event.statusLabel}</StatusPill>
                </button>
              </li>
            ))}
          </ul>
        </Panel>
      )}
    </section>
  );
}
