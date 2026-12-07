'use client';

/**
 * The org-wide Activity page: the shared timeline in org scope, plus Project →
 * Environment, category, outcome, action, and date filters. Filters live in the URL:
 * `/activity?projectId=&environmentId=&category=&outcome=&action=&from=&to=&raw=1`, next to the
 * inspector's `inspect=kind:id`. A legacy `operationId=` opens the Operation and is rewritten
 * to `inspect=operation:{id}`.
 */
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { ListFilter } from 'lucide-react';
import type { AuditLogFilterOptions } from '@soldeck/core';
import { maskValue, useSensitivePreferences } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import {
  EMPTY_ACTIVITY_FILTERS, activityPageQuery, type ActivityFilters, type ActivityPage,
} from '@/lib/activity';
import {
  actionsForCategory, actionsWithSameLabel, auditActionCategory, auditActionFilterLabel, auditOutcomeLabel, type ActivityCategory,
} from '@/lib/audit-labels';
import {
  INSPECT_PARAM, LEGACY_OPERATION_PARAM, parseInspectParam, readableInspectQuery, serializeInspectTarget,
} from '@/lib/inspect-url';
import { ActivityTimeline } from './activity-timeline';
import { InspectorSheet } from './inspector';
import { useActivityFeed } from './use-activity-feed';
import { inspectEvent, isEventInspected, useInspector } from './use-inspector';

const LEGACY_INTERNAL_ACTIONS = new Set(['application_created', 'application_renamed', 'application_deleted']);

type ProjectOption = AuditLogFilterOptions['cloudTargets'][number];

/**
 * A project that was disconnected and connected again has several records with the
 * same project ID. The disconnect date tells the old records apart.
 */
export function projectOptionLabel(target: ProjectOption, hideProjectIds = false): string {
  const idText = hideProjectIds ? maskValue(target.projectId) : target.projectId;
  const name = target.displayName && target.displayName !== target.projectId
    ? `${idText} (${target.displayName})`
    : idText;
  if (!target.disconnectedAt) return name;
  const when = new Date(target.disconnectedAt);
  return Number.isNaN(when.getTime())
    ? `${name} · disconnected`
    : `${name} · disconnected ${when.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/**
 * One option per GCP project. A project that was disconnected and connected again keeps its
 * current record; older records of the same project are folded into it. A project that is only
 * disconnected keeps its newest record, labelled as disconnected.
 */
export function dedupeProjectOptions(targets: readonly ProjectOption[]): ProjectOption[] {
  const byProject = new Map<string, ProjectOption>();
  const rank = (target: ProjectOption) => (target.disconnectedAt ? new Date(target.disconnectedAt).getTime() || 0 : Number.POSITIVE_INFINITY);
  for (const target of targets) {
    const key = target.projectId || target.id;
    const current = byProject.get(key);
    if (!current || rank(target) > rank(current)) byProject.set(key, target);
  }
  return [...byProject.values()];
}

/** The one value the Action filter uses for every action with the same label. */
export function canonicalAction(action: string): string {
  return action ? actionsWithSameLabel(action)[0] ?? action : '';
}

/**
 * Keeps the URL in step with the filters without a navigation. The inspector's `inspect` stays;
 * a legacy `operationId` becomes `inspect=operation:{id}`.
 */
function writeUrl(filters: ActivityFilters) {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  try {
    const url = new URL(window.location.href);
    const params = new URLSearchParams(activityPageQuery({ ...filters, operationId: '' }));
    const inspect = parseInspectParam(url.searchParams);
    if (inspect?.legacy) params.set(INSPECT_PARAM, serializeInspectTarget({ kind: 'operation', id: inspect.id }));
    else if (url.searchParams.get(INSPECT_PARAM)) params.set(INSPECT_PARAM, url.searchParams.get(INSPECT_PARAM)!);
    params.delete(LEGACY_OPERATION_PARAM);
    const query = readableInspectQuery(params.toString());
    window.history.replaceState(window.history.state, '', `${url.pathname}${query ? `?${query}` : ''}${url.hash}`);
  } catch {
    // Synthetic test URLs cannot always be replaced.
  }
}

/** `datetime-local` inputs need `YYYY-MM-DDTHH:mm`; ISO values from links are converted to local time. */
function toLocalInput(value: string): string {
  if (!value || /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return value;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export interface OrgActivityProps {
  /** Filters read from the page URL. */
  initialFilters?: Partial<ActivityFilters>;
  /** Projects, environments, actions, and outcomes to offer in the filters. */
  filterOptions: AuditLogFilterOptions;
  /** First page for `initialFilters`, rendered without a client fetch. */
  initialPage?: ActivityPage | null;
}

export function OrgActivity({ initialFilters, filterOptions, initialPage = null }: OrgActivityProps) {
  const { hideProjectIds } = useSensitivePreferences();
  const start = useMemo<ActivityFilters>(() => {
    const merged = { ...EMPTY_ACTIVITY_FILTERS, ...initialFilters };
    return { ...merged, from: toLocalInput(merged.from), to: toLocalInput(merged.to) };
  }, [initialFilters]);
  /** What the form shows. */
  const [draft, setDraft] = useState<ActivityFilters>(start);
  /** What the timeline shows. */
  const [applied, setApplied] = useState<ActivityFilters>(start);
  const inspector = useInspector();

  const feedFilters = useMemo(() => ({
    cloudTargetId: applied.cloudTargetId,
    environmentId: applied.environmentId,
    category: applied.category,
    outcome: applied.outcome,
    action: applied.action,
    from: applied.from,
    to: applied.to,
    raw: applied.raw,
  }), [applied]);
  const feed = useActivityFeed(feedFilters, { initialPage });

  const apply = useCallback((next: ActivityFilters) => {
    setApplied(next);
    writeUrl(next);
  }, []);

  useEffect(() => {
    writeUrl(applied);
  }, [applied]);

  const [filtersOpen, setFiltersOpen] = useState(false);

  const allProjects = useMemo(() => {
    const byId = new Map<string, ProjectOption>();
    for (const target of filterOptions.cloudTargets) {
      if (!byId.has(target.id)) byId.set(target.id, target);
    }
    return [...byId.values()];
  }, [filterOptions.cloudTargets]);
  const uniqueProjects = useMemo(() => {
    const deduped = dedupeProjectOptions(allProjects);
    // A record picked by a link (an older connection) stays selectable.
    const selected = allProjects.find(target => target.id === draft.cloudTargetId);
    return selected && !deduped.includes(selected) ? [...deduped, selected] : deduped;
  }, [allProjects, draft.cloudTargetId]);

  const projectLabelById = useMemo(
    () => new Map(allProjects.map(target => [target.id, target.projectId || target.displayName])),
    [allProjects],
  );
  const disconnectedProjectIds = useMemo(
    () => new Set(allProjects.filter(target => target.disconnectedAt).map(target => target.id)),
    [allProjects],
  );

  const visibleEnvironments = useMemo(() => {
    const byId = new Map<string, { id: string; label: string }>();
    for (const env of filterOptions.environments) {
      if (draft.cloudTargetId && env.cloudTargetId !== draft.cloudTargetId) continue;
      if (byId.has(env.id)) continue;
      // The GCP project ID is unique; display names such as "Development" repeat across projects.
      const rawProjectId = env.projectId || (env.cloudTargetId ? projectLabelById.get(env.cloudTargetId) : undefined);
      const projectLabel = rawProjectId
        ? (hideProjectIds ? (env.projectName && env.projectName !== rawProjectId ? env.projectName : maskValue(rawProjectId)) : rawProjectId)
        : env.projectName;
      const disconnected = env.cloudTargetId ? disconnectedProjectIds.has(env.cloudTargetId) : false;
      byId.set(env.id, {
        id: env.id,
        label: (projectLabel ? `${projectLabel} / ${env.name}` : env.name) + (disconnected ? ' (disconnected)' : ''),
      });
    }
    return [...byId.values()];
  }, [filterOptions.environments, draft.cloudTargetId, projectLabelById, disconnectedProjectIds, hideProjectIds]);

  const sortedActions = useMemo(() => {
    const inCategory = draft.category === 'all' ? null : new Set(actionsForCategory(draft.category));
    const byLabel = new Map<string, { value: string; label: string }>();
    for (const value of new Set(filterOptions.actions)) {
      if (LEGACY_INTERNAL_ACTIONS.has(value)) continue;
      if (inCategory && !inCategory.has(value) && !(draft.category === 'infrastructure' && auditActionCategory(value) === 'infrastructure')) continue;
      // One option per outcome: "Sync project" covers the request and its result.
      const label = auditActionFilterLabel(value);
      if (!byLabel.has(label)) byLabel.set(label, { value: canonicalAction(value), label });
    }
    return [...byLabel.values()].sort((a, b) => a.label.localeCompare(b.label) || a.value.localeCompare(b.value));
  }, [filterOptions.actions, draft.category]);

  const sortedOutcomes = useMemo(
    () => [...new Set(filterOptions.outcomes)]
      .map(value => ({ value, label: auditOutcomeLabel(value) }))
      .sort((a, b) => a.label.localeCompare(b.label) || a.value.localeCompare(b.value)),
    [filterOptions.outcomes],
  );

  function handleProjectChange(cloudTargetId: string) {
    setDraft(prev => {
      const envStillMatches = !cloudTargetId || !prev.environmentId || filterOptions.environments.some(
        env => env.id === prev.environmentId && env.cloudTargetId === cloudTargetId,
      );
      return { ...prev, cloudTargetId, environmentId: envStillMatches ? prev.environmentId : '' };
    });
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    apply({ ...draft });
  }

  function handleReset() {
    setDraft(EMPTY_ACTIVITY_FILTERS);
    apply(EMPTY_ACTIVITY_FILTERS);
  }

  /* Chips and the raw toggle apply at once and keep the form in step. */
  function setCategory(category: ActivityCategory) {
    const keepAction = !draft.action || category === 'all' || auditActionCategory(draft.action) === category;
    const next = { ...applied, category, action: keepAction ? applied.action : '' };
    setDraft(prev => ({ ...prev, category, action: keepAction ? prev.action : '' }));
    apply(next);
  }

  function setRaw(raw: boolean) {
    setDraft(prev => ({ ...prev, raw }));
    apply({ ...applied, raw });
  }

  const selectedId = feed.events.find(event => isEventInspected(event, inspector))?.id ?? null;
  const activeFilterCount = [applied.cloudTargetId, applied.environmentId, applied.outcome, applied.action, applied.from, applied.to]
    .filter(Boolean).length;

  return (
    <div className="grid min-w-0 gap-6">
      {/* Small screens: the form folds behind one button so the timeline starts near the top. */}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="justify-self-start sm:hidden"
        aria-expanded={filtersOpen}
        aria-controls="activity-filters"
        onClick={() => setFiltersOpen(open => !open)}
      >
        <ListFilter aria-hidden="true" />
        {activeFilterCount ? `Filters (${activeFilterCount})` : 'Filters'}
      </Button>
      <form
        id="activity-filters"
        onSubmit={handleSubmit}
        aria-label="Filter activity"
        className={filtersOpen ? 'registration grid min-w-0 gap-4' : 'registration hidden min-w-0 gap-4 sm:grid'}
      >
        <h2 className="flex items-center gap-2"><ListFilter size={16} className="text-primary" aria-hidden="true" />Filter activity</h2>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <label>
            <span>Project</span>
            <NativeSelect className="min-w-0 w-full" value={draft.cloudTargetId} onChange={event => handleProjectChange(event.target.value)}>
              <option value="">All projects</option>
              {uniqueProjects.map(target => (
                <option key={target.id} value={target.id}>{projectOptionLabel(target, hideProjectIds)}</option>
              ))}
            </NativeSelect>
          </label>

          <label>
            <span>Environment</span>
            <NativeSelect
              className="min-w-0 w-full"
              value={draft.environmentId}
              onChange={event => setDraft(prev => ({ ...prev, environmentId: event.target.value }))}
            >
              <option value="">All environments</option>
              {visibleEnvironments.map(env => <option key={env.id} value={env.id}>{env.label}</option>)}
            </NativeSelect>
          </label>

          <label>
            <span>Action</span>
            <NativeSelect
              className="min-w-0 w-full"
              value={canonicalAction(draft.action)}
              onChange={event => setDraft(prev => ({ ...prev, action: event.target.value }))}
            >
              <option value="">All actions</option>
              {draft.action && !sortedActions.some(action => action.value === canonicalAction(draft.action)) && (
                <option value={canonicalAction(draft.action)}>{auditActionFilterLabel(draft.action)}</option>
              )}
              {sortedActions.map(action => <option key={action.value} value={action.value}>{action.label}</option>)}
            </NativeSelect>
          </label>

          <label>
            <span>Outcome</span>
            <NativeSelect
              className="min-w-0 w-full"
              value={draft.outcome}
              onChange={event => setDraft(prev => ({ ...prev, outcome: event.target.value }))}
            >
              <option value="">All outcomes</option>
              {draft.outcome && !sortedOutcomes.some(outcome => outcome.value === draft.outcome) && (
                <option value={draft.outcome}>{auditOutcomeLabel(draft.outcome)}</option>
              )}
              {sortedOutcomes.map(outcome => <option key={outcome.value} value={outcome.value}>{outcome.label}</option>)}
            </NativeSelect>
          </label>

          <label>
            <span>From</span>
            <Input type="datetime-local" value={draft.from} onChange={event => setDraft(prev => ({ ...prev, from: event.target.value }))} />
          </label>

          <label>
            <span>To</span>
            <Input type="datetime-local" value={draft.to} onChange={event => setDraft(prev => ({ ...prev, to: event.target.value }))} />
          </label>

          <div className="flex items-end gap-2">
            <Button type="submit" disabled={feed.loading}>{feed.loading ? 'Filtering…' : 'Apply filters'}</Button>
            <Button type="button" variant="outline" disabled={feed.loading} onClick={handleReset}>Reset</Button>
          </div>
        </div>
      </form>

      <ActivityTimeline
        scope="org"
        title="All activity"
        description="Select a row for details."
        events={feed.events}
        category={applied.category}
        onCategoryChange={setCategory}
        raw={applied.raw}
        onRawChange={setRaw}
        onSelect={inspectEvent}
        selectedId={selectedId}
        loading={feed.loading}
        error={feed.error}
        onRetry={feed.reload}
        hasMore={Boolean(feed.nextCursor)}
        loadingMore={feed.loadingMore}
        onLoadMore={feed.loadMore}
        emptyDescription="No activity matches these filters. Change or reset the filters to see more."
      />

      <InspectorSheet
        request={inspector.request}
        hint={inspector.hint}
        local={inspector.local}
        onClose={inspector.close}
        onChanged={() => feed.reload()}
      />
    </div>
  );
}
