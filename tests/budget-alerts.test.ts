import { describe, expect, test } from 'vitest';
import {
  BUDGET_LIMITS, DEFAULT_BUDGET_THRESHOLDS, budgetMoney, parseBudgetAlert, parseBudgetDelete, parseBudgetUpdate,
} from '../packages/core/src/budget-alerts';
import { BillingError } from '../packages/core/src/billing';

const projectId = 'target-project';

function refusal(run: () => unknown): BillingError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(BillingError);
    expect(error).toMatchObject({ code: 'invalid_request', status: 400 });
    return error as BillingError;
  }
  throw new Error('expected a refusal');
}

describe('parseBudgetAlert', () => {
  test('fills the defaults and sorts the alert levels', () => {
    expect(parseBudgetAlert({ amount: 250.5, thresholds: [{ percent: 100 }, { percent: 90, forecast: true }, { percent: 90 }] }, projectId))
      .toEqual({
        displayName: 'target-project monthly budget', amount: 250.5, emailProjectOwners: false,
        thresholds: [{ percent: 90, forecast: false }, { percent: 90, forecast: true }, { percent: 100, forecast: false }],
      });
    expect(parseBudgetAlert({ displayName: '  Team spend ', amount: 1, thresholds: DEFAULT_BUDGET_THRESHOLDS, emailProjectOwners: true }, projectId))
      .toMatchObject({ displayName: 'Team spend', emailProjectOwners: true, thresholds: [{ percent: 50 }, { percent: 90 }, { percent: 100 }] });
    expect(parseBudgetAlert({ displayName: '   ', amount: 1, thresholds: [{ percent: 1 }] }, projectId).displayName)
      .toBe('target-project monthly budget');
  });

  test('refuses amounts that are not positive, have more than 2 decimals or are too large', () => {
    for (const amount of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, '10', null, undefined]) {
      expect(refusal(() => parseBudgetAlert({ amount, thresholds: [{ percent: 50 }] }, projectId)).message)
        .toBe('Enter a budget amount greater than 0.');
    }
    expect(refusal(() => parseBudgetAlert({ amount: 1.005, thresholds: [{ percent: 50 }] }, projectId)).message)
      .toBe('A budget amount can have at most 2 decimals.');
    expect(refusal(() => parseBudgetAlert({ amount: 1e-7, thresholds: [{ percent: 50 }] }, projectId)).message)
      .toBe('A budget amount can have at most 2 decimals.');
    expect(refusal(() => parseBudgetAlert({ amount: BUDGET_LIMITS.maxAmount + 1, thresholds: [{ percent: 50 }] }, projectId)).message)
      .toBe('A budget amount can be at most 1,000,000,000.');
    expect(parseBudgetAlert({ amount: BUDGET_LIMITS.maxAmount, thresholds: [{ percent: 50 }] }, projectId).amount).toBe(1_000_000_000);
  });

  test('refuses missing, too many, duplicate and out-of-range alert levels', () => {
    expect(refusal(() => parseBudgetAlert({ amount: 1, thresholds: [] }, projectId)).message).toBe('Add at least one alert level.');
    expect(refusal(() => parseBudgetAlert({ amount: 1 }, projectId)).message).toBe('Add at least one alert level.');
    const six = [10, 20, 30, 40, 50, 60].map(percent => ({ percent }));
    expect(refusal(() => parseBudgetAlert({ amount: 1, thresholds: six }, projectId)).message).toBe('A budget can have at most 5 alert levels.');
    expect(refusal(() => parseBudgetAlert({ amount: 1, thresholds: [{ percent: 50 }, { percent: 50, forecast: false }] }, projectId)).message)
      .toBe('The alert level 50% is there twice.');
    expect(refusal(() => parseBudgetAlert({ amount: 1, thresholds: [{ percent: 80, forecast: true }, { percent: 80, forecast: true }] }, projectId)).message)
      .toBe('The alert level 80% of forecasted spend is there twice.');
    for (const percent of [0, 501, 50.5, '50']) {
      expect(refusal(() => parseBudgetAlert({ amount: 1, thresholds: [{ percent }] }, projectId)).message)
        .toBe('Each alert level is a whole percent from 1 to 500.');
    }
    expect(refusal(() => parseBudgetAlert({ amount: 1, thresholds: [{ percent: 50, forecast: 'yes' }] }, projectId)).message)
      .toBe('Say yes or no for alerting on forecasted spend.');
    expect(refusal(() => parseBudgetAlert({ amount: 1, thresholds: [50] }, projectId)).message).toBe('Each alert level needs a percent.');
  });

  test('refuses unknown fields, bad names and a bad owners switch', () => {
    expect(refusal(() => parseBudgetAlert({ amount: 1, thresholds: [{ percent: 50 }], currencyCode: 'EUR' }, projectId)).message)
      .toBe('The budget has a field Soldeck does not know: currencyCode.');
    expect(refusal(() => parseBudgetAlert({ amount: 1, thresholds: [{ percent: 50, pubsub: 'x' }] }, projectId)).message)
      .toBe('An alert level has a field Soldeck does not know: pubsub.');
    expect(refusal(() => parseBudgetAlert({ amount: 1, thresholds: [{ percent: 50 }], displayName: 'x'.repeat(61) }, projectId)).message)
      .toBe('A budget name can be at most 60 characters.');
    expect(refusal(() => parseBudgetAlert({ amount: 1, thresholds: [{ percent: 50 }], displayName: 'a\nb' }, projectId)).message)
      .toMatch(/line breaks/);
    expect(refusal(() => parseBudgetAlert({ amount: 1, thresholds: [{ percent: 50 }], emailProjectOwners: 'yes' }, projectId)).message)
      .toBe('Say yes or no for emailing the project owners.');
    for (const input of [null, [], 'budget']) refusal(() => parseBudgetAlert(input, projectId));
  });

  test('no message has an em dash', () => {
    const inputs: unknown[] = [null, { amount: 0 }, { amount: 1.001 }, { amount: 1, thresholds: [] }, { amount: 1, thresholds: [{ percent: 0 }] }];
    for (const input of inputs) expect(refusal(() => parseBudgetAlert(input, projectId)).message).not.toContain('\u2014');
  });
});

describe('edits and deletes', () => {
  test('an edit carries the budget name and its etag beside the settings', () => {
    expect(parseBudgetUpdate({ name: 'billingAccounts/AA-BB/budgets/b1', etag: 'e1', amount: 5, thresholds: [{ percent: 100 }] }, projectId))
      .toEqual({
        name: 'billingAccounts/AA-BB/budgets/b1', etag: 'e1',
        alert: { displayName: 'target-project monthly budget', amount: 5, emailProjectOwners: false, thresholds: [{ percent: 100, forecast: false }] },
      });
    expect(parseBudgetUpdate({ name: 'n', amount: 5, thresholds: [{ percent: 100 }] }, projectId).etag).toBeNull();
    expect(refusal(() => parseBudgetUpdate({ amount: 5, thresholds: [{ percent: 100 }] }, projectId)).message).toBe('Say which budget to change.');
    expect(refusal(() => parseBudgetUpdate({ name: 'n', etag: 5, amount: 5, thresholds: [{ percent: 100 }] }, projectId)).message)
      .toBe('The budget version is not valid.');
  });

  test('a delete names the budget and nothing else', () => {
    expect(parseBudgetDelete({ name: 'billingAccounts/AA-BB/budgets/b1' })).toEqual({ name: 'billingAccounts/AA-BB/budgets/b1' });
    expect(refusal(() => parseBudgetDelete({})).message).toBe('Say which budget to delete.');
    expect(refusal(() => parseBudgetDelete({ name: 'x', force: true })).message).toMatch(/does not know: force/);
  });
});

test('the amount becomes Google units and nanos without floating point drift', () => {
  expect(budgetMoney(100)).toEqual({ units: '100', nanos: 0 });
  expect(budgetMoney(0.1)).toEqual({ units: '0', nanos: 100_000_000 });
  expect(budgetMoney(1234.56)).toEqual({ units: '1234', nanos: 560_000_000 });
  expect(budgetMoney(1_000_000_000)).toEqual({ units: '1000000000', nanos: 0 });
});
