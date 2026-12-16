'use client';

import { useEffect, useState } from 'react';
import type { CloudTargetBilling } from '@soldeck/core';
import { isAbortError } from '@/lib/api';
import { projectBillingOff, type ProjectBillingOff } from '@/lib/billing-state';
import { billingRequestJson } from './billing-model';
import { billingAccessIssue } from './overview-model';

/**
 * Read-only billing status for the Overview: the same GET the Cost & Billing tab makes,
 * reduced to "can Soldeck read billing data". Never refreshes or changes anything.
 */
export function useBillingAccessIssue(targetId: string, enabled: boolean): string | null {
  return useBillingAccessStatus(targetId, enabled).issue;
}

/**
 * Same as `useBillingAccessIssue`, plus `loaded` (false until the first answer, or true when disabled)
 * and `billingOff`: the project's billing account is missing or turned off.
 */
export function useBillingAccessStatus(targetId: string, enabled: boolean): {
  issue: string | null; billingOff: ProjectBillingOff | null; loaded: boolean;
} {
  const [issue, setIssue] = useState<string | null>(null);
  const [billingOff, setBillingOff] = useState<ProjectBillingOff | null>(null);
  const [loadedFor, setLoadedFor] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) {
      setIssue(null);
      setBillingOff(null);
      return;
    }
    const controller = new AbortController();
    billingRequestJson<CloudTargetBilling>(
      `/api/cloud-targets/${encodeURIComponent(targetId)}/billing`,
      { signal: controller.signal },
    )
      .then(billing => {
        if (controller.signal.aborted) return;
        setIssue(billingAccessIssue(billing, ''));
        setBillingOff(projectBillingOff(billing));
        setLoadedFor(targetId);
      })
      .catch(err => {
        if (controller.signal.aborted || isAbortError(err)) return;
        setIssue(billingAccessIssue(null, err instanceof Error ? err.message : 'Could not load billing information.'));
        setBillingOff(null);
        setLoadedFor(targetId);
      });
    return () => controller.abort();
  }, [enabled, targetId]);

  return { issue, billingOff, loaded: !enabled || loadedFor === targetId };
}
