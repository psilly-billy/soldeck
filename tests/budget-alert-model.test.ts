import { describe, expect, it } from 'vitest';
import { BUDGET_LIMITS, MAX_PROJECT_BUDGETS } from '../packages/core/src/budget-alerts';
import type { BillingBudget, CloudTargetBilling } from '../packages/core/src/billing';
import {
  BUDGET_DISCONNECTED_REASON,
  BUDGET_ROLE_REASON,
  BUDGET_UNLINKED_REASON,
  budgetAlertsEqual,
  createBudgetGateReason,
  deleteBudgetGateReason,
  editBudgetGateReason,
  formatThresholdPreview,
  initialBudgetAlertDraft,
  resolveBudgetCurrency,
  toBudgetAlertInput,
  validateBudgetAlertDraft,
} from '../apps/web/src/components/workspace/budget-alert-model';

function makeBudget(overrides: Partial<BillingBudget> = {}): BillingBudget {
  return {
    name: 'billingAccounts/0123-4567/budgets/b1',
    displayName: 'Monthly Guardrail',
    scope: 'project',
    amount: { type: 'specified', money: { currency: 'USD', amount: '50.00' } },
    period: { type: 'calendar', calendarPeriod: 'MONTH' },
    thresholds: [
      { thresholdPercent: 0.5, spendBasis: 'CURRENT_SPEND' },
      { thresholdPercent: 0.9, spendBasis: 'CURRENT_SPEND' },
      { thresholdPercent: 1, spendBasis: 'FORECASTED_SPEND' },
    ],
    filterSummary: {
      projects: ['projects/example-project'],
      services: [],
      subaccounts: [],
      creditTypes: [],
      creditTypesTreatment: null,
      labels: {},
      resourceAncestors: [],
    },
    consoleUrl: 'https://console.cloud.google.com/billing/0123-4567/budgets',
    etag: 'etag-1',
    emailProjectOwners: false,
    editable: true,
    deletable: true,
    ...overrides,
  };
}

function makeBilling(overrides: Partial<CloudTargetBilling> = {}): CloudTargetBilling {
  return {
    cloudTargetId: 'target-1',
    connection: {
      status: 'available',
      data: {
        billingEnabled: true,
        billingAccountName: 'billingAccounts/0123-4567',
        consoleUrl: 'https://console.cloud.google.com/billing',
      },
      stale: false,
      observedAt: '2026-12-02T12:00:00.000Z',
    },
    budgets: {
      status: 'available',
      data: [makeBudget()],
      stale: false,
      observedAt: '2026-12-02T12:00:00.000Z',
    },
    attemptedAt: '2026-12-02T12:00:00.000Z',
    nextRefreshAt: null,
    budgetAccess: { canCreate: true, canUpdate: true, canDelete: true, currency: 'USD' },
    ...overrides,
  };
}

describe('budget-alert-model gating', () => {
  it('blocks create when disconnected, unlinked, lacking permission, or at the project limit', () => {
    expect(createBudgetGateReason(makeBilling(), true)).toBe(BUDGET_DISCONNECTED_REASON);

    const unlinked = makeBilling({
      connection: { status: 'unlinked', data: { billingEnabled: false, billingAccountName: null, consoleUrl: '' }, stale: false, observedAt: null },
    });
    expect(createBudgetGateReason(unlinked, false)).toBe(BUDGET_UNLINKED_REASON);

    const noPerm = makeBilling({
      budgetAccess: { canCreate: false, canUpdate: true, canDelete: true, currency: 'USD' },
    });
    expect(createBudgetGateReason(noPerm, false)).toBe(BUDGET_ROLE_REASON);

    const atLimit = makeBilling({
      budgets: {
        status: 'available',
        data: Array.from({ length: MAX_PROJECT_BUDGETS }, (_, i) => makeBudget({ name: `billingAccounts/0123-4567/budgets/b${i}` })),
        stale: false,
        observedAt: null,
      },
    });
    expect(createBudgetGateReason(atLimit, false)).toContain(String(MAX_PROJECT_BUDGETS));

    // Budgets belonging to the whole billing account (deletable: false) do not count towards this project's limit.
    const mixedLimit = makeBilling({
      budgets: {
        status: 'available',
        data: [
          ...Array.from({ length: MAX_PROJECT_BUDGETS - 1 }, (_, i) => makeBudget({ name: `billingAccounts/0123-4567/budgets/own-${i}`, deletable: true })),
          makeBudget({ name: 'billingAccounts/0123-4567/budgets/shared', scope: 'billing_account', editable: false, deletable: false }),
        ],
        stale: false,
        observedAt: null,
      },
    });
    expect(createBudgetGateReason(mixedLimit, false)).toBeNull();

    // Unknown access keeps create enabled so the server decides.
    expect(createBudgetGateReason(makeBilling({ budgetAccess: null }), false)).toBeNull();
  });

  it('blocks edit and delete with specific reasons for non-editable, non-deletable, and missing permissions', () => {
    const billing = makeBilling();
    const shared = makeBudget({ scope: 'multiple_projects', editable: false, deletable: false });
    const customPeriod = makeBudget({ editable: false, deletable: true });

    expect(editBudgetGateReason(shared, billing, false)).toMatch(/covers more than this project/i);
    expect(deleteBudgetGateReason(shared, billing, false)).toMatch(/covers more than this project/i);

    expect(editBudgetGateReason(customPeriod, billing, false)).toMatch(/not a monthly budget with a set amount/i);
    expect(deleteBudgetGateReason(customPeriod, billing, false)).toBeNull();

    const noWrite = makeBilling({
      budgetAccess: { canCreate: true, canUpdate: false, canDelete: false, currency: 'USD' },
    });
    expect(editBudgetGateReason(makeBudget(), noWrite, false)).toBe(BUDGET_ROLE_REASON);
    expect(deleteBudgetGateReason(makeBudget(), noWrite, false)).toBe(BUDGET_ROLE_REASON);
  });
});

describe('budget-alert-model currency and preview formatting', () => {
  it('resolves currency from the edited budget, then budgetAccess, then an existing budget', () => {
    const eurBudget = makeBudget({ amount: { type: 'specified', money: { currency: 'EUR', amount: '100' } } });
    expect(resolveBudgetCurrency(makeBilling(), eurBudget)).toBe('EUR');
    expect(resolveBudgetCurrency(makeBilling({ budgetAccess: { canCreate: true, canUpdate: true, canDelete: true, currency: 'GBP' } }))).toBe('GBP');
    expect(resolveBudgetCurrency(makeBilling({ budgetAccess: null, budgets: { status: 'available', data: [eurBudget], stale: false, observedAt: null } }))).toBe('EUR');
    expect(resolveBudgetCurrency(makeBilling({ budgetAccess: null, budgets: { status: 'available', data: [], stale: false, observedAt: null } }))).toBeNull();
  });

  it('formats threshold preview lines cleanly without floating point drift', () => {
    expect(formatThresholdPreview(50, 50, 'USD')).toBe('50% = $25.00');
    expect(formatThresholdPreview(100, 90, 'EUR')).toBe('90% = €90.00');
    expect(formatThresholdPreview(33.33, 50, 'GBP')).toBe('50% = £16.67');
    expect(formatThresholdPreview(1000, 120, 'JPY')).toBe('120% = 1,200.00 JPY');
    expect(formatThresholdPreview(50, 50, null)).toBe('50% = 25.00');
  });
});

describe('budget-alert-model validation and payload building', () => {
  it('validates amount, name, duplicate levels, and too many levels with server wording', () => {
    const base = initialBudgetAlertDraft(null);

    expect(validateBudgetAlertDraft({ ...base, amount: '' }, 'demo').amountError).toBe('Enter a budget amount greater than 0.');
    expect(validateBudgetAlertDraft({ ...base, amount: '0' }, 'demo').amountError).toBe('Enter a budget amount greater than 0.');
    expect(validateBudgetAlertDraft({ ...base, amount: '-5' }, 'demo').amountError).toBe('Enter a budget amount greater than 0.');
    expect(validateBudgetAlertDraft({ ...base, amount: '12.345' }, 'demo').amountError).toBe('A budget amount can have at most 2 decimals.');
    expect(validateBudgetAlertDraft({ ...base, amount: String(BUDGET_LIMITS.maxAmount + 1) }, 'demo').amountError)
      .toBe(`A budget amount can be at most ${BUDGET_LIMITS.maxAmount.toLocaleString('en-US')}.`);

    expect(validateBudgetAlertDraft({ ...base, amount: '50', displayName: 'a'.repeat(BUDGET_LIMITS.displayNameMax + 1) }, 'demo').displayNameError)
      .toBe(`A budget name can be at most ${BUDGET_LIMITS.displayNameMax} characters.`);

    const duplicate = validateBudgetAlertDraft({
      ...base,
      amount: '50',
      thresholds: [
        { id: 1, percent: '50', forecast: false },
        { id: 2, percent: '50', forecast: false },
      ],
    }, 'demo');
    expect(duplicate.rowErrors[2]).toBe('The alert level 50% is there twice.');

    // Same percent with actual vs forecast is allowed.
    const actualAndForecast = validateBudgetAlertDraft({
      ...base,
      amount: '50',
      thresholds: [
        { id: 1, percent: '50', forecast: false },
        { id: 2, percent: '50', forecast: true },
      ],
    }, 'demo');
    expect(actualAndForecast.firstError).toBeNull();

    const tooMany = validateBudgetAlertDraft({
      ...base,
      amount: '50',
      thresholds: [10, 20, 30, 40, 50, 60].map((percent, id) => ({ id, percent: String(percent), forecast: false })),
    }, 'demo');
    expect(tooMany.thresholdsError).toBe(`A budget can have at most ${BUDGET_LIMITS.maxThresholds} alert levels.`);

    const emptyLevels = validateBudgetAlertDraft({ ...base, amount: '50', thresholds: [] }, 'demo');
    expect(emptyLevels.thresholdsError).toBe('Add at least one alert level.');
  });

  it('compares parsed alerts ignoring threshold order and builds the contract request body', () => {
    const budget = makeBudget();
    const draft = initialBudgetAlertDraft(budget);
    const initial = validateBudgetAlertDraft(draft, 'example-project').parsed!;
    const reordered = validateBudgetAlertDraft({
      ...draft,
      amount: '50',
      thresholds: [...draft.thresholds].reverse(),
    }, 'example-project').parsed!;
    expect(budgetAlertsEqual(initial, reordered)).toBe(true);

    const createDraft = { ...initialBudgetAlertDraft(null), amount: '75.50', emailProjectOwners: true };
    const createParsed = validateBudgetAlertDraft(createDraft, 'example-project').parsed!;
    expect(toBudgetAlertInput(createDraft, createParsed)).toEqual({
      amount: 75.5,
      thresholds: [
        { percent: 50, forecast: false },
        { percent: 90, forecast: false },
        { percent: 100, forecast: false },
      ],
      emailProjectOwners: true,
    });
  });
});
