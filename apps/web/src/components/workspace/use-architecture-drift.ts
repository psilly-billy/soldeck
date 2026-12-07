'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DriftReviewItem, DriftReviewPage } from '@soldeck/core';
import { errorMessage, fetchJson, isAbortError } from '@/lib/api';

export interface ArchitectureDriftState {
  status: 'idle' | 'loading' | 'complete' | 'partial' | 'error';
  items: DriftReviewItem[];
  latestComparison: DriftReviewPage['latestComparison'];
  error: string | null;
}

/** Open drift items plus a way to reload them, for example after a review action. */
export interface ArchitectureDrift extends ArchitectureDriftState {
  reload: () => void;
}

const MAX_PAGES = 10;

/**
 * Loads every open drift review item of a project (up to `MAX_PAGES` pages). Changing
 * `refreshKey` (for example the time of the last sync) reloads them.
 */
export function useArchitectureDrift(targetId: string | undefined, refreshKey?: string): ArchitectureDrift {
  const [state, setState] = useState<ArchitectureDriftState>({
    status: targetId ? 'loading' : 'idle',
    items: [],
    latestComparison: null,
    error: null,
  });

  const controllerRef = useRef<AbortController | null>(null);
  const generationRef = useRef(0);

  const load = useCallback(async () => {
    if (!targetId) {
      setState({ status: 'idle', items: [], latestComparison: null, error: null });
      return;
    }
    const generation = ++generationRef.current;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;

    setState({ status: 'loading', items: [], latestComparison: null, error: null });

    const seen = new Set<string>();
    const collected: DriftReviewItem[] = [];
    let latestComparison: DriftReviewPage['latestComparison'] = null;
    let cursor: string | null = null;
    let pages = 0;

    try {
      do {
        const params = new URLSearchParams({ status: 'open', limit: '100' });
        if (cursor) params.set('cursor', cursor);
        const page = await fetchJson<DriftReviewPage>(
          `/api/cloud-targets/${encodeURIComponent(targetId)}/drift-review-items?${params}`,
          { signal: controller.signal },
        );
        if (controller.signal.aborted || generation !== generationRef.current) return;
        if (pages === 0) latestComparison = page.latestComparison ?? null;
        for (const item of page.items ?? []) {
          // The sync resolves changes Soldeck made itself, so they are not open. This only covers
          // an item stored before that, until the next sync closes it.
          if (item.doneBySoldeck) continue;
          if (!seen.has(item.id)) {
            seen.add(item.id);
            collected.push(item);
          }
        }
        cursor = page.nextCursor ?? null;
        pages += 1;
        if (cursor && pages >= MAX_PAGES) {
          setState({ status: 'partial', items: collected, latestComparison, error: null });
          return;
        }
      } while (cursor);

      setState({ status: 'complete', items: collected, latestComparison, error: null });
    } catch (err) {
      if (controller.signal.aborted || isAbortError(err) || generation !== generationRef.current) return;
      if (collected.length > 0) {
        setState({
          status: 'partial',
          items: collected,
          latestComparison,
          error: errorMessage(err, 'Could not load all outside changes.'),
        });
      } else {
        setState({
          status: 'error',
          items: [],
          latestComparison,
          error: errorMessage(err, 'Could not load outside changes.'),
        });
      }
    }
  }, [targetId]);

  useEffect(() => {
    void load();
    return () => {
      controllerRef.current?.abort();
    };
  }, [load, refreshKey]);

  const reload = useCallback(() => { void load(); }, [load]);
  return useMemo(() => ({ ...state, reload }), [state, reload]);
}
