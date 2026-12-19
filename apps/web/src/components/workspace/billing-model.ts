import { billingAccountBudgetsConsoleUrl, type BillingApiError, type BillingBudget, type BillingPeriodTotal, type CloudAuditItem } from '@soldeck/core';
import { fetchWhenFree } from '@/lib/change-queue';

export class BillingClientError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
    readonly retryAfterSeconds: number | null,
  ) {
    super(message);
    this.name = 'BillingClientError';
  }
}

export async function billingRequestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetchWhenFree(url, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const body = payload && typeof payload === 'object' ? (payload as Partial<BillingApiError>) : {};
    const headerRetry = Number(response.headers.get('retry-after') ?? '');
    const retryAfter = typeof body.retryAfterSeconds === 'number'
      ? body.retryAfterSeconds
      : Number.isFinite(headerRetry) && headerRetry > 0 ? headerRetry : null;
    throw new BillingClientError(
      typeof body.error === 'string' && body.error.trim()
        ? body.error
        : `Billing request failed (HTTP ${response.status}).`,
      response.status,
      typeof body.code === 'string' ? body.code : null,
      retryAfter,
    );
  }
  return payload as T;
}

export function formatDecimalMoney(raw: string, currency: string): string {
  const trimmed = raw.trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) return `${trimmed} ${currency}`;
  const negative = trimmed.startsWith('-');
  const unsigned = negative ? trimmed.slice(1) : trimmed;
  const [rawInt, rawFrac = ''] = unsigned.split('.');
  const padded = rawFrac.padEnd(3, '0');
  const roundUp = Number(padded[2]) >= 5;
  let totalCents = BigInt(rawInt) * 100n + BigInt(padded.slice(0, 2));
  if (roundUp) totalCents += 1n;
  const intStr = (totalCents / 100n).toString();
  const fracStr = (totalCents % 100n).toString().padStart(2, '0');
  const formattedInt = intStr.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const sign = negative && totalCents > 0n ? '-' : '';
  const symbol = currency === 'USD' ? '$' : currency === 'EUR' ? '€' : currency === 'GBP' ? '£' : '';
  return symbol ? `${sign}${symbol}${formattedInt}.${fracStr} ${currency}` : `${sign}${formattedInt}.${fracStr} ${currency}`;
}

export function formatInvoiceMonth(yyyymm: string): string {
  if (!/^\d{6}$/.test(yyyymm)) return yyyymm;
  return `${yyyymm.slice(0, 4)}-${yyyymm.slice(4, 6)}`;
}

export function previousMonthDeltaPercent(
  current: BillingPeriodTotal | null,
  previous: BillingPeriodTotal | null,
): string | null {
  if (!current || !previous) return null;
  const cur = Number(current.net);
  const prev = Number(previous.net);
  if (!Number.isFinite(cur) || !Number.isFinite(prev) || prev === 0) return null;
  const pct = ((cur - prev) / Math.abs(prev)) * 100;
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(1)}% vs previous invoice month total`;
}

export function budgetScopeLabel(scope: BillingBudget['scope']): string {
  switch (scope) {
    case 'project': return 'This project';
    case 'multiple_projects': return 'Multiple projects';
    case 'billing_account': return 'Entire billing account';
    case 'filtered': return 'Filtered scope (caveated)';
  }
}

export function budgetPeriodLabel(period: BillingBudget['period']): string {
  if (period.type === 'calendar') return `Calendar ${period.calendarPeriod.toLowerCase()}`;
  return `Custom (${period.startDate ?? '?'} → ${period.endDate ?? 'ongoing'})`;
}

export function budgetFilterTags(budget: BillingBudget): string[] {
  const tags: string[] = [];
  const f = budget.filterSummary;
  if (f.services.length) tags.push(`${f.services.length} service filter${f.services.length === 1 ? '' : 's'}`);
  if (f.subaccounts.length) tags.push(`${f.subaccounts.length} subaccount${f.subaccounts.length === 1 ? '' : 's'}`);
  if (f.creditTypesTreatment) tags.push(`Credits: ${f.creditTypesTreatment}`);
  if (f.resourceAncestors.length) tags.push(`${f.resourceAncestors.length} ancestor filter${f.resourceAncestors.length === 1 ? '' : 's'}`);
  const labelCount = Object.keys(f.labels).length;
  if (labelCount) tags.push(`${labelCount} label filter${labelCount === 1 ? '' : 's'}`);
  return tags;
}

/**
 * What a billable row with no fixed monthly charge is charged by, true for its kind. Null when it
 * has a fixed charge Soldeck cannot price (the scan's note says why).
 */
export function payPerUseNote(item: Pick<CloudAuditItem, 'resourceType' | 'artifactKind' | 'notes'>): string | null {
  if (item.notes?.includes('No amount: ')) return null;
  if (item.artifactKind) return 'By storage';
  switch (item.resourceType) {
    case 'service': return '$0 while idle';
    case 'job': return '$0 while not running';
    case 'bucket': return 'By storage and traffic';
    default: return 'By use';
  }
}

const GOOGLE_BILLING_HOME_URL = 'https://console.cloud.google.com/billing';

/** Google's own pages for the billing account; its billing home while the account is not known. */
export function googleBillingLinks(billingAccountName: string | null | undefined): { report: string; budgets: string } {
  if (!billingAccountName) {
    return { report: GOOGLE_BILLING_HOME_URL, budgets: GOOGLE_BILLING_HOME_URL };
  }
  const id = encodeURIComponent(billingAccountName.replace(/^billingAccounts\//, ''));
  return { report: `https://console.cloud.google.com/billing/${id}/reports`, budgets: billingAccountBudgetsConsoleUrl(billingAccountName) };
}
