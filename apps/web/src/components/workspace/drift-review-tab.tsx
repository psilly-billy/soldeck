'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  ArrowUpRight, CheckCircle2, Eye, GitCompareArrows, LoaderCircle, RefreshCw, Search, Wrench,
} from 'lucide-react';
import {
  isAutoResolvedBySoldeck, type DiscoveryComparison, type DriftReviewItem, type DriftReviewPage, type DriftReviewStatus,
} from '@soldeck/core';
import { RelativeTime } from '@/components/relative-time';
import { Button } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { Input } from '@/components/ui/input';
import { activityActorLabel } from '@/lib/activity';
import { errorMessage, fetchJson, isAbortError, sendJson } from '@/lib/api';
import { plainMessage } from '@/lib/plain-messages';
import {
  allowedDriftTransitions, correlationLabel, diffConfigurationFields, DONE_BY_SOLDECK_LABEL, DRIFT_CLASSIFICATION_LABEL,
  DRIFT_KIND_LABEL, DRIFT_STATUS_LABEL, DRIFT_STATUS_TONE, isSafeInternalHref,
} from './drift-review-model';
import { RESOURCE_KINDS } from './model';
import { openDriftCount, useOpenDrift } from './open-drift-context';
import { ConsoleLink, EmptyState, InlineAlert, KindIcon, Panel, SectionHeader, StatusPill } from './primitives';
import { useWorkspace } from './workspace-context';

type FilterStatus = 'all' | DriftReviewStatus;

const FILTERS: readonly { value: FilterStatus; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'open', label: 'Open' },
  { value: 'acknowledged', label: 'Acknowledged' },
  { value: 'investigating', label: 'Investigating' },
  { value: 'resolved', label: 'Resolved' },
];

/** Plural names of the resource types the latest comparison could not read, without repeats. */
export function unreadResourceTypes(comparison: DiscoveryComparison | null): string[] {
  const names = new Set<string>();
  for (const entry of comparison?.scopeResults ?? []) {
    if (entry.status !== 'unknown') continue;
    names.add(RESOURCE_KINDS[entry.resourceType]?.plural ?? entry.resourceType);
  }
  return [...names];
}

function listNames(names: readonly string[]): string {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * Changes detected outside Soldeck: the drift review queue. Shown as the Outside changes view of
 * the Map tab (`view=changes`). Only layout and wording live here; review actions keep their version checks, the
 * required resolution note, and the read-only rule for disconnected projects. Reviewing only changes
 * Soldeck's own records, so it is never gated on a Google permission.
 */
export function DriftReviewTab({ disconnected = false, showHeading = true }: {
  disconnected?: boolean;
  /** False when the surrounding view already shows the heading. */
  showHeading?: boolean;
}) {
  const { target, lastSyncedAt, notify } = useWorkspace();
  const openDrift = useOpenDrift();
  const [filter, setFilter] = useState<FilterStatus>('all');
  const [items, setItems] = useState<DriftReviewItem[]>([]);
  const [latestComparison, setLatestComparison] = useState<DiscoveryComparison | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [resolutionNote, setResolutionNote] = useState('');
  const [actionError, setActionError] = useState('');
  const generationRef = useRef(0);
  const paginationControllerRef = useRef<AbortController | null>(null);

  const reviewReason = disconnected ? 'Reconnect this GCP project from Projects to review outside changes.' : null;
  const canMutate = reviewReason === null;
  const unreadTypes = unreadResourceTypes(latestComparison);
  // Open items: the shared count the Map tab badge shows, or this list's own when it shows only open items.
  const openCount = openDriftCount(openDrift) ?? (filter === 'open' && !loading ? items.length : null);

  const load = useCallback(async (signal?: AbortSignal) => {
    const generation = ++generationRef.current;
    paginationControllerRef.current?.abort();
    paginationControllerRef.current = null;
    setLoadingMore(false);
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams({ limit: '50' });
      if (filter !== 'all') params.set('status', filter);
      const page = await fetchJson<DriftReviewPage>(
        `/api/cloud-targets/${encodeURIComponent(target.id)}/drift-review-items?${params.toString()}`,
        { signal },
      );
      if (signal?.aborted || generation !== generationRef.current) return;
      setItems(page.items);
      setNextCursor(page.nextCursor);
      setLatestComparison(page.latestComparison ?? null);
    } catch (loadErr) {
      if (!signal?.aborted && !isAbortError(loadErr) && generation === generationRef.current) {
        setError(errorMessage(loadErr, 'Could not load changes detected outside Soldeck.'));
      }
    } finally {
      if (!signal?.aborted && generation === generationRef.current) {
        setLoading(false);
      }
    }
  }, [filter, target.id]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => {
      controller.abort();
      paginationControllerRef.current?.abort();
    };
  }, [load, lastSyncedAt]);

  async function loadMore() {
    if (!nextCursor || loadingMore) return;
    const generation = generationRef.current;
    paginationControllerRef.current?.abort();
    const controller = new AbortController();
    paginationControllerRef.current = controller;
    setLoadingMore(true);
    try {
      const params = new URLSearchParams({ limit: '50', cursor: nextCursor });
      if (filter !== 'all') params.set('status', filter);
      const page = await fetchJson<DriftReviewPage>(
        `/api/cloud-targets/${encodeURIComponent(target.id)}/drift-review-items?${params.toString()}`,
        { signal: controller.signal },
      );
      if (controller.signal.aborted || generation !== generationRef.current) return;
      setItems(current => [...current, ...page.items]);
      setNextCursor(page.nextCursor);
      if (page.latestComparison !== undefined) setLatestComparison(page.latestComparison);
    } catch (moreErr) {
      if (!controller.signal.aborted && !isAbortError(moreErr) && generation === generationRef.current) {
        setActionError(errorMessage(moreErr, 'Could not load more changes.'));
      }
    } finally {
      if (generation === generationRef.current) {
        setLoadingMore(false);
      }
    }
  }

  async function transition(
    item: DriftReviewItem,
    action: 'acknowledge' | 'investigate' | 'resolve',
    note?: string,
  ) {
    if (!canMutate || busyId) return;
    if (action === 'resolve' && !note?.trim()) {
      setActionError('Enter a note explaining how you reviewed this change.');
      return;
    }
    setBusyId(item.id);
    setActionError('');
    try {
      const updated = await sendJson<DriftReviewItem>(
        `/api/drift-review-items/${encodeURIComponent(item.id)}/${action}`,
        { expectedVersion: item.version, ...(note ? { note: note.trim() } : {}) },
      );
      setItems(current => current.map(existing => existing.id === updated.id ? updated : existing));
      if (action === 'resolve') {
        setResolvingId(null);
        setResolutionNote('');
      }
      // Keep the open count on the Map tab, the Attention toggle and the Overview in step.
      openDrift?.reload();
      notify({
        tone: 'success',
        title: `Change marked ${DRIFT_STATUS_LABEL[updated.status].toLowerCase()}`,
        description: `${updated.identity.nativeName} (${updated.identity.region})`,
      });
    } catch (transitionErr) {
      const msg = errorMessage(transitionErr, 'Could not update the review status.');
      setActionError(msg);
      if (/version|conflict|stale|409/i.test(msg)) {
        void load();
      }
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="grid gap-5">
      <SectionHeader
        title={showHeading ? 'Changes detected outside Soldeck' : 'Review changes'}
        // The same open count as the Map tab badge, whichever status filter is selected.
        tag={openCount !== null ? (
          <span className="rounded-md bg-muted px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground">
            {openCount} open
          </span>
        ) : undefined}
        description="Resources added, removed or changed in GCP without Soldeck, found by comparing two full syncs in a row. If Soldeck couldn't read a resource type, it won't flag those resources as deleted."
        actions={
          <Button type="button" variant="outline" size="sm" disabled={loading} onClick={() => void load()}>
            <RefreshCw className={loading ? 'size-3.5 animate-spin' : 'size-3.5'} aria-hidden="true" />
            Refresh
          </Button>
        }
      />

      {unreadTypes.length > 0 && (
        <InlineAlert tone="info" title="Some resource types could not be read">
          Soldeck couldn&apos;t read {listNames(unreadTypes)} in the latest sync, so {unreadTypes.length === 1 ? 'that type was' : 'those types were'} skipped
          here. Soldeck won&apos;t flag them as deleted.
        </InlineAlert>
      )}

      {disconnected && (
        <InlineAlert tone="warning" title="Project disconnected">
          Past reviews stay readable, but you can&apos;t review changes while the project is disconnected.
        </InlineAlert>
      )}

      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter changes by review status">
        {FILTERS.map(option => (
          <Button
            key={option.value}
            type="button"
            size="sm"
            variant={filter === option.value ? 'default' : 'outline'}
            aria-pressed={filter === option.value}
            onClick={() => setFilter(option.value)}
          >
            {option.label}
          </Button>
        ))}
      </div>

      {error && (
        <InlineAlert tone="danger" title="Could not load changes">
          {error}
          <Button type="button" size="sm" variant="outline" className="ml-2" onClick={() => void load()}>Retry</Button>
        </InlineAlert>
      )}

      {actionError && <InlineAlert tone="danger" title="Review update failed">{actionError}</InlineAlert>}

      {loading ? (
        <Panel className="flex items-center gap-2.5 p-6 text-sm text-muted-foreground" aria-busy="true">
          <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
          Loading changes…
        </Panel>
      ) : items.length === 0 ? (
        <EmptyState
          icon={<GitCompareArrows className="size-5" aria-hidden="true" />}
          title={filter === 'all' ? 'No changes detected outside Soldeck' : `No ${DRIFT_STATUS_LABEL[filter].toLowerCase()} changes`}
          description="Changes appear here when two full syncs in a row see a resource added, removed or changed in GCP."
        />
      ) : (
        <ul className="grid gap-3">
          {items.map(item => {
            // A removed resource has no "after": one line says so instead of every field turning "Not set".
            const diffs = item.kind === 'removed' ? [] : diffConfigurationFields(item.before, item.after);
            const done = item.doneBySoldeck === true;
            // Shown to everyone; blocked with the reason for disconnected projects. A change
            // Soldeck made itself is closed by the sync, so it is never left to a person to review.
            const transitions = done ? [] : allowedDriftTransitions(item.status);
            const isBusy = busyId === item.id;
            const isResolving = resolvingId === item.id;

            return (
              <li key={item.id}>
                <Panel className="grid gap-3.5 p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="flex min-w-0 items-start gap-2.5">
                      <span className="mt-0.5 text-muted-foreground">
                        <KindIcon kind={item.identity.resourceType} />
                      </span>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate font-mono text-sm font-semibold text-foreground">
                            {item.identity.nativeName}
                          </span>
                          <StatusPill tone={DRIFT_STATUS_TONE[item.status]}>{DRIFT_STATUS_LABEL[item.status]}</StatusPill>
                          <StatusPill tone={item.kind === 'removed' ? 'danger' : item.kind === 'added' ? 'progress' : 'warning'}>
                            {DRIFT_KIND_LABEL[item.kind]}
                          </StatusPill>
                          {done ? (
                            <StatusPill tone="success">{DONE_BY_SOLDECK_LABEL}</StatusPill>
                          ) : (
                            <StatusPill tone={item.classification === 'soldeck_change_possible' ? 'neutral' : 'warning'}>
                              {DRIFT_CLASSIFICATION_LABEL[item.classification]}
                            </StatusPill>
                          )}
                        </div>
                        <p className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                          <span className="font-mono">{item.identity.region}</span>
                          <span aria-hidden="true">·</span>
                          <RelativeTime value={item.observedAt} prefix="Observed" />
                          {(item.status !== 'open' || item.updatedBy !== 'system') && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>Updated by {activityActorLabel(item.updatedBy)}</span>
                            </>
                          )}
                        </p>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {isSafeInternalHref(item.links.inspectHref) && (
                        <Link
                          href={item.links.inspectHref}
                          className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 text-xs font-medium text-foreground hover:bg-muted"
                        >
                          <Eye className="size-3.5" aria-hidden="true" />
                          Inspect
                        </Link>
                      )}
                      {isSafeInternalHref(item.links.remediationHref) && (
                        <Link
                          href={item.links.remediationHref}
                          className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 text-xs font-medium text-foreground hover:bg-muted"
                        >
                          <Wrench className="size-3.5" aria-hidden="true" />
                          Fix in Soldeck
                          <ArrowUpRight className="size-3" aria-hidden="true" />
                        </Link>
                      )}
                      <ConsoleLink href={item.links.consoleUrl} className="h-8 border border-border bg-card px-2.5" />
                    </div>
                  </div>

                  {item.kind === 'removed' && (
                    <p className="text-sm text-foreground" data-removed-line="">Deleted in Google Cloud.</p>
                  )}

                  {diffs.length > 0 && (
                    <div className="overflow-x-auto rounded-lg border border-border bg-muted/20">
                      <table className="w-full text-left text-xs">
                        <thead>
                          <tr className="border-b border-border text-muted-foreground">
                            <th className="px-3 py-1.5 font-medium">Field</th>
                            <th className="px-3 py-1.5 font-medium">Before</th>
                            <th className="px-3 py-1.5 font-medium">After</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-border font-mono">
                          {diffs.map(diff => (
                            <tr key={diff.field}>
                              <td className="px-3 py-1.5 font-sans text-foreground">{diff.label}</td>
                              <td className="px-3 py-1.5 text-muted-foreground">{diff.before}</td>
                              <td className="px-3 py-1.5 text-foreground">{diff.after}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  {done && (
                    <p className="text-xs leading-relaxed text-muted-foreground" data-done-by-soldeck="">
                      {isAutoResolvedBySoldeck(item) && <span className="font-medium text-foreground">Resolved automatically. </span>}
                      Soldeck made this change itself, so there is nothing to fix.
                      {item.status !== 'resolved' && ' The next sync closes it automatically.'}
                    </p>
                  )}

                  {item.correlations.length > 0 && (
                    <div className="rounded-lg border border-border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
                      <span className="font-medium text-foreground">Related Soldeck activity:</span>{' '}
                      {[...new Set(item.correlations.map(correlationLabel))].join(' · ')}
                    </div>
                  )}

                  {item.resolutionNote && (
                    <div className="rounded-lg border border-success/25 bg-success/5 px-3 py-2 text-xs text-foreground">
                      <span className="font-medium">Resolution note:</span> {plainMessage(item.resolutionNote)}
                    </div>
                  )}

                  {transitions.length > 0 && (
                    <div className="grid gap-2 border-t border-border pt-3">
                      <div className="flex flex-wrap items-center gap-2">
                        {transitions.includes('acknowledge') && (
                          <GatedButton type="button" size="sm" variant="outline" reason={reviewReason} disabled={isBusy}
                            onClick={() => void transition(item, 'acknowledge')}>
                            Acknowledge
                          </GatedButton>
                        )}
                        {transitions.includes('investigate') && (
                          <GatedButton type="button" size="sm" variant="outline" reason={reviewReason} disabled={isBusy}
                            onClick={() => void transition(item, 'investigate')}>
                            <Search className="size-3.5" aria-hidden="true" />
                            Investigate
                          </GatedButton>
                        )}
                        {transitions.includes('resolve') && !isResolving && (
                          <GatedButton type="button" size="sm" variant="outline" reason={reviewReason} disabled={isBusy} onClick={() => {
                            setResolvingId(item.id);
                            setResolutionNote('');
                            setActionError('');
                          }}>
                            <CheckCircle2 className="size-3.5" aria-hidden="true" />
                            Resolve…
                          </GatedButton>
                        )}
                      </div>

                      {isResolving && (
                        <div className="flex flex-wrap items-center gap-2">
                          <Input
                            aria-label={`Resolution note for ${item.identity.nativeName}`}
                            placeholder="Explain how you reviewed this change…"
                            value={resolutionNote}
                            onChange={event => setResolutionNote(event.target.value)}
                            className="max-w-md text-xs"
                          />
                          <Button
                            type="button"
                            size="sm"
                            disabled={isBusy || !resolutionNote.trim()}
                            onClick={() => void transition(item, 'resolve', resolutionNote)}
                          >
                            Confirm resolve
                          </Button>
                          <Button type="button" size="sm" variant="ghost" disabled={isBusy} onClick={() => setResolvingId(null)}>
                            Cancel
                          </Button>
                        </div>
                      )}
                    </div>
                  )}
                </Panel>
              </li>
            );
          })}
        </ul>
      )}

      {nextCursor && (
        <div className="flex justify-center">
          <Button type="button" variant="outline" size="sm" disabled={loadingMore} onClick={() => void loadMore()}>
            {loadingMore && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
            Load more
          </Button>
        </div>
      )}
    </div>
  );
}
