import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  BillingError, billingAccountBudgetsConsoleUrl, billingConsoleUrl, parseBillingExportConfigInput, previousInvoiceMonth,
  type BillingBudget, type BillingCosts, type BillingCurrencyCosts, type BillingExportConfigInput,
  type BillingPeriodTotal, type BillingPort, type ProjectBillingInfo,
} from '../../../packages/core/src/billing';
import { GCP_SERVICE_NAME_PATTERN } from '../../../packages/core/src/apis';
import { GcpCredentialsError, GcpUserTokenProvider } from './gcp-ops-adapter';
import { googleFetch, isGoogleRead, isTransientAnswer, transientReadMessage, type TransientReadOptions } from './transient-read';

export type { BillingPort } from '../../../packages/core/src/billing';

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
    return new BillingError('api_disabled', 'A required Google Cloud API is disabled.', 503,
      { api: service, message: `Enable ${service} in Google Cloud.`,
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
   */
  private async request<T>(projectId: string, api: string, path: string, signal: AbortSignal, init: RequestInit = {}, consumerProjectId = projectId): Promise<T> {
    const url = `https://${api}${path}`;
    const idempotent = api === bigQueryApi && /\/queries$/.test(path) && init.method === 'POST';
    const read = idempotent || isGoogleRead(init.method, url);
    try {
      const token = await this.tokens.getAccessToken(projectId, signal);
      const response = await googleFetch(this.fetcher, url, {
        ...init, signal, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      }, { ...this.readRetry, idempotent });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        if (read && isTransientAnswer(response.status, body)) {
          // Still failing after its retries: name what could not be read and what to do.
          throw new BillingError(response.status === 408 || response.status === 504 ? 'provider_timeout' : 'provider_unavailable',
            transientReadMessage(url, response.status), response.status === 408 || response.status === 504 ? 504 : 503);
        }
        const rawError: GoogleError = body?.error && typeof body.error === 'object' ? body.error : {};
        const rawConsumer = extractErrorConsumer(rawError);
        const numberMatch = rawConsumer ? CONSUMER_PROJECT_NUMBER_PATTERN.exec(rawConsumer) : null;
        if (numberMatch) {
          let resolvedId: string | undefined;
          try {
            const lookup = await googleFetch(this.fetcher,
              `https://${projectsApi}/v3/projects/${encodeURIComponent(numberMatch[1])}`,
              { signal, headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } }, this.readRetry,
            );
            if (lookup.ok) {
              const proj = (await lookup.json().catch(() => null)) as { projectId?: unknown } | null;
              if (typeof proj?.projectId === 'string' && GCP_PROJECT_ID_PATTERN.test(proj.projectId)) {
                resolvedId = proj.projectId;
              }
            }
          } catch {
            resolvedId = undefined;
          }
          const patchedError: GoogleError = resolvedId
            ? {
                ...rawError,
                details: (rawError.details ?? []).map(detail =>
                  detail.reason?.toLowerCase() === 'service_disabled'
                    ? { ...detail, metadata: { ...detail.metadata, consumer: `projects/${resolvedId}` } }
                    : detail,
                ),
              }
            : rawError;
          throw providerError(api, response.status, patchedError, undefined);
        }
        throw providerError(api, response.status, rawError, consumerProjectId);
      }
      const body = await response.json();
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw providerError(api, 400);
      return body as T;
    } catch (error) {
      if (error instanceof BillingError) throw error;
      if (signal.aborted) throw providerError(api, 504);
      if (error instanceof GcpCredentialsError && (error.status === 401 || error.status === 403)) {
        throw new BillingError('permission_denied', error.message, error.status, { message: error.message });
      }
      throw providerError(api, error instanceof SyntaxError ? 400 : 503);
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
    const budgets: BillingBudget[] = [];
    const seen = new Set<string>();
    let token: string | undefined;
    do {
      const search = new URLSearchParams({ pageSize: '100' });
      if (token) search.set('pageToken', token);
      const page: { budgets?: GoogleBudget[]; nextPageToken?: string } = await this.request(
        projectId, budgetsApi, `/v1/${account}/budgets?${search}`, signal,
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
