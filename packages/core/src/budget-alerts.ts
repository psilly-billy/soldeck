/**
 * Budget alerts: a monthly budget on the project's billing account that covers this one project,
 * with the spend levels at which Google emails an alert. The budget lives in Google Cloud and is
 * read back from there; Soldeck keeps no copy of it as the source of truth.
 */
import { BillingError, type BillingGuidance } from './billing';

export const BUDGET_LIMITS = { maxThresholds: 5, minPercent: 1, maxPercent: 500, maxAmount: 1_000_000_000, displayNameMax: 60 } as const;

/** How many budgets for this project alone Soldeck lets one project have. */
export const MAX_PROJECT_BUDGETS = 5;

export interface BudgetThresholdInput {
  /** Whole percent of the budget amount. */
  percent: number;
  /** Alert on forecasted spend instead of actual spend. */
  forecast?: boolean;
}

export interface BudgetAlertInput {
  /** Default: `${projectId} monthly budget`. */
  displayName?: string;
  /** In the billing account's currency, more than 0 with at most 2 decimals. */
  amount: number;
  /** 1 to 5 levels, no two alike; kept sorted. */
  thresholds: BudgetThresholdInput[];
  /** Also email the project's owners. Billing account administrators and users always get the emails. */
  emailProjectOwners?: boolean;
}

export type ParsedBudgetAlert = Required<BudgetAlertInput> & { thresholds: Required<BudgetThresholdInput>[] };

export const DEFAULT_BUDGET_THRESHOLDS: BudgetThresholdInput[] = [{ percent: 50 }, { percent: 90 }, { percent: 100 }];

/** What the signed-in account may do with budgets on the project's billing account, and its currency. */
export interface BudgetAccess {
  canCreate: boolean;
  canUpdate: boolean;
  canDelete: boolean;
  currency: string | null;
}

export const BUDGET_PERMISSIONS = {
  create: 'billing.budgets.create',
  update: 'billing.budgets.update',
  delete: 'billing.budgets.delete',
} as const;

export const BUDGET_NAME_PATTERN = /^billingAccounts\/[A-Za-z0-9-]+\/budgets\/[A-Za-z0-9-]+$/;

export const BUDGET_MANAGER_ROLE = 'roles/billing.costsManager';

export const BUDGET_NOT_FOUND = 'Budget not found.';
export const BUDGET_CONFLICT = 'This budget changed in Google Cloud. Refresh and try again.';
/** Google keeps this choice from the create: an edit that turns it on is answered as done and changes nothing. */
export const BUDGET_OWNERS_FIXED = "Emailing the project's owners is chosen when the budget is created. To change it, delete this budget and create it again.";

export function budgetWriteGuidance(): BillingGuidance {
  return {
    api: 'billingbudgets.googleapis.com',
    roles: [BUDGET_MANAGER_ROLE],
    message: 'Your Google account needs the Billing Account Costs Manager role (roles/billing.costsManager) '
      + 'on the billing account this project uses. Ask a billing account administrator for it.',
  };
}

export function budgetPermissionError(): BillingError {
  return new BillingError('permission_denied', 'Google Cloud did not let your account change budgets on this billing account.', 403,
    budgetWriteGuidance());
}

export function budgetConflictError(): BillingError {
  return new BillingError('conflict', BUDGET_CONFLICT, 409);
}

export function budgetNotFoundError(): BillingError {
  return new BillingError('not_found', BUDGET_NOT_FOUND, 404);
}

function invalid(message: string): BillingError {
  return new BillingError('invalid_request', message, 400);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function refuseUnknownKeys(value: Record<string, unknown>, allowed: readonly string[], what: string) {
  const unknown = Object.keys(value).filter(key => !allowed.includes(key));
  if (unknown.length) throw invalid(`${what} has a field Soldeck does not know: ${unknown.slice(0, 3).join(', ')}.`);
}

const AMOUNT_PATTERN = /^\d+(\.\d{1,2})?$/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

function parseAmount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw invalid('Enter a budget amount greater than 0.');
  }
  if (!AMOUNT_PATTERN.test(String(value))) throw invalid('A budget amount can have at most 2 decimals.');
  if (value > BUDGET_LIMITS.maxAmount) throw invalid(`A budget amount can be at most ${BUDGET_LIMITS.maxAmount.toLocaleString('en-US')}.`);
  return value;
}

function parseThresholds(value: unknown): Required<BudgetThresholdInput>[] {
  if (!Array.isArray(value) || value.length < 1) throw invalid('Add at least one alert level.');
  if (value.length > BUDGET_LIMITS.maxThresholds) throw invalid(`A budget can have at most ${BUDGET_LIMITS.maxThresholds} alert levels.`);
  const seen = new Set<string>();
  const thresholds = value.map(item => {
    if (!isRecord(item)) throw invalid('Each alert level needs a percent.');
    refuseUnknownKeys(item, ['percent', 'forecast'], 'An alert level');
    const { percent, forecast = false } = item;
    if (typeof percent !== 'number' || !Number.isInteger(percent)
      || percent < BUDGET_LIMITS.minPercent || percent > BUDGET_LIMITS.maxPercent) {
      throw invalid(`Each alert level is a whole percent from ${BUDGET_LIMITS.minPercent} to ${BUDGET_LIMITS.maxPercent}.`);
    }
    if (typeof forecast !== 'boolean') throw invalid('Say yes or no for alerting on forecasted spend.');
    const key = `${percent}:${forecast}`;
    if (seen.has(key)) throw invalid(`The alert level ${percent}%${forecast ? ' of forecasted spend' : ''} is there twice.`);
    seen.add(key);
    return { percent, forecast };
  });
  return thresholds.sort((a, b) => a.percent - b.percent || Number(a.forecast) - Number(b.forecast));
}

function parseDisplayName(value: unknown, projectId: string): string {
  if (value === undefined) return `${projectId} monthly budget`;
  if (typeof value !== 'string') throw invalid('The budget name must be text.');
  const name = value.trim();
  if (!name) return `${projectId} monthly budget`;
  if (name.length > BUDGET_LIMITS.displayNameMax) throw invalid(`A budget name can be at most ${BUDGET_LIMITS.displayNameMax} characters.`);
  if (CONTROL_CHARACTERS.test(name)) throw invalid('A budget name cannot contain line breaks or other control characters.');
  return name;
}

const ALERT_KEYS = ['displayName', 'amount', 'thresholds', 'emailProjectOwners'] as const;

/** Checks a budget alert sent by the browser. Throws `BillingError('invalid_request')` with a plain sentence. */
export function parseBudgetAlert(input: unknown, projectId: string): ParsedBudgetAlert {
  if (!isRecord(input)) throw invalid('Send the budget settings.');
  refuseUnknownKeys(input, ALERT_KEYS, 'The budget');
  const { emailProjectOwners = false } = input;
  if (typeof emailProjectOwners !== 'boolean') throw invalid('Say yes or no for emailing the project owners.');
  return {
    displayName: parseDisplayName(input.displayName, projectId),
    amount: parseAmount(input.amount),
    thresholds: parseThresholds(input.thresholds),
    emailProjectOwners,
  };
}

function parseBudgetName(value: unknown): string {
  if (typeof value !== 'string' || !value) throw invalid('Say which budget to change.');
  return value;
}

/** The body of an edit: `{ name, etag?, ...BudgetAlertInput }`. A malformed `name` is answered "Budget not found." later. */
export function parseBudgetUpdate(input: unknown, projectId: string): { name: string; etag: string | null; alert: ParsedBudgetAlert } {
  if (!isRecord(input)) throw invalid('Send the budget settings.');
  const { name, etag, ...rest } = input;
  if (etag !== undefined && etag !== null && (typeof etag !== 'string' || etag.length > 1024)) throw invalid('The budget version is not valid.');
  return { name: parseBudgetName(name), etag: typeof etag === 'string' && etag ? etag : null, alert: parseBudgetAlert(rest, projectId) };
}

/** The body of a delete: `{ name }`. */
export function parseBudgetDelete(input: unknown): { name: string } {
  if (!isRecord(input)) throw invalid('Say which budget to delete.');
  refuseUnknownKeys(input, ['name'], 'The request');
  if (typeof input.name !== 'string' || !input.name) throw invalid('Say which budget to delete.');
  return { name: input.name };
}

/**
 * The amount as Google's `Money`. The currency goes with it only when known: Google requires it to
 * match the billing account's (create) or the budget's (edit), and documents it as optional.
 */
export function budgetMoney(amount: number, currency: string | null = null): { currencyCode?: string; units: string; nanos: number } {
  const [units, fraction = ''] = String(amount).split('.');
  return { ...(currency ? { currencyCode: currency } : {}), units: units!, nanos: Number(fraction.padEnd(9, '0')) };
}
