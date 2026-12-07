'use client';

/**
 * The one Activity timeline, used by the project Activity tab and the org-wide
 * /activity page: day-grouped rows, category chips, a raw audit entries toggle,
 * loading, empty, and error states, and "load more" pagination.
 *
 * Selecting a row is up to the caller; both pages open it in the one inspector
 * (`inspector.tsx`, through `inspectEvent` in `use-inspector.ts`).
 */
import { useId, type ReactNode } from 'react';
import Link from 'next/link';
import { ArrowUpRight, History, LoaderCircle } from 'lucide-react';
import { cn } from 'cn';
import { RelativeTime, useNow } from '@/components/relative-time';
import { Sensitive, useSensitivePreferences } from '@/components/sensitive';
import { StartedByText } from '@/components/started-by';
import { Button } from '@/components/ui/button';
import { projectLabel, removedSuffix, type ActivityEvent, type ActivityTone } from '@/lib/activity';
import { ACTIVITY_CATEGORIES, ACTIVITY_CATEGORY_LABELS, type ActivityCategory } from '@/lib/audit-labels';
import { parseTimestamp } from '@/lib/time';
import { FilterChips } from '@/components/workspace/live-activity';
import type { LiveItem } from '@/components/workspace/model';
import { EmptyState, InlineAlert, Panel, StatusPill } from '@/components/workspace/primitives';

/** A timeline row. Project scope attaches the live record for work Soldeck is tracking. */
export type ActivityTimelineEvent = ActivityEvent & { live?: LiveItem };

/* Static dots: a `queued` outcome in the record is history, not work in flight. */
const TIMELINE_DOT: Record<ActivityTone, string> = {
  success: 'bg-success',
  progress: 'bg-primary',
  warning: 'bg-warning',
  danger: 'bg-destructive',
  neutral: 'bg-muted-foreground/50',
  info: 'bg-info',
};

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** `Today`, `Yesterday`, then a calendar date. Falls back to a UTC date before the client clock is known. */
function dayLabel(date: Date, now: number): string {
  if (!now) return date.toISOString().slice(0, 10);
  const today = new Date(now);
  const days = Math.round((startOfDay(today) - startOfDay(date)) / 86400000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return date.toLocaleDateString(undefined, {
    weekday: 'short', day: 'numeric', month: 'short',
    year: date.getFullYear() === today.getFullYear() ? undefined : 'numeric',
  });
}

function groupByDay<T extends { occurredAt: string }>(events: readonly T[], now: number): { label: string; events: T[] }[] {
  const groups: { label: string; events: T[] }[] = [];
  for (const event of events) {
    const date = parseTimestamp(event.occurredAt);
    const label = date ? dayLabel(date, now) : 'Unknown date';
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.events.push(event);
    else groups.push({ label, events: [event] });
  }
  return groups;
}

const LINK = 'rounded text-foreground underline decoration-foreground/30 underline-offset-2 transition-colors hover:decoration-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring';

function TimelineRow({ event, scope, last, selected, onSelect, projectIds }: {
  event: ActivityTimelineEvent; scope: 'org' | 'project'; last: boolean; selected: boolean; onSelect: () => void;
  /** Every project ID on the page, to recognise a subject that is one. */
  projectIds?: ReadonlySet<string>;
}) {
  const { hideProjectIds } = useSensitivePreferences();
  const project = projectLabel(event.project);
  const projectIsId = Boolean(project && event.project?.projectId && project === event.project.projectId);
  // An application is named after its project by default, so the subject can be the project ID.
  const subjectIsProjectId = Boolean(event.subject
    && (event.subject === event.project?.projectId || projectIds?.has(event.subject)));
  const spokenSubject = event.subject && !(subjectIsProjectId && hideProjectIds) ? ` ${event.subject}` : '';
  const environmentDeleted = Boolean(event.environment && (event.environment.deleted || !event.environment.name));
  const environmentName = event.environment
    ? (environmentDeleted ? 'Deleted environment' : event.environment.name)
    : null;
  const isOperation = Boolean(event.operationId);
  // The page behind "Open" is gone: name it as plain text instead of a link that 404s.
  const resourceRemoved = Boolean(event.resourceRemoved && !event.resourceHref && !isOperation);
  const removedScope = event.hrefRemoved ? ` ${removedSuffix(event.hrefRemoved)}` : '';
  return (
    <li className="grid grid-cols-[4rem_0.75rem_minmax(0,1fr)] gap-x-3" data-event-id={event.id}>
      <RelativeTime value={event.occurredAt} mode="clock" className="pt-1.5 text-right text-[11px] leading-5 text-muted-foreground" />
      <span className="relative flex justify-center" aria-hidden="true">
        {!last && <span className="absolute bottom-0 top-4 w-px bg-border" />}
        <span className={cn('relative mt-[11px] size-2 rounded-full ring-4 ring-card', TIMELINE_DOT[event.tone])} />
      </span>
      <div className={cn('min-w-0', !last && 'pb-2')}>
        <button
          type="button"
          onClick={onSelect}
          aria-haspopup="dialog"
          aria-current={selected || undefined}
          aria-label={`${event.title}${spokenSubject}, ${event.statusLabel}. ${isOperation ? 'Open Operation' : 'Show details'}.`}
          className={cn(
            '-mx-2 block w-[calc(100%+1rem)] rounded-lg px-2 py-1 text-left transition-colors hover:bg-muted/50',
            'focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-ring',
            selected && 'bg-muted/60',
          )}
        >
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 text-[13px] leading-5 text-foreground">
              {event.title}
              {event.subject && (
                <>
                  {' '}
                  <span className="break-all rounded-md bg-muted px-1 py-0.5 font-mono text-[11.5px] text-foreground/90">
                    {subjectIsProjectId
                      ? <Sensitive value={event.subject} what="project ID" kind="project-id" interactive={false} />
                      : event.subject}
                  </span>
                </>
              )}
            </span>
            {/* The pill keeps its tone, without the in-flight pulse. */}
            <StatusPill tone={event.tone} className="h-5 px-1.5 text-[10.5px] [&_.animate-ping]:hidden">
              {event.statusLabel}
            </StatusPill>
          </span>
          <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
            {(event.startedBy || event.actor) && (
              <>
                {event.startedBy
                  ? <StartedByText startedBy={event.startedBy} interactive={false} className="break-all" />
                  : event.actor?.includes('@')
                    ? <Sensitive value={event.actor} what="email address" interactive={false} className="break-all" />
                    : <span className="break-all">{event.actor}</span>}
                <span aria-hidden="true" className="text-muted-foreground/50">·</span>
              </>
            )}
            <span>{ACTIVITY_CATEGORY_LABELS[event.category]}</span>
            {scope === 'project' && !event.environment && event.project && (
              <>
                <span aria-hidden="true" className="text-muted-foreground/50">·</span>
                <span
                  className="rounded border border-border px-1 text-[10.5px] font-medium leading-4 text-muted-foreground"
                  title="Happened at the project level, not in one environment."
                  data-project-tag=""
                >
                  Project
                </span>
              </>
            )}
            {event.entries.length > 1 && (
              <>
                <span aria-hidden="true" className="text-muted-foreground/50">·</span>
                <span>{event.entries.length} steps recorded</span>
              </>
            )}
          </span>
        </button>
        {(scope === 'org' && (project || environmentName)) || (event.resourceHref && !isOperation) || resourceRemoved ? (
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 pb-1 text-xs text-muted-foreground">
            {scope === 'org' && environmentDeleted ? (
              <span>
                {project && event.href ? (
                  <>
                    <Link href={event.href} aria-label={projectIsId && hideProjectIds ? 'Project' : undefined} className={LINK}>
                      {projectIsId ? <Sensitive value={project} what="project ID" kind="project-id" interactive={false} /> : project}
                    </Link>
                    <span> / Deleted environment</span>
                  </>
                ) : (
                  <>
                    {projectIsId && project
                      ? <Sensitive value={project} what="project ID" kind="project-id" />
                      : project}{project && removedScope}
                    {project ? ' / ' : ''}Deleted environment
                  </>
                )}
              </span>
            ) : scope === 'org' && event.href && (project || environmentName) ? (
              <Link
                href={event.href}
                aria-label={projectIsId && hideProjectIds ? (environmentName ? `Project / ${environmentName}` : 'Project') : undefined}
                className={LINK}
              >
                {projectIsId && project ? (
                  <>
                    <Sensitive value={project} what="project ID" kind="project-id" interactive={false} />
                    {environmentName ? ` / ${environmentName}` : ''}
                  </>
                ) : [project, environmentName].filter(Boolean).join(' / ')}
              </Link>
            ) : scope === 'org' && !event.href && (project || environmentName) ? (
              <span data-removed-link={removedScope ? '' : undefined}>
                {projectIsId && project ? (
                  <>
                    <Sensitive value={project} what="project ID" kind="project-id" />
                    {environmentName ? ` / ${environmentName}` : ''}
                  </>
                ) : [project, environmentName].filter(Boolean).join(' / ')}{removedScope}
              </span>
            ) : null}
            {event.resourceHref && !isOperation && (
              <Link href={event.resourceHref} className={cn(LINK, 'inline-flex items-center gap-0.5')}>
                Open<ArrowUpRight size={11} aria-hidden="true" />
              </Link>
            )}
            {resourceRemoved && (
              <span data-removed-link="">
                {event.subject ?? (event.deploymentId ? 'Deployment' : 'Resource')} {removedSuffix(true)}
              </span>
            )}
          </p>
        ) : null}
      </div>
    </li>
  );
}

export interface ActivityTimelineProps {
  /** `org` rows name their project and environment and link to the workspace. */
  scope: 'org' | 'project';
  events: readonly ActivityTimelineEvent[];
  category: ActivityCategory;
  onCategoryChange: (category: ActivityCategory) => void;
  /** Optional counts shown on the category chips. */
  categoryCounts?: Partial<Record<ActivityCategory, number>>;
  /** True shows one row per audit entry instead of merged records. */
  raw: boolean;
  onRawChange: (raw: boolean) => void;
  onSelect: (event: ActivityTimelineEvent) => void;
  selectedId?: string | null;
  /** First load, no rows yet. */
  loading?: boolean;
  error?: string;
  onRetry?: () => void;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  title?: string;
  description?: ReactNode;
  /** Right-aligned header content, e.g. a "View all activity" link. */
  actions?: ReactNode;
  emptyDescription?: ReactNode;
  className?: string;
}

/** Day-grouped history with category chips, a raw toggle, and pagination. */
export function ActivityTimeline({
  scope, events, category, onCategoryChange, categoryCounts, raw, onRawChange, onSelect, selectedId,
  loading = false, error, onRetry, hasMore = false, loadingMore = false, onLoadMore,
  title = 'Activity', description, actions, emptyDescription, className,
}: ActivityTimelineProps) {
  const now = useNow(60000);
  const rawId = useId();
  const groups = groupByDay(events, now);
  const projectIds = new Set(events.flatMap(event => event.project?.projectId ? [event.project.projectId] : []));
  const filtered = category !== 'all';

  return (
    <section className={cn('grid min-w-0 grid-cols-[minmax(0,1fr)] content-start gap-3', className)} aria-label={title}>
      <div className="flex min-w-0 flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-sm font-semibold tracking-tight text-foreground">
            <History size={15} className="text-muted-foreground" aria-hidden="true" />
            {title}
          </h2>
          {description && <p className="mt-1 max-w-2xl text-[13px] leading-relaxed text-muted-foreground">{description}</p>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>

      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        {/* The chips scroll inside their own row at narrow widths instead of widening the page. */}
        <FilterChips<ActivityCategory>
          className="min-w-0"
          label="Filter by category"
          value={category}
          onChange={onCategoryChange}
          options={ACTIVITY_CATEGORIES.map(value => ({ value, label: ACTIVITY_CATEGORY_LABELS[value], count: categoryCounts?.[value] }))}
        />
        <label htmlFor={rawId} className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-muted-foreground">
          <input
            id={rawId}
            type="checkbox"
            checked={raw}
            onChange={event => onRawChange(event.target.checked)}
            className="size-3.5 accent-[var(--primary)]"
          />
          Show each step separately
        </label>
      </div>

      {error && (
        <InlineAlert title="Could not load activity">
          {error}
          {onRetry && (
            <>
              {' '}
              <Button type="button" variant="link" size="xs" className="h-auto px-0" onClick={onRetry}>Try again</Button>
            </>
          )}
        </InlineAlert>
      )}

      {events.length === 0 ? (
        loading ? (
          <Panel className="grid gap-3 px-4 py-5 sm:px-5" aria-busy="true">
            <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
              <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />Loading activity…
            </p>
            {[0, 1, 2].map(index => <span key={index} className="h-9 animate-pulse rounded-lg bg-muted/70" />)}
          </Panel>
        ) : error ? null : (
          <EmptyState
            icon={<History size={18} aria-hidden="true" />}
            title={filtered ? `No ${ACTIVITY_CATEGORY_LABELS[category].toLowerCase()} activity` : 'No activity yet'}
            description={filtered
              ? 'Switch to All to see everything that happened here.'
              : emptyDescription ?? 'Every deployment, Operation, and configuration change is recorded here as it happens.'}
          />
        )
      ) : (
        <Panel className="px-4 py-4 sm:px-5">
          <div className="grid gap-5">
            {groups.map(group => (
              <div key={group.label} className="grid gap-2">
                <h3 className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
                  {group.label}
                  <span className="h-px flex-1 bg-border" aria-hidden="true" />
                </h3>
                <ol className="grid">
                  {group.events.map((event, index) => (
                    <TimelineRow
                      key={event.id}
                      event={event}
                      scope={scope}
                      last={index === group.events.length - 1}
                      selected={selectedId === event.id}
                      onSelect={() => onSelect(event)}
                      projectIds={projectIds}
                    />
                  ))}
                </ol>
              </div>
            ))}
          </div>
          {hasMore && onLoadMore && (
            <div className="mt-4 flex justify-center border-t border-border pt-3">
              <Button type="button" variant="outline" size="sm" onClick={onLoadMore} disabled={loadingMore} aria-busy={loadingMore || undefined}>
                {loadingMore && <LoaderCircle className="animate-spin" aria-hidden="true" />}
                {loadingMore ? 'Loading…' : 'Load more'}
              </Button>
            </div>
          )}
        </Panel>
      )}
    </section>
  );
}
