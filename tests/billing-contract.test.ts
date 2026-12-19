import { expect, test } from 'vitest';
import { billingAccountBudgetsConsoleUrl, billingConsoleUrl } from '../packages/core/src';

test('encodes console URL components', () => {
  expect(billingConsoleUrl('x&y')).toContain('project=x%26y');
  expect(billingAccountBudgetsConsoleUrl('billingAccounts/AA-BB')).toMatch(/\/billing\/AA-BB\/budgets$/);
});
