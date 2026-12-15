import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  BillingError,
  billingAccountBudgetsConsoleUrl,
  billingConsoleUrl,
  parseBillingExportConfigInput,
  previousInvoiceMonth,
  type BillingBudget,
  type BillingCosts,
  type BillingCurrencyCosts,
  type BillingExportConfigInput,
  type BillingPort,
  type ProjectBillingInfo,
} from '../../core/src/billing';
import { GCP_SERVICE_NAME_PATTERN } from '../../core/src/apis';
import { GcpCredentialsError, rememberQuotaProjectRefused } from './gcp-user-credentials';
import { isUserProjectDenied } from './gcp-denied';
import { GcpUserTokenProvider } from './gcp-token-provider';
import { GoogleInvalidAnswerError, readGoogleError, readGoogleJson } from './google-json';
import { googleFetch, isGoogleRead, isTransientAnswer, transientReadMessage, type TransientReadOptions } from './transient-read';

export type { BillingPort } from '../../core/src/billing';

const billingApi = 'cloudbilling.googleapis.com';
const budgetsApi = 'billingbudgets.googleapis.com';
const projectsApi = 'cloudresourcemanager.googleapis.com';
const bigQueryApi = 'bigquery.googleapis.com';
const roles: Record<string, string[]> = {
  [billingApi]: ['roles/browser'],
  [budgetsApi]: ['roles/billing.viewer'],
  [projectsApi]: ['roles/browser'],
  [bigQueryApi]: ['roles/bigquery.jobUser', 'roles/bigquery.dataViewer'],
};
const permissionGuidance: Record<string, string> = {
  [billingApi]: 'Your Google account needs the Browser role on this project to see its billing account.',
  [budgetsApi]: 'Your Google account needs the Billing Account Viewer role on the billing account this project uses.',
  [projectsApi]: 'Your Google account needs the Browser role on this project.',
  [bigQueryApi]: 'Your Google account needs the BigQuery Job User role on the export project and the BigQuery Data Viewer role on the export dataset.',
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

function providerError(api: string, status: number, error: GoogleError = {}, consumerProjectId?: string): BillingError {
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
  if (reasons.includes('bytesbilledlimitexceeded') || reasons.includes('billingtierlimitexceeded') ||
      (api === bigQueryApi && /maximum bytes billed|bytes billed limit/i.test(error.message ?? ''))) {
    return new BillingError('bytes_limit_exceeded', 'BigQuery query exceeded its billing limit.', 422,
      { api, message: 'Use a billing export table or view that scans at most 1 GiB per query.' });
  }
  if (status === 401 || status === 403 || error.status === 'PERMISSION_DENIED' ||
      reasons.includes('accessdenied') || reasons.includes('permission_denied') || reasons.includes('forbidden')) {
    return new BillingError('permission_denied', 'Google Cloud denied billing access.', 403,
      { api, roles: roles[api], message: permissionGuidance[api] });
  }
  if (api === bigQueryApi && (status === 404 || reasons.includes('notfound') || error.status === 'NOT_FOUND')) {
    return new BillingError('table_not_found', 'The BigQuery billing export could not be found.', 404,
      { api, message: 'Check the billing export project, dataset, and table.' });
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
  return {
    name: budget.name,
    displayName: budget.displayName ?? budget.name,
    scope: filtered ? 'filtered' : projects.length > 1 ? 'multiple_projects' : projects.length ? 'project' : 'billing_account',
    amount: budgetAmount(budget.amount),
    period: customPeriod
      ? { type: 'custom', startDate: formatDate(customPeriod.startDate), endDate: formatDate(customPeriod.endDate) }
      : { type: 'calendar', calendarPeriod },
    thresholds: (budget.thresholdRules ?? []).map(rule => ({
      thresholdPercent: rule.thresholdPercent, spendBasis: rule.spendBasis ?? 'CURRENT_SPEND',
    })),
    filterSummary: { projects, services, subaccounts, labels, resourceAncestors, creditTypes, creditTypesTreatment },
    consoleUrl: billingAccountBudgetsConsoleUrl(account),
  };
}

interface QueryPage {
  jobComplete?: boolean;
  jobReference?: { jobId: string; location?: string; projectId?: string };
  location?: string;
  pageToken?: string;
  rows?: { f: { v: string | null }[] }[];
  errors?: GoogleReason[];
}

const monetaryColumns = `
  CAST(SUM(gross) AS STRING) AS gross, CAST(SUM(credits) AS STRING) AS credits,
  CAST(SUM(gross + credits) AS STRING) AS net, CAST(COUNT(*) AS STRING) AS row_count,
  FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E6SZ', MAX(export_time), 'UTC') AS latest_export_time`;

const lineAmounts = `
  COALESCE(CAST(cost AS NUMERIC), 0) AS gross,
  COALESCE((SELECT SUM(CAST(credit.amount AS NUMERIC)) FROM UNNEST(credits) AS credit), 0) AS credits,
  export_time`;

function invoiceQuery(table: string): string {
  return `
    WITH lines AS (
      SELECT currency, invoice.month AS month, service, sku, ${lineAmounts}
      FROM ${table}
      WHERE project.id = @projectId AND invoice.month IN (@invoiceMonth, @previousInvoiceMonth)
    ), grouped AS (
      SELECT dimensions.kind, currency, month, dimensions.id, ANY_VALUE(dimensions.name) AS name,
        ${monetaryColumns}, SUM(gross + credits) AS sort_net
      FROM lines
      CROSS JOIN UNNEST([
        STRUCT('period' AS kind, '' AS id, '' AS name),
        STRUCT('service', COALESCE(service.id, ''), COALESCE(service.description, 'Unknown service')),
        STRUCT('sku', COALESCE(sku.id, ''), COALESCE(sku.description, 'Unknown SKU'))
      ]) AS dimensions
      WHERE dimensions.kind = 'period' OR month = @invoiceMonth
      GROUP BY dimensions.kind, currency, month, dimensions.id
    )
    SELECT kind, currency, month, id, name, gross, credits, net, row_count, latest_export_time
    FROM grouped
    QUALIFY kind = 'period' OR ROW_NUMBER() OVER (PARTITION BY kind, currency ORDER BY sort_net DESC, id) <= 10
    ORDER BY kind, currency, sort_net DESC, id`;
}

function dailyQuery(table: string): string {
  return `
    WITH lines AS (
      SELECT DATE(usage_start_time, 'UTC') AS usage_date, currency, ${lineAmounts}
      FROM ${table}
      WHERE project.id = @projectId
        AND usage_start_time >= TIMESTAMP(DATE_SUB(CURRENT_DATE('UTC'), INTERVAL 29 DAY))
        AND usage_start_time < TIMESTAMP(DATE_ADD(CURRENT_DATE('UTC'), INTERVAL 1 DAY))
    )
    SELECT 'daily', currency, CAST(usage_date AS STRING), '', '', ${monetaryColumns}
    FROM lines GROUP BY currency, usage_date ORDER BY currency, usage_date`;
}

function parseCosts(rows: (string | null)[][], invoiceMonth: string, priorMonth: string): BillingCosts {
  const currencies = new Map<string, BillingCurrencyCosts>();
  for (const [kind, currency, period, id, name, gross, credits, net, rowCount, latestExportTime] of rows) {
    if (!currency || !period || gross == null || credits == null || net == null || rowCount == null) {
      throw providerError(bigQueryApi, 400);
    }
    const group = currencies.get(currency) ?? { currency, current: null, previous: null, services: [], skus: [], daily: [] };
    currencies.set(currency, group);
    const total = { gross, credits, net, rowCount, latestExportTime: latestExportTime ?? null };
    if (kind === 'period' && period === invoiceMonth) group.current = total;
    else if (kind === 'period' && period === priorMonth) group.previous = total;
    else if (kind === 'service' && id != null && name != null) group.services.push({ ...total, id, name });
    else if (kind === 'sku' && id != null && name != null) group.skus.push({ ...total, id, name });
    else if (kind === 'daily') group.daily.push({ ...total, date: period });
    else throw providerError(bigQueryApi, 400);
  }
  return { invoiceMonth, previousInvoiceMonth: priorMonth, currencies: [...currencies.values()].sort((a, b) => a.currency.localeCompare(b.currency)) };
}

export class GcpBillingAdapter implements BillingPort {
  constructor(
    private readonly tokens: Pick<GcpUserTokenProvider, 'getAccessToken'> = new GcpUserTokenProvider(),
    private readonly fetcher: typeof fetch = fetch,
    /** Waits between tries of a read answered 429 or 5xx (tests shorten them). */
    private readonly readRetry: Omit<TransientReadOptions, 'signal'> = {},
  ) {}

  /**
   * One billing call within `signal` (the deadline of the whole read). Reads, and BigQuery queries
   * (Google deduplicates them by their `requestId`), are tried again after 429 or 5xx while the
   * deadline allows (transient-read.ts); cancelling a query is sent once.
   *
   * `quota` names the project Google should count the request against (`x-goog-user-project`).
   * Only the budgets calls pass it: measured with a gcloud sign-in, the Billing Budgets API refuses a
   * request that names no quota project (it is counted against Google's own sign-in project, where
   * that API is off), while Cloud Billing, Cloud Resource Manager and BigQuery answer without one.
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
    const idempotent = api === bigQueryApi && /\/queries$/.test(path) && init.method === 'POST';
    const read = idempotent || isGoogleRead(init.method, url);
    let quotaProject = quota?.projectId ?? null;
    let quotaRefused = false;
    try {
      const token = await this.tokens.getAccessToken(projectId, signal);
      const send = () => googleFetch(this.fetcher, url, {
        ...init, signal, headers: {
          Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
          ...(quotaProject ? { 'x-goog-user-project': quotaProject } : {}),
        },
      }, { ...this.readRetry, idempotent });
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
          throw providerError(api, response.status, withConsumer(rawError, quota.projectId), undefined);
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
          throw providerError(api, response.status, withConsumer(rawError, resolvedId), undefined);
        }
        throw providerError(api, response.status, rawError, consumerProjectId);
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

  async listBudgets({ projectId }: { projectId: string }, account: string): Promise<BillingBudget[]> {
    if (!/^billingAccounts\/[A-Za-z0-9-]+$/.test(account)) throw providerError(budgetsApi, 400);
    const signal = AbortSignal.timeout(20_000);
    const project = await this.request<{ projectNumber?: string }>(
      projectId, projectsApi, `/v1/projects/${encodeURIComponent(projectId)}`, signal,
    );
    if (!project.projectNumber || !/^\d+$/.test(project.projectNumber)) throw providerError(projectsApi, 400);
    const references = [`projects/${project.projectNumber}`, `projects/${projectId}`];
    // Budgets are read with the viewed project as quota project (see `request`).
    const quota: QuotaTarget = { projectId, projectNumber: project.projectNumber };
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

  private async query(projectId: string, billingProjectId: string, query: string, parameters: Record<string, string>) {
    const base = `/bigquery/v2/projects/${billingProjectId}`;
    const signal = AbortSignal.timeout(35_000);
    const rows: (string | null)[][] = [];
    const seenPages = new Set<string>();
    let reference: QueryPage['jobReference'];
    let location: string | undefined;
    try {
      let page = await this.request<QueryPage>(projectId, bigQueryApi, `${base}/queries`, signal, {
        method: 'POST',
        body: JSON.stringify({
          query, useLegacySql: false, parameterMode: 'NAMED', maximumBytesBilled: '1073741824',
          timeoutMs: 10000, requestId: randomUUID(),
          queryParameters: Object.entries(parameters).map(([name, value]) => ({
            name, parameterType: { type: 'STRING' }, parameterValue: { value },
          })),
        }),
      }, billingProjectId);
      let polls = 0;
      while (true) {
        reference ??= page.jobReference;
        location ??= page.jobReference?.location ?? page.location;
        if (page.jobComplete) {
          if (!page.rows && page.errors?.length) throw providerError(bigQueryApi, 400, { errors: page.errors }, billingProjectId);
          for (const row of page.rows ?? []) rows.push(row.f.map(cell => cell.v));
          if (!page.pageToken) return rows;
          if (seenPages.has(page.pageToken)) throw providerError(bigQueryApi, 400);
          seenPages.add(page.pageToken);
        } else {
          if (++polls > 10) throw providerError(bigQueryApi, 504);
          await delay(250);
        }

        if (!reference?.jobId) throw providerError(bigQueryApi, 400);
        const search = new URLSearchParams({ timeoutMs: '2000' });
        if (location) search.set('location', location);
        if (page.jobComplete && page.pageToken) search.set('pageToken', page.pageToken);
        page = await this.request<QueryPage>(
          projectId, bigQueryApi, `${base}/queries/${encodeURIComponent(reference.jobId)}?${search}`, signal, {}, billingProjectId,
        );
      }
    } catch (error) {
      if (error instanceof BillingError && error.code === 'provider_timeout' && reference?.jobId) {
        const search = new URLSearchParams(location ? { location } : {});
        await this.request(
          projectId, bigQueryApi, `${base}/jobs/${encodeURIComponent(reference.jobId)}/cancel?${search}`,
          AbortSignal.timeout(2_000), { method: 'POST' },
        ).catch(() => undefined);
      }
      throw error;
    }
  }

  async readCosts({ projectId }: { projectId: string }, input: BillingExportConfigInput, invoiceMonth: string): Promise<BillingCosts> {
    const { billingProjectId, datasetId, tableName } = parseBillingExportConfigInput({
      billingProjectId: input?.billingProjectId, datasetId: input?.datasetId, tableName: input?.tableName,
    });
    const priorMonth = previousInvoiceMonth(invoiceMonth);
    const table = '`' + [billingProjectId, datasetId, tableName].join('.') + '`';
    const invoice = await this.query(projectId, billingProjectId, invoiceQuery(table),
      { projectId, invoiceMonth, previousInvoiceMonth: priorMonth });
    const daily = await this.query(projectId, billingProjectId, dailyQuery(table), { projectId });
    return parseCosts([...invoice, ...daily], invoiceMonth, priorMonth);
  }
}
