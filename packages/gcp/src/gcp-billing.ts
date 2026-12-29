import {
  BillingError,
  billingAccountBudgetsConsoleUrl,
  billingConsoleUrl,
  type BillingBudget,
  type BillingPort,
  type ProjectBillingInfo,
} from '../../core/src/billing';
import {
  BUDGET_NAME_PATTERN, BUDGET_PERMISSIONS, budgetConflictError, budgetMoney, budgetNotFoundError, budgetWriteGuidance,
  type BudgetAccess, type ParsedBudgetAlert,
} from '../../core/src/budget-alerts';
import { GCP_SERVICE_NAME_PATTERN } from '../../core/src/apis';
import { GcpCredentialsError, rememberQuotaProjectRefused } from './gcp-user-credentials';
import { isUserProjectDenied } from './gcp-denied';
import { GcpUserTokenProvider } from './gcp-token-provider';
import { GoogleInvalidAnswerError, readGoogleBody, readGoogleError, readGoogleJson } from './google-json';
import { googleFetch, isGoogleRead, isTransientAnswer, transientReadMessage, type TransientReadOptions } from './transient-read';

export type { BillingPort } from '../../core/src/billing';

const billingApi = 'cloudbilling.googleapis.com';
const budgetsApi = 'billingbudgets.googleapis.com';
const projectsApi = 'cloudresourcemanager.googleapis.com';
const roles: Record<string, string[]> = {
  [billingApi]: ['roles/browser'],
  [budgetsApi]: ['roles/billing.viewer'],
  [projectsApi]: ['roles/browser'],
};
const permissionGuidance: Record<string, string> = {
  [billingApi]: 'Your Google account needs the Browser role on this project to see its billing account.',
  [budgetsApi]: 'Your Google account needs the Billing Account Viewer role on the billing account this project uses.',
  [projectsApi]: 'Your Google account needs the Browser role on this project.',
};

interface GoogleReason {
  reason?: string;
  metadata?: { service?: string; consumer?: string };
  message?: string;
}

interface GoogleError {
  status?: string;
  errors?: GoogleReason[];
  details?: GoogleReason[];
  message?: string;
}

const GCP_PROJECT_ID_PATTERN = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const CONSUMER_PROJECT_ID_PATTERN = /^projects\/([a-z][a-z0-9-]{4,28}[a-z0-9])$/;
const CONSUMER_PROJECT_NUMBER_PATTERN = /^projects\/(\d{1,20})$/;

function extractErrorConsumer(error: GoogleError = {}): string | undefined {
  const details = [...(error.details ?? []), ...(error.errors ?? [])];
  const disabled = details.find(detail => detail.reason?.toLowerCase() === 'service_disabled');
  return typeof disabled?.metadata?.consumer === 'string' ? disabled.metadata.consumer.trim() : undefined;
}

/** `write`: the request changes a budget, so a refusal names the role that may, and a changed etag is a conflict. */
function providerError(api: string, status: number, error: GoogleError = {}, consumerProjectId?: string, write = false): BillingError {
  const details = [...(error.details ?? []), ...(error.errors ?? [])];
  const reasons = details.map(detail => detail.reason?.toLowerCase());
  if (reasons.includes('service_disabled') || reasons.includes('accessnotconfigured')) {
    const disabled = details.find(detail => detail.reason?.toLowerCase() === 'service_disabled');
    const service = disabled?.metadata?.service ?? api;
    const rawConsumer = typeof disabled?.metadata?.consumer === 'string' ? disabled.metadata.consumer.trim() : undefined;
    let targetProjectId: string | undefined;
    if (rawConsumer) {
      const idMatch = CONSUMER_PROJECT_ID_PATTERN.exec(rawConsumer);
      if (idMatch) {
        targetProjectId = idMatch[1];
      } else if (consumerProjectId && GCP_PROJECT_ID_PATTERN.test(consumerProjectId) && !CONSUMER_PROJECT_NUMBER_PATTERN.test(rawConsumer)) {
        targetProjectId = undefined;
      } else {
        targetProjectId = undefined;
      }
    } else if (consumerProjectId && GCP_PROJECT_ID_PATTERN.test(consumerProjectId)) {
      targetProjectId = consumerProjectId;
    }
    return new BillingError('api_disabled', `The ${service} API is turned off${targetProjectId ? ` in ${targetProjectId}` : ''}.`, 503,
      { api: service,
        message: service === budgetsApi && targetProjectId
          ? `Soldeck counts budget reads against ${targetProjectId}, so the Billing Budgets API must be on there. Turn it on in the APIs tab.`
          : `Enable ${service} in Google Cloud.`,
        ...(targetProjectId && typeof service === 'string' && GCP_SERVICE_NAME_PATTERN.test(service) && service.trim() === service && {
          enableApi: { serviceName: service, projectId: targetProjectId },
        }),
      });
  }
  if (status === 401 || status === 403 || error.status === 'PERMISSION_DENIED' ||
      reasons.includes('accessdenied') || reasons.includes('permission_denied') || reasons.includes('forbidden')) {
    if (write && api === budgetsApi) {
      return new BillingError('permission_denied', 'Google Cloud did not let your account change budgets on this billing account.', 403,
        budgetWriteGuidance());
    }
    return new BillingError('permission_denied', 'Google Cloud denied billing access.', 403,
      { api, roles: roles[api], message: permissionGuidance[api] });
  }
  // A changed etag is answered 400 FAILED_PRECONDITION "Precondition check failed."
  if (write && (status === 409 || status === 412 || error.status === 'ABORTED'
    || (error.status === 'FAILED_PRECONDITION' && /precondition check failed/i.test(String(error.message ?? ''))))) return budgetConflictError();
  if (write && (status === 404 || error.status === 'NOT_FOUND')) return budgetNotFoundError();
  if (write && (status === 400 || error.status === 'INVALID_ARGUMENT' || error.status === 'FAILED_PRECONDITION')) {
    // Google's own sentence says what it refused (a currency or a limit, for example).
    const said = typeof error.message === 'string' ? error.message.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
    return new BillingError('invalid_request', 'Google Cloud refused these budget settings.', 400,
      { api, message: said ? `Google Cloud said: ${said}` : 'Check the amount and the alert levels, then try again.' });
  }
  if (status === 408 || status === 504 || error.status === 'DEADLINE_EXCEEDED') {
    return new BillingError('provider_timeout', 'Google Cloud billing request timed out.', 504);
  }
  if (status === 429 || status >= 500) {
    return new BillingError('provider_unavailable', 'Google Cloud billing is temporarily unavailable.', 503);
  }
  return new BillingError('provider_error', 'Google Cloud returned an unexpected billing response.', 502);
}

/** The project a request is counted against (`x-goog-user-project`), with its number when known. */
interface QuotaTarget { projectId: string; projectNumber?: string }

/** True when Google says the API is off in the quota project Soldeck named (by ID or number). */
function countedAgainst(error: GoogleError | undefined, quota: QuotaTarget): boolean {
  const consumer = extractErrorConsumer(error);
  return Boolean(consumer && (consumer === `projects/${quota.projectId}`
    || (quota.projectNumber !== undefined && consumer === `projects/${quota.projectNumber}`)));
}

/** The error with its SERVICE_DISABLED consumer replaced by a project ID Soldeck has confirmed. */
function withConsumer(error: GoogleError, projectId: string): GoogleError {
  return {
    ...error,
    details: (error.details ?? []).map(detail => detail.reason?.toLowerCase() === 'service_disabled'
      ? { ...detail, metadata: { ...detail.metadata, consumer: `projects/${projectId}` } }
      : detail),
  };
}

/**
 * Google counted the request against a project the account cannot see, and the API is off there.
 * Turning the API on in the user's own project would not change that, so this never says to.
 * `refusedQuotaProject` is the project Soldeck named and Google would not count it against.
 */
function foreignConsumerError(api: string, error: GoogleError, consumer: string, refusedQuotaProject?: string): BillingError {
  const disabled = [...(error.details ?? []), ...(error.errors ?? [])].find(detail => detail.reason?.toLowerCase() === 'service_disabled');
  const service = typeof disabled?.metadata?.service === 'string' && GCP_SERVICE_NAME_PATTERN.test(disabled.metadata.service)
    ? disabled.metadata.service : api;
  if (refusedQuotaProject) {
    return new BillingError('permission_denied',
      `Google would not count this request against ${refusedQuotaProject}: your Google account may not use that project for API quota.`, 403,
      { api: service, roles: ['roles/serviceusage.serviceUsageConsumer'],
        message: `The ${service} API counts every request against a project. Your account needs serviceusage.services.use on ${refusedQuotaProject} `
          + `(the Service Usage Consumer role has it). Ask for that role on ${refusedQuotaProject}, then refresh.` });
  }
  return new BillingError('provider_error',
    `Google counted this request against ${consumer}, a project your account cannot see, and the ${service} API is off there. `
    + 'That is not your project, so turning the API on in your own project does not change this.', 502,
    { api: service, message: 'Refresh once. If it stays, report it as a Soldeck problem.' });
}

interface GoogleDate { year?: number; month?: number; day?: number }

interface GoogleBudget {
  name: string;
  displayName?: string;
  amount?: { specifiedAmount?: { currencyCode: string; units?: string; nanos?: number }; lastPeriodAmount?: object };
  budgetFilter?: Partial<Omit<BillingBudget['filterSummary'], 'labels'>> & {
    labels?: Record<string, string[]>;
    calendarPeriod?: string;
    customPeriod?: { startDate?: GoogleDate; endDate?: GoogleDate };
  };
  thresholdRules?: { thresholdPercent: number; spendBasis?: string }[];
  notificationsRule?: { enableProjectLevelRecipients?: boolean };
  etag?: string;
}

function formatDate(date?: GoogleDate): string | null {
  if (!date?.year || !date.month || !date.day) return null;
  return [String(date.year).padStart(4, '0'), String(date.month).padStart(2, '0'),
    String(date.day).padStart(2, '0')].join('-');
}

function budgetAmount(amount?: GoogleBudget['amount']): BillingBudget['amount'] {
  if (amount?.lastPeriodAmount) return { type: 'last_period' };
  const specified = amount?.specifiedAmount;
  if (!specified?.currencyCode) throw providerError(budgetsApi, 400);
  const nanos = BigInt(specified.units ?? '0') * 1_000_000_000n + BigInt(specified.nanos ?? 0);
  const absolute = nanos < 0n ? -nanos : nanos;
  const fraction = String(absolute % 1_000_000_000n).padStart(9, '0').replace(/0+$/, '');
  const value = `${nanos < 0n ? '-' : ''}${absolute / 1_000_000_000n}${fraction ? '.' + fraction : ''}`;
  return { type: 'specified', money: { currency: specified.currencyCode, amount: value } };
}

function budgetForProject(budget: GoogleBudget, projectReferences: string[], account: string): BillingBudget | null {
  const {
    projects = [], services = [], subaccounts = [], labels = {}, resourceAncestors = [], creditTypes = [],
    creditTypesTreatment = null, customPeriod, calendarPeriod = 'MONTH',
  } = budget.budgetFilter ?? {};
  if (projects.length && !projects.some(project => projectReferences.includes(project))) return null;
  const filtered = services.length || subaccounts.length || resourceAncestors.length || Object.keys(labels).length;
  // This project named by its ID and by its number is still one project.
  const others = projects.filter(project => !projectReferences.includes(project)).length;
  const covered = others + (projects.length > others ? 1 : 0);
  const scope = filtered ? 'filtered' : covered > 1 ? 'multiple_projects' : covered ? 'project' : 'billing_account';
  const amount = budgetAmount(budget.amount);
  // Only a budget for this project alone is Soldeck's to change. Editing also needs the shape the
  // form shows: a set amount for each calendar month, all credits treated alike.
  const deletable = scope === 'project';
  const editable = deletable && amount.type === 'specified' && !customPeriod && calendarPeriod === 'MONTH'
    && creditTypes.length === 0 && creditTypesTreatment !== 'INCLUDE_SPECIFIED_CREDITS';
  return {
    name: budget.name,
    displayName: budget.displayName ?? budget.name,
    scope,
    amount,
    period: customPeriod
      ? { type: 'custom', startDate: formatDate(customPeriod.startDate), endDate: formatDate(customPeriod.endDate) }
      : { type: 'calendar', calendarPeriod },
    thresholds: (budget.thresholdRules ?? []).map(rule => ({
      thresholdPercent: rule.thresholdPercent, spendBasis: rule.spendBasis ?? 'CURRENT_SPEND',
    })),
    filterSummary: { projects, services, subaccounts, labels, resourceAncestors, creditTypes, creditTypesTreatment },
    consoleUrl: billingAccountBudgetsConsoleUrl(account),
    etag: typeof budget.etag === 'string' && budget.etag ? budget.etag : null,
    emailProjectOwners: budget.notificationsRule?.enableProjectLevelRecipients === true,
    editable,
    deletable,
  };
}

/** The fields of a budget Soldeck sets, as Google's Budget resource names them. */
function budgetBody(input: ParsedBudgetAlert, currency: string | null) {
  return {
    displayName: input.displayName,
    amount: { specifiedAmount: budgetMoney(input.amount, currency) },
    thresholdRules: input.thresholds.map(threshold => ({
      thresholdPercent: threshold.percent / 100,
      spendBasis: threshold.forecast ? 'FORECASTED_SPEND' : 'CURRENT_SPEND',
    })),
  };
}

/**
 * What an edit changes, and nothing else: filters, credits, Pub/Sub and monitoring channels set
 * elsewhere stay. The body of an edit carries no `budgetFilter`, so it never changes what the budget covers.
 * Not the owners' emails: Google keeps that choice from the create and ignores an edit that turns it on.
 * The etag is named only when one is sent, because Google checks it only when the mask names it.
 */
const BUDGET_UPDATE_FIELDS = ['displayName', 'amount.specifiedAmount', 'thresholdRules'];
const BILLING_ACCOUNT_PATTERN = /^billingAccounts\/[A-Za-z0-9-]+$/;

export class GcpBillingAdapter implements BillingPort {
  constructor(
    private readonly tokens: Pick<GcpUserTokenProvider, 'getAccessToken'> = new GcpUserTokenProvider(),
    private readonly fetcher: typeof fetch = fetch,
    /** Waits between tries of a read answered 429 or 5xx (tests shorten them). */
    private readonly readRetry: Omit<TransientReadOptions, 'signal'> = {},
  ) {}

  /**
   * One billing call within `signal` (the deadline of the whole read). Reads are tried again after
   * 429 or 5xx while the deadline allows (transient-read.ts).
   *
   * `quota` names the project Google should count the request against (`x-goog-user-project`).
   * Only the budgets calls pass it: measured with a gcloud sign-in, the Billing Budgets API refuses a
   * request that names no quota project (it is counted against Google's own sign-in project, where
   * that API is off), while Cloud Billing and Cloud Resource Manager answer without one.
   * When the account may not use that project for quota, the call is sent once more without it.
   *
   * The header is always tried first here, even for a project refused a moment ago: these calls
   * never work without it for a gcloud sign-in, so "ask for the role, then refresh" must reach
   * Google again. And when the API is off in the named project, the call is sent once more without
   * the header: a service-account key or a VM's own identity is counted against its own project,
   * where the API may be on. If that fails too, the first answer ("turned off in <project>") stands.
   */
  private async request<T>(projectId: string, api: string, path: string, signal: AbortSignal, init: RequestInit = {},
    consumerProjectId = projectId, quota?: QuotaTarget): Promise<T> {
    const url = `https://${api}${path}`;
    const read = isGoogleRead(init.method, url);
    let quotaProject = quota?.projectId ?? null;
    let quotaRefused = false;
    try {
      const token = await this.tokens.getAccessToken(projectId, signal);
      const send = () => googleFetch(this.fetcher, url, {
        ...init, signal, headers: {
          Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
          ...(quotaProject ? { 'x-goog-user-project': quotaProject } : {}),
        },
      }, this.readRetry);
      let response = await send();
      let body = response.ok ? undefined : await readGoogleError(response);
      if (!response.ok && quotaProject && response.status === 403 && isUserProjectDenied(body)) {
        // The account may not count API quota against this project: ask once more without naming it.
        rememberQuotaProjectRefused(quotaProject);
        quotaProject = null;
        quotaRefused = true;
        response = await send();
        body = response.ok ? undefined : await readGoogleError(response);
      } else if (!response.ok && quota && quotaProject && countedAgainst(body?.error, quota)) {
        // The API is off in the named project: the sign-in's own project may have it on.
        quotaProject = null;
        const retried = await send();
        if (retried.ok) {
          response = retried;
          body = undefined;
        } else {
          // Keep the first answer, which names the project the user is looking at.
          await readGoogleError(retried);
        }
      }
      if (!response.ok) {
        if (read && isTransientAnswer(response.status, body)) {
          // Still failing after its retries: name what could not be read and what to do.
          throw new BillingError(response.status === 408 || response.status === 504 ? 'provider_timeout' : 'provider_unavailable',
            transientReadMessage(url, response.status), response.status === 408 || response.status === 504 ? 504 : 503);
        }
        const rawError: GoogleError = body?.error ?? {};
        const rawConsumer = extractErrorConsumer(rawError);
        if (quota && countedAgainst(rawError, quota)) {
          // Counted against the project being viewed, and the API is off there: say so, with the switch.
          throw providerError(api, response.status, withConsumer(rawError, quota.projectId), undefined, !read);
        }
        const numberMatch = rawConsumer ? CONSUMER_PROJECT_NUMBER_PATTERN.exec(rawConsumer) : null;
        if (numberMatch) {
          let resolvedId: string | undefined;
          try {
            const lookup = await googleFetch(this.fetcher,
              `https://${projectsApi}/v3/projects/${encodeURIComponent(numberMatch[1])}`,
              { signal, headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } }, this.readRetry,
            );
            if (lookup.ok) {
              const proj = await readGoogleJson<{ projectId?: unknown }>(lookup).catch(() => null);
              if (typeof proj?.projectId === 'string' && GCP_PROJECT_ID_PATTERN.test(proj.projectId)) {
                resolvedId = proj.projectId;
              }
            }
          } catch {
            resolvedId = undefined;
          }
          // A project the account cannot look up is not one of the user's (Google's own sign-in project,
          // for example): "turn the API on" would be wrong advice there.
          if (!resolvedId) throw foreignConsumerError(api, rawError, rawConsumer!, quotaRefused ? quota?.projectId : undefined);
          throw providerError(api, response.status, withConsumer(rawError, resolvedId), undefined, !read);
        }
        throw providerError(api, response.status, rawError, consumerProjectId, !read);
      }
      if ((init.method ?? 'GET').toUpperCase() === 'DELETE') {
        // A delete answers Google's empty object, which some answers send as no body at all.
        const body = await readGoogleBody(response);
        if (body.kind === 'not-json') throw new GoogleInvalidAnswerError(response.status);
        return (body.kind === 'json' ? body.value : {}) as T;
      }
      return await readGoogleJson<T>(response);
    } catch (error) {
      if (error instanceof BillingError) throw error;
      if (signal.aborted) throw providerError(api, 504);
      if (error instanceof GcpCredentialsError && (error.status === 401 || error.status === 403)) {
        throw new BillingError('permission_denied', error.message, error.status, { message: error.message });
      }
      if (error instanceof GoogleInvalidAnswerError) {
        throw new BillingError('provider_error', error.message, 502);
      }
      throw providerError(api, 503);
    }
  }

  async readBillingInfo({ projectId }: { projectId: string }): Promise<ProjectBillingInfo> {
    const body = await this.request<{ billingEnabled?: boolean; billingAccountName?: string }>(
      projectId, billingApi, `/v1/projects/${encodeURIComponent(projectId)}/billingInfo`, AbortSignal.timeout(10_000),
    );
    return {
      billingEnabled: body.billingEnabled === true, billingAccountName: body.billingAccountName || null,
      consoleUrl: billingConsoleUrl(projectId),
    };
  }

  /** The project's number, the references a budget filter may use for it, and the quota project of budget calls. */
  private async budgetProject(projectId: string, signal: AbortSignal) {
    const project = await this.request<{ projectNumber?: string }>(
      projectId, projectsApi, `/v1/projects/${encodeURIComponent(projectId)}`, signal,
    );
    if (!project.projectNumber || !/^\d+$/.test(project.projectNumber)) throw providerError(projectsApi, 400);
    const references = [`projects/${project.projectNumber}`, `projects/${projectId}`];
    // Budgets are read and written with the viewed project as quota project (see `request`).
    const quota: QuotaTarget = { projectId, projectNumber: project.projectNumber };
    return { projectNumber: project.projectNumber, references, quota };
  }

  async listBudgets({ projectId }: { projectId: string }, account: string): Promise<BillingBudget[]> {
    if (!BILLING_ACCOUNT_PATTERN.test(account)) throw providerError(budgetsApi, 400);
    const signal = AbortSignal.timeout(20_000);
    const { references, quota } = await this.budgetProject(projectId, signal);
    const budgets: BillingBudget[] = [];
    const seen = new Set<string>();
    let token: string | undefined;
    do {
      const search = new URLSearchParams({ pageSize: '100' });
      if (token) search.set('pageToken', token);
      const page: { budgets?: GoogleBudget[]; nextPageToken?: string } = await this.request(
        projectId, budgetsApi, `/v1/${account}/budgets?${search}`, signal, {}, projectId, quota,
      );
      for (const budget of page.budgets ?? []) {
        const item = budgetForProject(budget, references, account);
        if (item) budgets.push(item);
      }
      token = page.nextPageToken;
      if (token && seen.has(token)) throw providerError(budgetsApi, 400);
      if (token) seen.add(token);
    } while (token);
    return budgets;
  }

  /**
   * Which budget permissions the account holds on the billing account, and its currency. Billing
   * account permissions cannot be asked in the project-level check (gcp-permissions.ts), so they
   * are asked of the billing account itself. A refused currency read leaves the currency unknown.
   */
  async readBudgetAccess({ projectId }: { projectId: string }, account: string): Promise<BudgetAccess> {
    if (!BILLING_ACCOUNT_PATTERN.test(account)) throw providerError(billingApi, 400);
    const signal = AbortSignal.timeout(15_000);
    const asked = Object.values(BUDGET_PERMISSIONS);
    const [held, currency] = await Promise.all([
      this.request<{ permissions?: unknown }>(projectId, billingApi, `/v1/${account}:testIamPermissions`, signal,
        { method: 'POST', body: JSON.stringify({ permissions: asked }) }),
      this.request<{ currencyCode?: unknown }>(projectId, billingApi, `/v1/${account}`, signal)
        .then(body => typeof body.currencyCode === 'string' && /^[A-Z]{3}$/.test(body.currencyCode) ? body.currencyCode : null)
        .catch(() => null),
    ]);
    const permissions = Array.isArray(held.permissions) ? held.permissions : [];
    return {
      canCreate: permissions.includes(BUDGET_PERMISSIONS.create),
      canUpdate: permissions.includes(BUDGET_PERMISSIONS.update),
      canDelete: permissions.includes(BUDGET_PERMISSIONS.delete),
      currency,
    };
  }

  /** Sent once: a create that timed out may have been made, and the next read shows whether. */
  async createBudget({ projectId }: { projectId: string }, account: string, input: ParsedBudgetAlert,
    currency: string | null): Promise<BillingBudget> {
    if (!BILLING_ACCOUNT_PATTERN.test(account)) throw providerError(budgetsApi, 400);
    const signal = AbortSignal.timeout(30_000);
    const { projectNumber, references, quota } = await this.budgetProject(projectId, signal);
    const created = await this.request<GoogleBudget>(projectId, budgetsApi, `/v1/${account}/budgets`, signal, {
      method: 'POST',
      body: JSON.stringify({
        ...budgetBody(input, currency),
        // Only this switch: the default emails to billing account administrators and users stay on.
        notificationsRule: { enableProjectLevelRecipients: input.emailProjectOwners },
        // Google's default credit treatment (all credits) is kept by leaving it out.
        budgetFilter: { projects: [`projects/${projectNumber}`], calendarPeriod: 'MONTH' },
      }),
    }, projectId, quota);
    return this.readBack(created, references, account);
  }

  async updateBudget({ projectId }: { projectId: string }, budgetName: string, input: ParsedBudgetAlert, etag: string | null,
    currency: string | null): Promise<BillingBudget> {
    if (!BUDGET_NAME_PATTERN.test(budgetName)) throw budgetNotFoundError();
    const signal = AbortSignal.timeout(30_000);
    const { references, quota } = await this.budgetProject(projectId, signal);
    const search = new URLSearchParams({ updateMask: [...BUDGET_UPDATE_FIELDS, ...(etag ? ['etag'] : [])].join(',') });
    const updated = await this.request<GoogleBudget>(projectId, budgetsApi, `/v1/${budgetName}?${search}`, signal, {
      method: 'PATCH',
      // With the etag, Google refuses the edit when the budget changed since it was read.
      body: JSON.stringify({ ...budgetBody(input, currency), ...(etag ? { etag } : {}) }),
    }, projectId, quota);
    return this.readBack(updated, references, budgetName.replace(/\/budgets\/.*$/, ''));
  }

  async deleteBudget({ projectId }: { projectId: string }, budgetName: string): Promise<void> {
    if (!BUDGET_NAME_PATTERN.test(budgetName)) throw budgetNotFoundError();
    const signal = AbortSignal.timeout(30_000);
    const { quota } = await this.budgetProject(projectId, signal);
    await this.request(projectId, budgetsApi, `/v1/${budgetName}`, signal, { method: 'DELETE' }, projectId, quota);
  }

  private readBack(budget: GoogleBudget, references: string[], account: string): BillingBudget {
    const item = typeof budget?.name === 'string' && BUDGET_NAME_PATTERN.test(budget.name)
      ? budgetForProject(budget, references, account) : null;
    if (!item) throw new BillingError('provider_error', 'Google Cloud saved the budget but answered with something Soldeck could not read. Refresh to see it.', 502);
    return item;
  }
}
