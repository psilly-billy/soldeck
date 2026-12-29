// The billing adapter for the fake cloud mode (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. It never calls Google.
// Only the places that choose between the fake and the real adapter import it (eslint.config.mjs).
import {
  billingAccountBudgetsConsoleUrl,
  billingConsoleUrl,
  type BillingBudget,
  type BillingPort,
  type ProjectBillingInfo,
} from '../../../core/src/billing';
import {
  budgetConflictError, budgetNotFoundError, budgetPermissionError,
  type BudgetAccess, type ParsedBudgetAlert,
} from '../../../core/src/budget-alerts';

type FakeResponse<T> = T | Error;
type FakeBillingResponses = {
  connection?: FakeResponse<ProjectBillingInfo>;
  /** Budgets Google has that Soldeck did not create here; budgets created through the fake are listed after them. */
  budgets?: FakeResponse<BillingBudget[]>;
  budgetAccess?: FakeResponse<BudgetAccess>;
};

function fakeValue<T>(value: FakeResponse<T>): T {
  if (value instanceof Error) throw value;
  return structuredClone(value);
}

export class FakeBillingAdapter implements BillingPort {
  readonly calls: (
    | { method: 'readBillingInfo'; projectId: string }
    | { method: 'listBudgets'; projectId: string; billingAccountName: string }
    | { method: 'readBudgetAccess'; projectId: string; billingAccountName: string }
    | { method: 'createBudget'; projectId: string; billingAccountName: string; input: ParsedBudgetAlert; currency: string | null }
    | { method: 'updateBudget'; projectId: string; budgetName: string; input: ParsedBudgetAlert; etag: string | null; currency: string | null }
    | { method: 'deleteBudget'; projectId: string; budgetName: string }
  )[] = [];

  /** Budgets created through this fake, kept in memory so create, list, edit and delete go round. */
  readonly created: BillingBudget[] = [];
  /** Switches for tests: refuse every budget change as Google does without the Costs Manager role. */
  denyBudgetWrites = false;
  /** Answer the next edit as Google does when the budget changed since it was read. */
  conflictOnNextUpdate = false;
  private sequence = 0;

  constructor(readonly responses: FakeBillingResponses = {}) {}

  async readBillingInfo({ projectId }: { projectId: string }) {
    this.calls.push({ method: 'readBillingInfo', projectId });
    return fakeValue(this.responses.connection ?? {
      billingEnabled: true, billingAccountName: 'billingAccounts/AAAAAA-BBBBBB-CCCCCC', consoleUrl: billingConsoleUrl(projectId),
    });
  }

  async listBudgets({ projectId }: { projectId: string }, billingAccountName: string) {
    this.calls.push({ method: 'listBudgets', projectId, billingAccountName });
    const own = this.created.filter(budget => budget.name.startsWith(`${billingAccountName}/budgets/`)
      && budget.filterSummary.projects.includes(`projects/${projectId}`));
    return [...fakeValue(this.responses.budgets ?? []), ...structuredClone(own)];
  }

  async readBudgetAccess({ projectId }: { projectId: string }, billingAccountName: string) {
    this.calls.push({ method: 'readBudgetAccess', projectId, billingAccountName });
    const allowed = !this.denyBudgetWrites;
    return fakeValue(this.responses.budgetAccess ?? { canCreate: allowed, canUpdate: allowed, canDelete: allowed, currency: 'USD' });
  }

  async createBudget({ projectId }: { projectId: string }, billingAccountName: string, input: ParsedBudgetAlert, currency: string | null) {
    this.calls.push({ method: 'createBudget', projectId, billingAccountName, input: structuredClone(input), currency });
    if (this.denyBudgetWrites) throw budgetPermissionError();
    const budget: BillingBudget = {
      name: `${billingAccountName}/budgets/fake-budget-${++this.sequence}`,
      displayName: input.displayName,
      scope: 'project',
      amount: { type: 'specified', money: { currency: currency ?? 'USD', amount: String(input.amount) } },
      period: { type: 'calendar', calendarPeriod: 'MONTH' },
      thresholds: [],
      filterSummary: {
        projects: [`projects/${projectId}`], services: [], subaccounts: [], creditTypes: [],
        creditTypesTreatment: 'INCLUDE_ALL_CREDITS', labels: {}, resourceAncestors: [],
      },
      consoleUrl: billingAccountBudgetsConsoleUrl(billingAccountName),
      etag: null,
      emailProjectOwners: false,
      editable: true,
      deletable: true,
    };
    this.apply(budget, input);
    this.created.push(budget);
    return structuredClone(budget);
  }

  async updateBudget({ projectId }: { projectId: string }, budgetName: string, input: ParsedBudgetAlert, etag: string | null,
    currency: string | null) {
    this.calls.push({ method: 'updateBudget', projectId, budgetName, input: structuredClone(input), etag, currency });
    if (this.denyBudgetWrites) throw budgetPermissionError();
    const budget = this.created.find(item => item.name === budgetName);
    if (!budget) throw budgetNotFoundError();
    if (this.conflictOnNextUpdate || (etag && etag !== budget.etag)) {
      this.conflictOnNextUpdate = false;
      throw budgetConflictError();
    }
    this.apply(budget, input);
    return structuredClone(budget);
  }

  async deleteBudget({ projectId }: { projectId: string }, budgetName: string) {
    this.calls.push({ method: 'deleteBudget', projectId, budgetName });
    if (this.denyBudgetWrites) throw budgetPermissionError();
    const index = this.created.findIndex(item => item.name === budgetName);
    if (index < 0) throw budgetNotFoundError();
    this.created.splice(index, 1);
  }

  private apply(budget: BillingBudget, input: ParsedBudgetAlert) {
    budget.displayName = input.displayName;
    const currency = budget.amount.type === 'specified' ? budget.amount.money.currency : 'USD';
    budget.amount = { type: 'specified', money: { currency, amount: String(input.amount) } };
    budget.thresholds = input.thresholds.map(threshold => ({
      thresholdPercent: threshold.percent / 100, spendBasis: threshold.forecast ? 'FORECASTED_SPEND' : 'CURRENT_SPEND',
    }));
    budget.emailProjectOwners = input.emailProjectOwners;
    budget.etag = `fake-etag-${++this.sequence}`;
  }
}
