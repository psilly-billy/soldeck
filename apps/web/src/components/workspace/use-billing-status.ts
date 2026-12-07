'use client';

import { useEffect, useState } from 'react';
import type { CloudTargetBilling } from '@soldeck/core';
import { isAbortError } from '@/lib/api';
import { billingRequestJson } from './billing-model';
import { billingAccessIssue } from './overview-model';

/**
 * Read-only billing status for the Overview: the same GET the Cost & Billing tab makes,
 * reduced to "can Soldeck read billing data". Never refreshes or changes anything.
 */
export function useBillingAccessIssue(targetId: string, enabled: boolean): string | null {
  return useBillingAccessStatus(targetId, enabled).issue;
}

/** Same as `useBillingAccessIssue`, plus `loaded`: false until the first answer (or when disabled, true). */
export function useBillingAccessStatus(targetId: string, enabled: boolean): { issue: string | null; loaded: boolean } {
  const [issue, setIssue] = useState<string | null>(null);
  const [loadedFor, setLoadedFor] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) {
      setIssue(null);
      return;
    }
    const controller = new AbortController();
    billingRequestJson<CloudTargetBilling>(
      `/api/cloud-targets/${encodeURIComponent(targetId)}/billing`,
      { signal: controller.signal },
    )
      .then(billing => {
        if (!controller.signal.aborted) { setIssue(billingAccessIssue(billing, '')); setLoadedFor(targetId); }
      })
      .catch(err => {
        if (controller.signal.aborted || isAbortError(err)) return;
        setIssue(billingAccessIssue(null, err instanceof Error ? err.message : 'Could not load billing information.'));
        setLoadedFor(targetId);
      });
    return () => controller.abort();
  }, [enabled, targetId]);

  return { issue, loaded: !enabled || loadedFor === targetId };
}
