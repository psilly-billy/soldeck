import type { BudgetAccess, ParsedBudgetAlert } from './budget-alerts';

export type BillingStatus = 'available' | 'unavailable' | 'unlinked';

export type BillingErrorCode =
  | 'invalid_request' | 'not_found' | 'forbidden'
  | 'authentication_required' | 'auth_unavailable' | 'internal_error'
  | 'refresh_in_progress' | 'refresh_rate_limited' | 'configuration_changed' | 'target_disconnected'
  | 'api_disabled' | 'permission_denied' | 'provider_timeout' | 'provider_unavailable' | 'provider_error'
  | 'conflict' | 'billing_unlinked' | 'budget_not_editable' | 'budget_limit_reached';

export interface BillingGuidance {
  enableApi?: { serviceName: string; projectId: string; cloudTargetId?: string };
  message: string;
  api?: string;
  roles?: string[];
}

export interface BillingApiError {
  error: string;
  code: BillingErrorCode;
  guidance?: BillingGuidance;
  retryAfterSeconds?: number;
}

export class BillingError extends Error {
  constructor(
    readonly code: BillingErrorCode,
    message: string,
    readonly status = 400,
    readonly guidance?: BillingGuidance,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'BillingError';
  }
}

export interface BillingSection<T> {
  status: BillingStatus;
  data: T | null;
  stale: boolean;
  observedAt: string | null;
  error?: BillingApiError;
}

export interface ProjectBillingInfo {
  billingEnabled: boolean;
  billingAccountName: string | null;
  consoleUrl: string;
}

export interface BillingMoney {
  currency: string;
  amount: string;
}

export interface BillingBudget {
  name: string;
  displayName: string;
  scope: 'project' | 'multiple_projects' | 'billing_account' | 'filtered';
  amount: { type: 'specified'; money: BillingMoney } | { type: 'last_period' };
  period: { type: 'calendar'; calendarPeriod: string } |
    { type: 'custom'; startDate: string | null; endDate: string | null };
  thresholds: { thresholdPercent: number; spendBasis: string }[];
  filterSummary: { projects: string[]; services: string[]; subaccounts: string[]; creditTypes: string[];
    creditTypesTreatment: string | null; labels: Record<string, string[]>; resourceAncestors: string[] };
  consoleUrl: string;
  /** Google's version of the budget, sent back with an edit so a change made meanwhile is not overwritten. */
  etag: string | null;
  /** The project's owners get the alert emails too. */
  emailProjectOwners: boolean;
  /** Soldeck can edit it: a monthly budget with a set amount for this project alone, with no other filters. */
  editable: boolean;
  /** Soldeck can delete it: a budget for this project alone. */
  deletable: boolean;
}

export interface CloudTargetBilling {
  cloudTargetId: string;
  connection: BillingSection<ProjectBillingInfo>;
  budgets: BillingSection<BillingBudget[]>;
  attemptedAt: string | null;
  nextRefreshAt: string | null;
  /** What the account may do with budgets on the linked billing account. Null when not known (unlinked, or the check failed). */
  budgetAccess: BudgetAccess | null;
}

export interface BillingPort {
  readBillingInfo(target: { projectId: string }): Promise<ProjectBillingInfo>;
  listBudgets(target: { projectId: string }, billingAccountName: string): Promise<BillingBudget[]>;
  readBudgetAccess(target: { projectId: string }, billingAccountName: string): Promise<BudgetAccess>;
  /**
   * Creates a monthly budget for this project alone and answers it as Google stored it. `currency`:
   * the billing account's, sent with the amount when known (Google refuses any other).
   */
  createBudget(target: { projectId: string }, billingAccountName: string, input: ParsedBudgetAlert,
    currency: string | null): Promise<BillingBudget>;
  /** `currency`: the budget's own, sent with the amount when known (Google refuses any other). */
  updateBudget(target: { projectId: string }, budgetName: string, input: ParsedBudgetAlert, etag: string | null,
    currency: string | null): Promise<BillingBudget>;
  deleteBudget(target: { projectId: string }, budgetName: string): Promise<void>;
}

export function billingConsoleUrl(projectId: string): string {
  return `https://console.cloud.google.com/billing/linkedaccount?project=${encodeURIComponent(projectId)}`;
}

export function billingAccountBudgetsConsoleUrl(billingAccountName: string): string {
  return `https://console.cloud.google.com/billing/${encodeURIComponent(billingAccountName.replace(/^billingAccounts\//, ''))}/budgets`;
}
