// The billing adapter for the fake cloud mode (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. It never calls Google.
// Only the places that choose between the fake and the real adapter import it (eslint.config.mjs).
import {
  billingConsoleUrl,
  type BillingBudget,
  type BillingPort,
  type ProjectBillingInfo,
} from '../../../core/src/billing';

type FakeResponse<T> = T | Error;
type FakeBillingResponses = {
  connection?: FakeResponse<ProjectBillingInfo>;
  budgets?: FakeResponse<BillingBudget[]>;
};

function fakeValue<T>(value: FakeResponse<T>): T {
  if (value instanceof Error) throw value;
  return structuredClone(value);
}

export class FakeBillingAdapter implements BillingPort {
  readonly calls: (
    | { method: 'readBillingInfo'; projectId: string }
    | { method: 'listBudgets'; projectId: string; billingAccountName: string }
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
}
