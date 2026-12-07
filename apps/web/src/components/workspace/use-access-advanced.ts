'use client';

/**
 * Open state of "Advanced: IAM bindings & service accounts" on the Access tab, kept in the URL as
 * `?tab=access&section=advanced` (L11): a link or a reload opens it, and opening or closing it
 * adds a history entry, so Back and Forward step through it.
 */
import { useCallback, useEffect, useState } from 'react';
import { ACCESS_ADVANCED_SECTION } from '@/lib/workspace-urls';

function urlSaysOpen(): boolean {
  if (typeof window === 'undefined') return false;
  return new URLSearchParams(window.location.search).get('section') === ACCESS_ADVANCED_SECTION;
}

/** `replace` updates the URL without a new history entry (for opens the page makes by itself). */
export type AccessAdvancedHistory = 'push' | 'replace';

export function useAccessAdvancedUrl(initial = false): [boolean, (open: boolean, history?: AccessAdvancedHistory) => void] {
  const [open, setOpenState] = useState(initial);

  useEffect(() => {
    const sync = () => setOpenState(urlSaysOpen());
    if (urlSaysOpen()) setOpenState(true);
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);

  const setOpen = useCallback((next: boolean, history: AccessAdvancedHistory = 'push') => {
    setOpenState(next);
    if (typeof window === 'undefined' || !window.history) return;
    try {
      const url = new URL(window.location.href);
      if (next) url.searchParams.set('section', ACCESS_ADVANCED_SECTION);
      else if (url.searchParams.get('section') === ACCESS_ADVANCED_SECTION) url.searchParams.delete('section');
      const target = `${url.pathname}${url.search}${url.hash}`;
      if (target !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
        if (history === 'replace') window.history.replaceState(window.history.state, '', target);
        else window.history.pushState(window.history.state, '', target);
      }
    } catch {
      // Synthetic test URLs cannot always be updated.
    }
  }, []);

  return [open, setOpen];
}
