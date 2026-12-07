export type BillingStatus = 'available' | 'unavailable' | 'unlinked';

export type BillingErrorCode =
  | 'invalid_request' | 'unsupported_media_type' | 'not_found' | 'forbidden'
  | 'authentication_required' | 'auth_unavailable' | 'internal_error'
  | 'refresh_in_progress' | 'refresh_rate_limited' | 'configuration_changed' | 'target_disconnected'
  | 'api_disabled' | 'permission_denied' | 'table_not_found' | 'bytes_limit_exceeded'
  | 'provider_timeout' | 'provider_unavailable' | 'provider_error' | 'export_not_configured';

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

export interface BillingExportConfigInput {
  billingProjectId: string;
  datasetId: string;
  tableName: string;
}

export interface BillingExportConfig extends BillingExportConfigInput {
  revision: string;
  updatedAt: string;
  updatedBy: string;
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
}

export interface BillingPeriodTotal {
  gross: string;
  credits: string;
  net: string;
  rowCount: string;
  latestExportTime: string | null;
}

export interface BillingBreakdown extends BillingPeriodTotal {
  id: string;
  name: string;
}

export interface BillingCurrencyCosts {
  currency: string;
  current: BillingPeriodTotal | null;
  previous: BillingPeriodTotal | null;
  services: BillingBreakdown[];
  skus: BillingBreakdown[];
  daily: (BillingPeriodTotal & { date: string })[];
}

export interface BillingCosts {
  invoiceMonth: string;
  previousInvoiceMonth: string;
  currencies: BillingCurrencyCosts[];
}

export interface CloudTargetBilling {
  cloudTargetId: string;
  config: BillingExportConfig | null;
  connection: BillingSection<ProjectBillingInfo>;
  budgets: BillingSection<BillingBudget[]>;
  costs: BillingSection<BillingCosts>;
  attemptedAt: string | null;
  nextRefreshAt: string | null;
}

export interface BillingPort {
  readBillingInfo(target: { projectId: string }): Promise<ProjectBillingInfo>;
  listBudgets(target: { projectId: string }, billingAccountName: string): Promise<BillingBudget[]>;
  readCosts(target: { projectId: string }, config: BillingExportConfigInput, invoiceMonth: string): Promise<BillingCosts>;
}

export function parseBillingExportConfigInput(input: unknown): BillingExportConfigInput {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !['billingProjectId', 'datasetId', 'tableName'].includes(key))) {
    throw new BillingError('invalid_request', 'Provide only billingProjectId, datasetId, and tableName.');
  }
  const { billingProjectId, datasetId, tableName } = input as Record<string, unknown>;
  if (typeof billingProjectId !== 'string' || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(billingProjectId) ||
      billingProjectId.trim() !== billingProjectId) {
    throw new BillingError('invalid_request', 'Enter a valid billing project ID.');
  }
  const identifier = /^[A-Za-z0-9_]{1,1024}$/;
  if (typeof datasetId !== 'string' || !identifier.test(datasetId) || datasetId.trim() !== datasetId ||
      typeof tableName !== 'string' || !identifier.test(tableName) || tableName.trim() !== tableName) {
    throw new BillingError('invalid_request', 'Enter a valid BigQuery dataset ID and table name.');
  }
  return { billingProjectId, datasetId, tableName };
}

export function isValidInvoiceMonth(value: unknown): value is string {
  return typeof value === 'string' && value.length === 6 && /^(?!0000)\d{4}(0[1-9]|1[0-2])$/.test(value);
}

export function previousInvoiceMonth(month: string): string {
  if (!isValidInvoiceMonth(month) || month === '000101') {
    throw new BillingError('invalid_request', 'Enter a valid invoice month with a preceding month.');
  }
  const year = Number(month.slice(0, 4));
  const number = Number(month.slice(4));
  return number === 1 ? `${String(year - 1).padStart(4, '0')}12` :
    `${month.slice(0, 4)}${String(number - 1).padStart(2, '0')}`;
}

export function billingConsoleUrl(projectId: string): string {
  return `https://console.cloud.google.com/billing/linkedaccount?project=${encodeURIComponent(projectId)}`;
}

export function billingAccountBudgetsConsoleUrl(billingAccountName: string): string {
  return `https://console.cloud.google.com/billing/${encodeURIComponent(billingAccountName.replace(/^billingAccounts\//, ''))}/budgets`;
}
