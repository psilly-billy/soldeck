'use client';

/**
 * Activity tab: the history of this project and environment, on the shared
 * `ActivityTimeline`. It merges the audit history from GET /api/activity with the
 * live records the workspace already polls (structural changes, Deployments,
 * Operations, teardowns, cost scans, syncs). Work in flight stays actionable at the
 * top through `LiveItemCard`, also with "Show each step separately" on; the list reports the items it
 * shows (`useReportShownInFull`), and the live bar above the tabs shows those as a summary only, so a
 * preview and its buttons appear once. Selecting a row opens it in the one inspector, which the workspace
 * renders (`?inspect=operation:{id}`, `deployment:{id}` or `activity:{auditEntryId}`).
 *
 * Accepts `?tab=activity&category=<key>` on the workspace URL; the legacy `&operationId=<id>` still
 * opens the Operation in the inspector.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { ArrowUpRight, LoaderCircle } from 'lucide-react';
import { ActivityTimeline } from '@/components/activity/activity-timeline';
import { activityEventFromLiveItem, liveItemCategory, mergeLiveAndHistory } from '@/components/activity/live-events';
import { inspectEvent, isEventInspected, useInspector } from '@/components/activity/use-inspector';
import { useActivityFeed } from '@/components/activity/use-activity-feed';
import { activityHref, withWorkspaceEnvironment } from '@/lib/activity';
import { isActivityCategory, type ActivityCategory } from '@/lib/audit-labels';
import { LiveItemCard } from './live-activity';
import { isLiveActive, type LiveItem } from './model';
import { Panel, SectionHeader } from './primitives';
import { useWorkspace } from './workspace-context';
import { useReportShownInFull } from './shown-in-full';

export { AuditItemRows } from './billing-tab';

function readUrlFocus(): { category?: ActivityCategory } {
  if (typeof window === 'undefined') return {};
  try {
    const category = new URL(window.location.href).searchParams.get('category') ?? '';
    return isActivityCategory(category) ? { category } : {};
  } catch {
    return {};
  }
}

function InProgress({ items, focus }: { items: LiveItem[]; focus: { id: string; nonce: number } | null }) {
  const [toggled, setToggled] = useState<Readonly<Record<string, boolean>>>({});
  const focusId = focus?.id ?? null;
  // Every request opens the item again, also one the person collapsed after an earlier request.
  useEffect(() => {
    if (focus) setToggled(current => ({ ...current, [focus.id]: true }));
  }, [focus]);
  // The live bar shows these items as a summary only, so each appears in full once on the page.
  useReportShownInFull(items.map(item => item.id));
  if (items.length === 0) return null;
  const isOpen = (item: LiveItem) =>
    toggled[item.id] ?? (item.phase === 'needs_confirmation' || item.phase === 'recovery_required');
  return (
    <section className="grid gap-3" aria-label="In progress">
      <SectionHeader
        title="In progress"
        count={items.length}
        description="Work running now or waiting for you. Approvals and recovery stay here until they settle."
        icon={<LoaderCircle size={15} className="animate-spin text-muted-foreground motion-reduce:animate-none" aria-hidden="true" />}
      />
      <Panel className="overflow-hidden">
        <ul className="divide-y divide-border">
          {items.map(item => (
            <LiveItemCard
              key={item.id}
              item={item}
              open={isOpen(item)}
              focused={item.id === focusId}
              onToggle={() => setToggled(current => ({ ...current, [item.id]: !isOpen(item) }))}
            />
          ))}
        </ul>
      </Panel>
    </section>
  );
}

/** History of this project and environment, with work in flight on top. */
export function ActivityTab() {
  const {
    target, environment, liveItems, auditEntries, activeItems, activityFocus,
  } = useWorkspace();
  const inspector = useInspector();
  const openInspector = inspector.open;
  const urlFocus = useRef(readUrlFocus());
  const [category, setCategory] = useState<ActivityCategory>(urlFocus.current.category ?? 'all');
  const [raw, setRaw] = useState(false);
  const [focusItem, setFocusItem] = useState<{ id: string; nonce: number } | null>(null);
  const sectionRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef(activeItems);
  activeRef.current = activeItems;

  /* Requests from the live bar, the header button, and resource sheets. */
  useEffect(() => {
    if (!activityFocus) return;
    if (activityFocus.category) setCategory(activityFocus.category);
    else if (activityFocus.itemId) {
      // A request to show one item must not land on a filter that hides it.
      const item = activeRef.current.find(entry => entry.id === activityFocus.itemId);
      if (item) setCategory(current => (current === 'all' || liveItemCategory(item) === current ? current : 'all'));
    }
    if (activityFocus.operationId) openInspector({ kind: 'operation', id: activityFocus.operationId });
    setFocusItem(activityFocus.itemId ? { id: activityFocus.itemId, nonce: activityFocus.nonce } : null);
    const node = sectionRef.current;
    if (node && typeof node.scrollIntoView === 'function') {
      const reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      node.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
    }
  }, [activityFocus, openInspector]);

  // Project-level events (sync, IAM, billing) carry no environment, so the feed is scoped
  // to the project and narrowed to this environment below.
  const feed = useActivityFeed(
    { cloudTargetId: target.id, category, raw },
    { refreshKey: `${auditEntries[0]?.id ?? ''}|${activeItems.length}` },
  );

  const scope = useMemo(() => ({
    cloudTargetId: target.id,
    projectId: target.projectId,
    projectName: target.displayName,
    environmentId: environment.id,
    environmentName: environment.name,
  }), [environment.id, environment.name, target.displayName, target.id, target.projectId]);

  const inFlight = useMemo(
    () => activeItems.filter(item => category === 'all' || liveItemCategory(item) === category),
    [activeItems, category],
  );

  // Until the first page of history arrives, show the loading state: merging live records into an
  // empty history would show rows that then change or move when the history lands.
  const historyPending = feed.loading && feed.events.length === 0 && !feed.error;
  const events = useMemo(() => {
    if (historyPending) return [];
    const history = feed.events
      .filter(event => !event.environment || event.environment.id === environment.id)
      .map(event => withWorkspaceEnvironment(event, target.id, environment.id));
    if (raw) return history;
    const settled = liveItems.filter(item => !isLiveActive(item)).map(item => activityEventFromLiveItem(item, scope));
    const activeIds = new Set(activeItems.map(item => activityEventFromLiveItem(item, scope).id));
    return mergeLiveAndHistory(settled, history, { category, historyComplete: !feed.nextCursor })
      // Work in flight is listed under "In progress", not twice.
      .filter(event => !activeIds.has(event.id));
  }, [activeItems, category, environment.id, feed.events, feed.nextCursor, historyPending, liveItems, raw, scope, target.id]);

  const selectedId = events.find(event => isEventInspected(event, inspector))?.id ?? null;

  const viewAll = activityHref({ cloudTargetId: target.id, environmentId: environment.id });

  return (
    <div ref={sectionRef} className="grid max-w-4xl scroll-mt-4 gap-6">
      {/* Also with "Show each step separately" on: work waiting for the person must stay reachable. */}
      <InProgress items={inFlight} focus={focusItem} />

      <ActivityTimeline
        scope="project"
        title="Activity"
        description={`What happened in ${environment.name}, plus project-wide events such as syncs, access and billing (tagged Project).`}
        events={events}
        category={category}
        onCategoryChange={setCategory}
        raw={raw}
        onRawChange={setRaw}
        onSelect={inspectEvent}
        selectedId={selectedId}
        loading={historyPending || (feed.loading && events.length === 0)}
        error={feed.error}
        onRetry={feed.reload}
        hasMore={Boolean(feed.nextCursor)}
        loadingMore={feed.loadingMore}
        onLoadMore={feed.loadMore}
        emptyDescription="Every deployment, Operation, and configuration change in this project is recorded here as it happens."
        actions={(
          <Link
            href={viewAll}
            className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            View all activity
            <ArrowUpRight size={12} aria-hidden="true" />
          </Link>
        )}
      />
    </div>
  );
}
