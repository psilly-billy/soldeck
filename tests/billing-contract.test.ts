import { expect, test } from 'vitest';
import {
  BillingError, billingAccountBudgetsConsoleUrl, billingConsoleUrl, isValidInvoiceMonth,
  parseBillingExportConfigInput, previousInvoiceMonth,
} from '../packages/core/src';

const valid = { billingProjectId: 'billing-project', datasetId: 'Export_123', tableName: 'Export_Table' };

test('validates BigQuery identifiers without normalizing or accepting extra fields', () => {
  expect(parseBillingExportConfigInput(valid)).toEqual(valid);
  expect(parseBillingExportConfigInput({ ...valid, tableName: 'A'.repeat(1024) }).tableName).toHaveLength(1024);
  for (const input of [
    null, [], {}, { ...valid, revision: 'uuid' }, { ...valid, billingProjectId: 'Billing-project' },
    { ...valid, billingProjectId: 'billing-project-' }, { ...valid, datasetId: 'bad.dataset' },
    { ...valid, datasetId: 'a'.repeat(1025) }, { ...valid, tableName: 'name\n' },
    { ...valid, tableName: 'table`' },
  ]) expect(() => parseBillingExportConfigInput(input)).toThrow(BillingError);
});

test('formats preceding invoice months and encodes console URL components', () => {
  expect(previousInvoiceMonth('202601')).toBe('202512');
  expect(previousInvoiceMonth('202612')).toBe('202611');
  for (const month of [202601, '2026-01', '202600', '202613', '202601\n', '000001']) {
    expect(isValidInvoiceMonth(month)).toBe(false);
  }
  expect(billingConsoleUrl('x&y')).toContain('project=x%26y');
  expect(billingAccountBudgetsConsoleUrl('billingAccounts/AA-BB')).toMatch(/\/billing\/AA-BB\/budgets$/);
});
