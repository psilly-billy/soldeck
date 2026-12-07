'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { activityApiQuery, type ActivityEvent, type ActivityFilters, type ActivityPage } from '@/lib/activity';
import { errorMessage, fetchJson, isAbortError } from '@/lib/api';

export const ACTIVITY_PAGE_SIZE = 25;

export type ActivityFeedFilters = Partial<Omit<ActivityFilters, 'operationId'>>;

export interface ActivityFeed {
  events: ActivityEvent[];
  nextCursor: string | null;
  loading: boolean;
  loadingMore: boolean;
  error: string;
  loadMore: () => void;
  /** Reloads the first page, keeping the loaded events on screen until it arrives. */
  reload: () => void;
}

/**
 * Pages through GET /api/activity for a set of filters. Changing the filters starts over.
 * `refreshKey` reloads the first page in place, for example after live work settles.
 */
export function useActivityFeed(
  filters: ActivityFeedFilters,
  options: { initialPage?: ActivityPage | null; refreshKey?: unknown; enabled?: boolean; pageSize?: number } = {},
): ActivityFeed {
  const { initialPage = null, refreshKey, enabled = true, pageSize = ACTIVITY_PAGE_SIZE } = options;
  const query = activityApiQuery(filters, { limit: pageSize });
  const [state, setState] = useState<{ query: string; events: ActivityEvent[]; nextCursor: string | null }>(() => ({
    query: initialPage ? query : '',
    events: initialPage?.events ?? [],
    nextCursor: initialPage?.nextCursor ?? null,
  }));
  const [loading, setLoading] = useState(!initialPage && enabled);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const skipFirst = useRef(Boolean(initialPage));
  const moreAbort = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!enabled) return;
    if (skipFirst.current) {
      skipFirst.current = false;
      return;
    }
    const controller = new AbortController();
    moreAbort.current?.abort();
    setLoading(true);
    setError('');
    fetchJson<ActivityPage>(`/api/activity?${query}`, { signal: controller.signal })
      .then(page => {
        if (controller.signal.aborted) return;
        setState(current => {
          // A background refresh keeps older pages the user already loaded.
          if (current.query === query && current.events.length > page.events.length) {
            const fresh = new Set(page.events.map(event => event.id));
            const lastFresh = page.events[page.events.length - 1];
            const older = lastFresh
              ? current.events.filter(event => !fresh.has(event.id) && event.occurredAt < lastFresh.occurredAt)
              : [];
            return { query, events: [...page.events, ...older], nextCursor: older.length > 0 ? current.nextCursor : page.nextCursor };
          }
          return { query, events: page.events, nextCursor: page.nextCursor };
        });
      })
      .catch(failure => {
        if (controller.signal.aborted || isAbortError(failure)) return;
        setError(errorMessage(failure, 'Could not load activity.'));
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [enabled, query, refreshKey, tick]);

  useEffect(() => () => moreAbort.current?.abort(), []);

  const loadMore = useCallback(() => {
    if (!state.nextCursor || loadingMore) return;
    const controller = new AbortController();
    moreAbort.current?.abort();
    moreAbort.current = controller;
    setLoadingMore(true);
    setError('');
    const cursorQuery = activityApiQuery(filters, { limit: pageSize, cursor: state.nextCursor });
    fetchJson<ActivityPage>(`/api/activity?${cursorQuery}`, { signal: controller.signal })
      .then(page => {
        if (controller.signal.aborted) return;
        setState(current => {
          const known = new Set(current.events.map(event => event.id));
          return {
            query: current.query,
            events: [...current.events, ...page.events.filter(event => !known.has(event.id))],
            nextCursor: page.nextCursor,
          };
        });
      })
      .catch(failure => {
        if (controller.signal.aborted || isAbortError(failure)) return;
        setError(errorMessage(failure, 'Could not load older activity.'));
      })
      .finally(() => { if (!controller.signal.aborted) setLoadingMore(false); });
    // `filters` is captured through `query`; the cursor belongs to the current query.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadingMore, pageSize, query, state.nextCursor]);

  const reload = useCallback(() => setTick(value => value + 1), []);
  const current = state.query === query || !enabled;
  return {
    events: current ? state.events : [],
    nextCursor: current ? state.nextCursor : null,
    loading,
    loadingMore,
    error,
    loadMore,
    reload,
  };
}
