import {
  BUDGET_LIMITS, DEFAULT_BUDGET_THRESHOLDS, MAX_PROJECT_BUDGETS,
  type BillingBudget, type BudgetAlertInput, type CloudTargetBilling, type ParsedBudgetAlert,
} from '@soldeck/core';

export const BUDGET_DISCONNECTED_REASON = 'Reconnect this GCP project from Projects to change budget alerts.';
export const BUDGET_UNLINKED_REASON = 'This project has no billing account linked. Link one in Google Cloud first.';
export const BUDGET_ROLE_REASON =
  "Your Google account needs the Billing Account Costs Manager role on this project's billing account.";

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const DECIMAL_NUMBER = /^\d+(?:\.\d+)?$/;
const WHOLE_NUMBER = /^\d+$/;
const TOO_MANY_DECIMALS = /\.\d{3,}$/;
const SUGGESTED_PERCENTS = [50, 75, 90, 100, 120, 150];

export interface ThresholdDraft {
  id: number;
  percent: string;
  forecast: boolean;
}

export interface BudgetAlertDraft {
  displayName: string;
  amount: string;
  thresholds: ThresholdDraft[];
  emailProjectOwners: boolean;
}

export interface BudgetAlertValidation {
  displayNameError: string | null;
  amountError: string | null;
  thresholdsError: string | null;
  rowErrors: Record<number, string>;
  firstError: string | null;
  parsedAmount: number | null;
  parsed: ParsedBudgetAlert | null;
}

export function defaultBudgetName(projectId: string): string {
  return `${projectId} monthly budget`;
}

export function isBillingUnlinked(billing: CloudTargetBilling): boolean {
  return billing.connection.status === 'unlinked'
    || billing.budgets.status === 'unlinked'
    || (billing.connection.status === 'available' && !billing.connection.data?.billingAccountName);
}

/** Count of budgets that belong to this project alone (the ones Soldeck can delete). */
export function ownBudgetCount(billing: CloudTargetBilling): number {
  return (billing.budgets.data ?? []).filter(budget => budget.deletable).length;
}

/**
 * Why "New budget alert" is disabled, or null when it may be used.
 * When `budgetAccess` is unknown (null), the button stays enabled so Google decides on save.
 */
export function createBudgetGateReason(billing: CloudTargetBilling, disconnected: boolean): string | null {
  if (disconnected) return BUDGET_DISCONNECTED_REASON;
  if (isBillingUnlinked(billing)) return BUDGET_UNLINKED_REASON;
  if (billing.budgetAccess !== null && !billing.budgetAccess.canCreate) return BUDGET_ROLE_REASON;
  if (ownBudgetCount(billing) >= MAX_PROJECT_BUDGETS) {
    return `This project already has ${MAX_PROJECT_BUDGETS} budgets of its own. Delete one before adding another.`;
  }
  return null;
}

export function editBudgetGateReason(
  budget: BillingBudget,
  billing: CloudTargetBilling,
  disconnected: boolean,
): string | null {
  if (disconnected) return BUDGET_DISCONNECTED_REASON;
  if (!budget.editable) {
    return budget.deletable
      ? 'This budget is not a monthly budget with a set amount, so change it in Google Cloud.'
      : 'This budget covers more than this project, or is not a monthly budget with a set amount. Change it in Google Cloud.';
  }
  if (isBillingUnlinked(billing)) return BUDGET_UNLINKED_REASON;
  if (billing.budgetAccess !== null && !billing.budgetAccess.canUpdate) return BUDGET_ROLE_REASON;
  return null;
}

export function deleteBudgetGateReason(
  budget: BillingBudget,
  billing: CloudTargetBilling,
  disconnected: boolean,
): string | null {
  if (disconnected) return BUDGET_DISCONNECTED_REASON;
  if (!budget.deletable) return 'This budget covers more than this project, so delete it in Google Cloud.';
  if (isBillingUnlinked(billing)) return BUDGET_UNLINKED_REASON;
  if (billing.budgetAccess !== null && !billing.budgetAccess.canDelete) return BUDGET_ROLE_REASON;
  return null;
}

export function resolveBudgetCurrency(billing: CloudTargetBilling, budget?: BillingBudget | null): string | null {
  if (budget?.amount.type === 'specified' && budget.amount.money.currency) {
    return budget.amount.money.currency;
  }
  if (billing.budgetAccess?.currency) return billing.budgetAccess.currency;
  for (const item of billing.budgets.data ?? []) {
    if (item.amount.type === 'specified' && item.amount.money.currency) {
      return item.amount.money.currency;
    }
  }
  return null;
}

function currencySymbol(currency: string | null): string | null {
  switch (currency) {
    case 'USD': return '$';
    case 'EUR': return '€';
    case 'GBP': return '£';
    default: return null;
  }
}

/** Live preview for one alert level, such as "50% = $25.00". */
export function formatThresholdPreview(amount: number, percent: number, currency: string | null): string {
  // Compute in hundredths of a cent so binary floats never drift on half-cent boundaries.
  const amountCents = BigInt(Math.round(amount * 100));
  const scaled = amountCents * BigInt(percent);
  const cents = (scaled + 50n) / 100n;
  const whole = (cents / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = (cents % 100n).toString().padStart(2, '0');
  const formatted = `${whole}.${frac}`;
  if (!currency) return `${percent}% = ${formatted}`;
  const symbol = currencySymbol(currency);
  return symbol ? `${percent}% = ${symbol}${formatted}` : `${percent}% = ${formatted} ${currency}`;
}

export function initialBudgetAlertDraft(budget: BillingBudget | null): BudgetAlertDraft {
  if (!budget) {
    return {
      displayName: '',
      amount: '',
      thresholds: DEFAULT_BUDGET_THRESHOLDS.map((item, index) => ({
        id: index + 1,
        percent: String(item.percent),
        forecast: Boolean(item.forecast),
      })),
      emailProjectOwners: false,
    };
  }
  return {
    displayName: budget.displayName,
    amount: budget.amount.type === 'specified' ? budget.amount.money.amount : '',
    thresholds: budget.thresholds.map((item, index) => ({
      id: index + 1,
      percent: String(Math.round(item.thresholdPercent * 100)),
      forecast: item.spendBasis === 'FORECASTED_SPEND',
    })),
    emailProjectOwners: budget.emailProjectOwners,
  };
}

export function nextSuggestedThresholdPercent(rows: readonly ThresholdDraft[]): string {
  const taken = new Set(rows.filter(row => !row.forecast).map(row => row.percent.trim()));
  const candidate = SUGGESTED_PERCENTS.find(percent => !taken.has(String(percent)));
  return candidate === undefined ? '' : String(candidate);
}

/** Parses one threshold percent input, returning the whole number or null when invalid. */
export function parseThresholdPercentDraft(raw: string): number | null {
  const trimmed = raw.trim();
  if (!WHOLE_NUMBER.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < BUDGET_LIMITS.minPercent || value > BUDGET_LIMITS.maxPercent) {
    return null;
  }
  return value;
}

/** Validates the form with the same rules and sentences as `parseBudgetAlert` on the server. */
export function validateBudgetAlertDraft(draft: BudgetAlertDraft, projectId: string): BudgetAlertValidation {
  const trimmedName = draft.displayName.trim();
  let displayNameError: string | null = null;
  if (trimmedName.length > BUDGET_LIMITS.displayNameMax) {
    displayNameError = `A budget name can be at most ${BUDGET_LIMITS.displayNameMax} characters.`;
  } else if (CONTROL_CHARACTERS.test(trimmedName)) {
    displayNameError = 'A budget name cannot contain line breaks or other control characters.';
  }

  const trimmedAmount = draft.amount.trim();
  let amountError: string | null = null;
  let parsedAmount: number | null = null;
  if (!DECIMAL_NUMBER.test(trimmedAmount)) {
    amountError = 'Enter a budget amount greater than 0.';
  } else if (TOO_MANY_DECIMALS.test(trimmedAmount)) {
    amountError = 'A budget amount can have at most 2 decimals.';
  } else {
    const num = Number(trimmedAmount);
    if (!Number.isFinite(num) || num <= 0) {
      amountError = 'Enter a budget amount greater than 0.';
    } else if (num > BUDGET_LIMITS.maxAmount) {
      amountError = `A budget amount can be at most ${BUDGET_LIMITS.maxAmount.toLocaleString('en-US')}.`;
    } else {
      parsedAmount = num;
    }
  }

  let thresholdsError: string | null = null;
  if (draft.thresholds.length < 1) {
    thresholdsError = 'Add at least one alert level.';
  } else if (draft.thresholds.length > BUDGET_LIMITS.maxThresholds) {
    thresholdsError = `A budget can have at most ${BUDGET_LIMITS.maxThresholds} alert levels.`;
  }

  const rowErrors: Record<number, string> = {};
  const seen = new Set<string>();
  const parsedThresholds: { percent: number; forecast: boolean }[] = [];
  let firstRowError: string | null = null;

  for (const row of draft.thresholds) {
    const percent = parseThresholdPercentDraft(row.percent);
    if (percent === null) {
      const msg = `Each alert level is a whole percent from ${BUDGET_LIMITS.minPercent} to ${BUDGET_LIMITS.maxPercent}.`;
      rowErrors[row.id] = msg;
      firstRowError ??= msg;
      continue;
    }
    const key = `${percent}:${row.forecast}`;
    if (seen.has(key)) {
      const msg = `The alert level ${percent}%${row.forecast ? ' of forecasted spend' : ''} is there twice.`;
      rowErrors[row.id] = msg;
      firstRowError ??= msg;
      continue;
    }
    seen.add(key);
    parsedThresholds.push({ percent, forecast: row.forecast });
  }

  const firstError = displayNameError ?? amountError ?? thresholdsError ?? firstRowError;
  if (firstError !== null || parsedAmount === null) {
    return { displayNameError, amountError, thresholdsError, rowErrors, firstError, parsedAmount, parsed: null };
  }

  parsedThresholds.sort((a, b) => a.percent - b.percent || Number(a.forecast) - Number(b.forecast));
  return {
    displayNameError: null,
    amountError: null,
    thresholdsError: null,
    rowErrors,
    firstError: null,
    parsedAmount,
    parsed: {
      displayName: trimmedName || defaultBudgetName(projectId),
      amount: parsedAmount,
      thresholds: parsedThresholds,
      emailProjectOwners: draft.emailProjectOwners,
    },
  };
}

export function budgetAlertsEqual(a: ParsedBudgetAlert, b: ParsedBudgetAlert): boolean {
  if (a.displayName !== b.displayName) return false;
  if (a.amount !== b.amount) return false;
  if (a.emailProjectOwners !== b.emailProjectOwners) return false;
  if (a.thresholds.length !== b.thresholds.length) return false;
  return a.thresholds.every((item, index) =>
    item.percent === b.thresholds[index]?.percent && item.forecast === b.thresholds[index]?.forecast,
  );
}

/** Builds the POST/PATCH body matching `BudgetAlertInput`. */
export function toBudgetAlertInput(draft: BudgetAlertDraft, parsed: ParsedBudgetAlert): BudgetAlertInput {
  const trimmedName = draft.displayName.trim();
  return {
    ...(trimmedName ? { displayName: trimmedName } : {}),
    amount: parsed.amount,
    thresholds: parsed.thresholds.map(({ percent, forecast }) => ({ percent, forecast })),
    emailProjectOwners: parsed.emailProjectOwners,
  };
}
