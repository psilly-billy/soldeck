'use client';

/**
 * Which live items the page shows in full (preview, approval form, recovery controls) below the
 * live activity bar. One rule: an item waiting for the person is shown in full exactly once on
 * every page. The bar does not guess from the tab name; the parts of the page that render an item
 * in full say so here (the Activity tab's "In progress" list, a resource page's Activity panel),
 * and the bar shows only a summary of those items and the full card of every other one.
 *
 * Without a provider nothing is reported, so the bar shows every item in full: a missing report can
 * only show an item twice, never hide it.
 */
import {
  createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useState, type ReactNode,
} from 'react';

interface ShownInFullValue {
  ids: ReadonlySet<string>;
  report: (owner: string, ids: readonly string[]) => void;
}

const EMPTY: ReadonlySet<string> = new Set();
const ShownInFullContext = createContext<ShownInFullValue>({ ids: EMPTY, report: () => undefined });

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

export function ShownInFullProvider({ children }: { children: ReactNode }) {
  const [owners, setOwners] = useState<ReadonlyMap<string, readonly string[]>>(() => new Map());
  const report = useCallback((owner: string, ids: readonly string[]) => {
    setOwners(current => {
      const before = current.get(owner) ?? [];
      if (before.length === ids.length && before.every((id, index) => id === ids[index])) return current;
      const next = new Map(current);
      if (ids.length === 0) next.delete(owner);
      else next.set(owner, [...ids]);
      return next;
    });
  }, []);
  const value = useMemo<ShownInFullValue>(() => {
    const ids = new Set<string>();
    for (const list of owners.values()) for (const id of list) ids.add(id);
    return { ids, report };
  }, [owners, report]);
  return <ShownInFullContext.Provider value={value}>{children}</ShownInFullContext.Provider>;
}

/** The ids of the live items the page shows in full below the bar. */
export function useShownInFull(): ReadonlySet<string> {
  return useContext(ShownInFullContext).ids;
}

/** Says which live items this part of the page shows in full, for as long as it is mounted. */
export function useReportShownInFull(ids: readonly string[]): void {
  const { report } = useContext(ShownInFullContext);
  const owner = useId();
  const key = ids.join('\n');
  useIsomorphicLayoutEffect(() => {
    report(owner, key ? key.split('\n') : []);
  }, [owner, key, report]);
  useIsomorphicLayoutEffect(() => () => report(owner, []), [owner, report]);
}
