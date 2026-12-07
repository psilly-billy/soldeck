import { describe, expect, it } from 'vitest';
import {
  budgetFilterTags,
  budgetPeriodLabel,
  budgetScopeLabel,
  formatDecimalMoney,
  formatInvoiceMonth,
  previousMonthDeltaPercent,
} from '../apps/web/src/components/workspace/billing-model';

describe('billing-model helpers', () => {
  it('formats decimal money strings including negative credits and zero-denominator comparisons', () => {
    expect(formatDecimalMoney('1234.5', 'USD')).toBe('$1,234.50 USD');
    expect(formatDecimalMoney('12.349', 'USD')).toBe('$12.35 USD');
    expect(formatDecimalMoney('9.995', 'USD')).toBe('$10.00 USD');
    expect(formatDecimalMoney('-0.004', 'USD')).toBe('$0.00 USD');
    expect(formatDecimalMoney('-42.15', 'USD')).toBe('-$42.15 USD');
    expect(formatDecimalMoney('99.00', 'JPY')).toBe('99.00 JPY');
    expect(formatInvoiceMonth('202612')).toBe('2026-12');

    expect(previousMonthDeltaPercent(
      { gross: '120', credits: '0', net: '120', rowCount: '1', latestExportTime: null },
      { gross: '100', credits: '0', net: '100', rowCount: '1', latestExportTime: null },
    )).toBe('+20.0% vs previous invoice month total');

    expect(previousMonthDeltaPercent(
      { gross: '50', credits: '0', net: '50', rowCount: '1', latestExportTime: null },
      { gross: '0', credits: '0', net: '0', rowCount: '0', latestExportTime: null },
    )).toBeNull();
  });

  it('formats budget scope, period, and filter tags', () => {
    expect(budgetScopeLabel('multiple_projects')).toBe('Multiple projects');
    expect(budgetPeriodLabel({ type: 'calendar', calendarPeriod: 'MONTH' })).toBe('Calendar month');
    expect(budgetFilterTags({
      name: 'b1',
      displayName: 'Prod',
      scope: 'filtered',
      amount: { type: 'last_period' },
      period: { type: 'calendar', calendarPeriod: 'MONTH' },
      thresholds: [],
      filterSummary: {
        projects: ['projects/1'],
        services: ['services/1'],
        subaccounts: [],
        creditTypes: [],
        creditTypesTreatment: 'INCLUDE_ALL_CREDITS',
        labels: { env: ['prod'] },
        resourceAncestors: ['folders/123'],
      },
      consoleUrl: 'https://console.cloud.google.com/billing',
    })).toEqual(['1 service filter', 'Credits: INCLUDE_ALL_CREDITS', '1 ancestor filter', '1 label filter']);
  });
});
