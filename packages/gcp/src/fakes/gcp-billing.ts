// The billing adapter for the fake cloud mode (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. It never calls Google.
// Only the places that choose between the fake and the real adapter import it (eslint.config.mjs).
import {
  billingConsoleUrl,
  previousInvoiceMonth,
  type BillingBudget,
  type BillingCosts,
  type BillingExportConfigInput,
  type BillingPeriodTotal,
  type BillingPort,
  type ProjectBillingInfo,
} from '../../../core/src/billing';

type FakeResponse<T> = T | Error;
type FakeBillingResponses = {
  connection?: FakeResponse<ProjectBillingInfo>;
  budgets?: FakeResponse<BillingBudget[]>;
  costs?: FakeResponse<BillingCosts> | ((invoiceMonth: string) => BillingCosts);
  scenario?: 'empty' | 'multi_currency' | 'credits' | 'year_rollover';
};

function fakeValue<T>(value: FakeResponse<T>): T {
  if (value instanceof Error) throw value;
  return structuredClone(value);
}

export class FakeBillingAdapter implements BillingPort {
  readonly calls: (
    | { method: 'readBillingInfo'; projectId: string }
    | { method: 'listBudgets'; projectId: string; billingAccountName: string }
    | { method: 'readCosts'; projectId: string; config: BillingExportConfigInput; invoiceMonth: string }
  )[] = [];

  constructor(readonly responses: FakeBillingResponses = {}) {}

  async readBillingInfo({ projectId }: { projectId: string }) {
    this.calls.push({ method: 'readBillingInfo', projectId });
    return fakeValue(this.responses.connection ?? {
      billingEnabled: true, billingAccountName: 'billingAccounts/AAAAAA-BBBBBB-CCCCCC', consoleUrl: billingConsoleUrl(projectId),
    });
  }

  async listBudgets({ projectId }: { projectId: string }, billingAccountName: string) {
    this.calls.push({ method: 'listBudgets', projectId, billingAccountName });
    return fakeValue(this.responses.budgets ?? []);
  }

  async readCosts({ projectId }: { projectId: string }, config: BillingExportConfigInput, invoiceMonth: string) {
    this.calls.push({ method: 'readCosts', projectId, config: { ...config }, invoiceMonth });
    const { costs, scenario = 'empty' } = this.responses;
    if (costs) return fakeValue(typeof costs === 'function' ? costs(invoiceMonth) : costs);
    const currentMonth = scenario === 'year_rollover' ? invoiceMonth.slice(0, 4) + '01' : invoiceMonth;
    const total: BillingPeriodTotal = { gross: '100', credits: '-25', net: '75', rowCount: '2', latestExportTime: null };
    return {
      invoiceMonth: currentMonth,
      previousInvoiceMonth: previousInvoiceMonth(currentMonth),
      currencies: (scenario === 'empty' ? [] : scenario === 'multi_currency' ? ['EUR', 'USD'] : ['USD'])
        .map(currency => ({ currency, current: total, previous: total, services: [], skus: [], daily: [] })),
    };
  }
}
