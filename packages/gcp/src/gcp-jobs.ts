import {
  JobError, jobExecutionConsoleUrl, parseJobExecutionName, parseJobSchedulerName, schedulerJobConsoleUrl,
  type JobCondition, type JobConfiguration, type JobContainer, type JobExecution, type JobExecutionsQuery,
  type JobIdentity, type JobLogQuery, type JobRunRequest, type JobSchedule, type JobScheduleDiscovery,
  type JobScheduleRequest, type JobsPort,
} from '../../core/src/jobs';
import type { ExternalResourceLogEntry } from '../../core/src/external-resources';
import { GcpCredentialsError } from './gcp-user-credentials';
import { GcpUserTokenProvider } from './gcp-token-provider';
import { explainGoogleRefusal } from './gcp-denied';
import { GoogleInvalidAnswerError, readGoogleError, readGoogleJson } from './google-json';
import {
  googleFetch, isGoogleRead, isTransientAnswer, MAX_GOOGLE_READ_MS, transientReadMessage,
  type TransientReadOptions,
} from './transient-read';

const runBase = 'https://run.googleapis.com/v2/';
const schedulerBase = 'https://cloudscheduler.googleapis.com/v1/';
/** How long a job's schedule lookup may take before it answers "partial". */
const SCHEDULE_SCAN_BUDGET_MS = 8_000;
/**
 * Scheduler locations listed at the same time. A project has about 35, so this is two rounds of
 * reads: at 3 seconds a read (Google's slowest answer seen) the lookup still ends within its budget.
 */
export const SCHEDULE_SCAN_CONCURRENCY = 18;
/** Pages a schedule lookup reads besides the first page of each location. */
const SCHEDULE_SCAN_EXTRA_PAGES = 20;
export const locationPath = (project: string, region: string) =>
  `projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(region)}`;
export const jobPath = (job: JobIdentity) => `${locationPath(job.projectId, job.region)}/jobs/${encodeURIComponent(job.jobName)}`;
export const executionPath = (job: JobIdentity, name: string) => `${jobPath(job)}/executions/${parseJobExecutionName(name)}`;

type RecordData = Record<string, unknown>;
const record = (value: unknown): RecordData =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as RecordData : {};
const records = (value: unknown) => Array.isArray(value) ? value.map(record) : [];
const str = (value: unknown) => typeof value === 'string' ? value : undefined;
const num = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const token = (data: RecordData) => str(data.nextPageToken) || undefined;

function conditions(value: unknown): JobCondition[] {
  return records(value).flatMap(({ type, state, reason, executionReason, lastTransitionTime }) =>
    typeof type === 'string' ? [{
      type, state: str(state), reason: str(executionReason) ?? str(reason), lastTransitionTime: str(lastTransitionTime),
    }] : []);
}

function container(data: RecordData): JobContainer {
  return {
    name: str(data.name) ?? '', image: str(data.image),
    env: records(data.env).flatMap<JobContainer['env'][number]>(({ name, valueSource }) => {
      if (typeof name !== 'string') return [];
      const { secret, version } = record(record(valueSource).secretKeyRef);
      return typeof secret === 'string' && typeof version === 'string'
        ? [{ name, source: 'secret', secret, version }]
        : [{ name, source: 'literal' }];
    }),
  };
}

function execution(job: JobIdentity, parent: string, data: RecordData, now: number, expected?: string): JobExecution {
  const fullName = str(data.name);
  const name = fullName?.split('/').at(-1);
  if (!name || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(name) ||
      (fullName !== `${parent}/executions/${name}` && fullName !== executionPath(job, name)) ||
      (expected && name !== expected) ||
      (data.job !== undefined && data.job !== job.jobName && data.job !== parent && data.job !== jobPath(job))) {
    throw new JobError('provider_invalid_response', 'Cloud Run returned an unexpected Execution identity.', 502);
  }
  const projected = conditions(data.conditions);
  const completed = projected.find(item => item.type === 'Completed');
  const startTime = str(data.startTime);
  const completionTime = str(data.completionTime);
  const cancelledCount = num(data.cancelledCount);
  let status: JobExecution['status'] = 'unknown';
  if (completed?.state === 'CONDITION_SUCCEEDED') status = 'succeeded';
  else if (completed?.reason === 'CANCELLED' || (completed?.state === 'CONDITION_FAILED' && (cancelledCount ?? 0) > 0)) status = 'cancelled';
  else if (completed?.state === 'CONDITION_FAILED') status = 'failed';
  else if (!completionTime && (completed?.state === 'CONDITION_PENDING' ||
    completed?.state === 'CONDITION_RECONCILING' || data.reconciling === true || (num(data.runningCount) ?? 0) > 0)) status = 'running';
  const elapsed = (completionTime ? Date.parse(completionTime) : now) - Date.parse(startTime ?? '');
  return {
    name, uid: str(data.uid), etag: str(data.etag), status,
    createTime: str(data.createTime), startTime, completionTime,
    durationSeconds: Number.isFinite(elapsed) && elapsed >= 0 ? elapsed / 1000 : undefined,
    taskCount: num(data.taskCount), runningCount: num(data.runningCount), succeededCount: num(data.succeededCount),
    failedCount: num(data.failedCount), cancelledCount, conditions: projected,
    consoleUrl: jobExecutionConsoleUrl(job.projectId, job.region, job.jobName, name),
  };
}

function schedulerTargetsJob(job: JobIdentity, data: RecordData) {
  const target = record(data.httpTarget);
  return target.httpMethod === 'POST' && (
    target.uri === `${runBase}${jobPath(job)}:run` ||
    target.uri === `https://${job.region}-run.googleapis.com/v2/${jobPath(job)}:run` ||
    target.uri === `https://${job.region}-run.googleapis.com/apis/run.googleapis.com/v1/namespaces/${encodeURIComponent(job.projectId)}/jobs/${encodeURIComponent(job.jobName)}:run`
  );
}

function schedule(job: JobIdentity, data: RecordData): JobSchedule {
  const name = parseJobSchedulerName(data.name);
  const [, project, , location] = name.split('/');
  if (project !== job.projectId) throw new JobError('provider_invalid_response', 'Cloud Scheduler returned an unexpected project.', 502);
  const state = data.state;
  return {
    name, location,
    state: state === 'ENABLED' || state === 'PAUSED' || state === 'DISABLED' || state === 'UPDATE_FAILED'
      ? state : 'STATE_UNSPECIFIED',
    schedule: str(data.schedule), timeZone: str(data.timeZone), nextRunTime: str(data.scheduleTime),
    consoleUrl: schedulerJobConsoleUrl(job.projectId, location, name),
  };
}

interface GcpJobsOptions {
  getAccessToken?: (projectId: string, signal: AbortSignal) => Promise<string> | string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  requestTimeoutMs?: number;
  /** Waits between tries of a read answered 429 or 5xx (tests shorten them). */
  readRetry?: Omit<TransientReadOptions, 'signal'>;
}

const submissionUnknown = () => new JobError('submission_unknown', 'Google Cloud did not confirm the submission outcome.', 502);

async function beforeAbort<T>(signal: AbortSignal, run: () => T | Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([run(), aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export class GcpJobsAdapter implements JobsPort {
  private readonly getAccessToken: NonNullable<GcpJobsOptions['getAccessToken']>;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly requestTimeoutMs: number;
  private readonly readRetry: Omit<TransientReadOptions, 'signal'>;

  constructor(options: GcpJobsOptions = {}) {
    const tokens = new GcpUserTokenProvider();
    this.getAccessToken = options.getAccessToken ?? ((projectId, signal) => tokens.getAccessToken(projectId, signal));
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.readRetry = options.readRetry ?? {};
  }

  private async request(job: JobIdentity, url: string, options: {
    body?: object;
    mutation?: boolean;
    budget?: AbortSignal;
  } = {}): Promise<RecordData> {
    const { body, mutation, budget } = options;
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    const signal = budget ? AbortSignal.any([timeout, budget]) : timeout;
    let accessToken: string;
    try {
      accessToken = await beforeAbort(signal, () => this.getAccessToken(job.projectId, signal));
    } catch (error) {
      if (error instanceof GcpCredentialsError && (error.status === 401 || error.status === 403)) {
        throw new JobError('provider_forbidden', error.message, 502);
      }
      throw new JobError('provider_unavailable', 'Google Cloud credentials are unavailable.', 502);
    }
    // Each try has its own timeout; a read (GET, or the log search) is tried again after 429 or 5xx
    // within the caller's budget (transient-read.ts). A mutation is sent once.
    const method = body !== undefined || mutation ? 'POST' : 'GET';
    const read = !mutation && isGoogleRead(method, url);
    let response: Response;
    try {
      const send = () => googleFetch(this.fetchImpl, url, {
        method,
        headers: { Authorization: `Bearer ${accessToken}`, ...(body && { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        cache: 'no-store', ...(budget ? { signal: budget } : {}),
      }, { ...this.readRetry, timeoutMs: this.requestTimeoutMs });
      // Bounded even when a request ignores its signal: one try for a mutation; for a read, the shared
      // read budget (every try and wait) and a moment for its last try.
      const overall = AbortSignal.timeout(read ? MAX_GOOGLE_READ_MS + 1_000 : this.requestTimeoutMs);
      response = await beforeAbort(budget ? AbortSignal.any([overall, budget]) : overall, send);
    } catch {
      throw mutation ? submissionUnknown() : new JobError('provider_unavailable', 'Google Cloud request failed.', 502);
    }
    if (!response.ok) {
      if (mutation && (response.status >= 500 || response.status === 408)) throw submissionUnknown();
      const payload = await readGoogleError(response);
      // Still failing after its retries: name what could not be read and what to do.
      if (read && isTransientAnswer(response.status, payload)) throw new JobError('provider_unavailable', transientReadMessage(url, response.status), 502);
      if (response.status === 404) throw new JobError('provider_not_found', 'The Google Cloud resource was not found.', 404);
      if (response.status === 401 || response.status === 403) {
        // Google's own reason in plain words: an API that is off (Cloud Scheduler, Cloud Run), or the missing permission.
        const explained = explainGoogleRefusal(response.status, payload);
        if (explained?.kind === 'service_disabled') throw new JobError('api_disabled', explained.message, 409);
        throw new JobError('provider_forbidden', explained?.message ?? 'Google Cloud denied the request.', 502);
      }
      if (response.status === 409 || response.status === 412) {
        throw new JobError('provider_conflict', 'The Google Cloud resource changed or cannot accept this action.', 409);
      }
      throw new JobError('provider_rejected', 'Google Cloud rejected the request.', response.status === 400 ? 400 : 502);
    }
    try {
      const bodyDeadline = AbortSignal.timeout(this.requestTimeoutMs);
      return await beforeAbort(budget ? AbortSignal.any([bodyDeadline, budget]) : bodyDeadline, () => readGoogleJson<RecordData>(response));
    } catch (error) {
      throw mutation ? submissionUnknown() : new JobError('provider_invalid_response',
        error instanceof GoogleInvalidAnswerError ? error.message : 'Google Cloud returned an invalid response.', 502);
    }
  }

  private async getJobResource(job: JobIdentity) {
    const data = await this.request(job, runBase + jobPath(job));
    const name = str(data.name);
    const requested = jobPath(job);
    const project = name?.split('/')[1];
    if (!name || (name !== requested && (!project || !/^\d+$/.test(project) ||
        name !== jobPath({ ...job, projectId: project })))) {
      throw new JobError('provider_invalid_response', 'Cloud Run returned an unexpected Job identity.', 502);
    }
    return { data, name };
  }

  async readJob(job: JobIdentity): Promise<JobConfiguration> {
    const { data } = await this.getJobResource(job);
    const executionTemplate = record(data.template);
    const task = record(executionTemplate.template);
    const timeout = str(task.timeout)?.match(/^(\d+(?:\.\d+)?)s$/);
    return {
      uid: str(data.uid), etag: str(data.etag), taskCount: num(executionTemplate.taskCount),
      parallelism: num(executionTemplate.parallelism), timeoutSeconds: timeout ? Number(timeout[1]) : undefined,
      maxRetries: num(task.maxRetries), serviceAccount: str(task.serviceAccount),
      containers: records(task.containers).map(container), conditions: conditions(data.conditions),
      secretVolumes: records(task.volumes).flatMap(volume => {
        const { secret, items } = record(volume.secret);
        if (typeof volume.name !== 'string' || typeof secret !== 'string') return [];
        return [{
          name: volume.name, secret,
          items: records(items).flatMap(({ path, version }) =>
            typeof path === 'string' && typeof version === 'string' ? [{ path, version }] : []),
        }];
      }),
    };
  }

  private async verifiedSchedule(job: JobIdentity, input: string, budget?: AbortSignal) {
    const name = parseJobSchedulerName(input);
    if (!name.startsWith(`projects/${job.projectId}/locations/`)) {
      throw new JobError('schedule_target_changed', 'The Scheduler job is outside the Cloud Run job project.', 409);
    }
    const data = await this.request(job, schedulerBase + name, { budget });
    if (data.name !== name || !schedulerTargetsJob(job, data)) {
      throw new JobError('schedule_target_changed', 'The Scheduler job does not target this Cloud Run job.', 409);
    }
    return schedule(job, data);
  }

  readSchedule(job: JobIdentity, name: string) {
    return this.verifiedSchedule(job, name);
  }

  async setScheduleState(job: JobIdentity, name: string, action: JobScheduleRequest['action']) {
    await this.readSchedule(job, name);
    const data = await this.request(job, `${schedulerBase}${name}:${action}`, { mutation: true });
    if (data.name !== name || !schedulerTargetsJob(job, data) ||
        data.state !== (action === 'pause' ? 'PAUSED' : 'ENABLED')) throw submissionUnknown();
    return schedule(job, data);
  }

  /**
   * The Cloud Scheduler jobs that run `job`, from every Scheduler location of the project. A project
   * has about 35 Scheduler locations and Google answers each list in 0.4 to 3 seconds, so the
   * locations are listed `SCHEDULE_SCAN_CONCURRENCY` at a time: one after another they took about
   * 40 seconds, and the lookup always stopped at its 8-second budget as "partial". The first page of
   * each location is not counted against `SCHEDULE_SCAN_EXTRA_PAGES`; the pages after it and the
   * pages of the location list are.
   */
  async discoverSchedules(job: JobIdentity): Promise<JobScheduleDiscovery> {
    const schedules = new Map<string, JobSchedule>();
    const budget = AbortSignal.timeout(SCHEDULE_SCAN_BUDGET_MS);
    const deadline = this.now() + SCHEDULE_SCAN_BUDGET_MS;
    let pages = 0;
    let items = 0;
    const exhausted = () => budget.aborted || this.now() >= deadline || pages >= SCHEDULE_SCAN_EXTRA_PAGES || items >= 500;
    const partial = { status: 'partial' as const };
    const list = async (path: string, field: string, consume: (row: RecordData) => Promise<boolean>, firstPageFree = false) => {
      let nextPageToken: string | undefined;
      let first = firstPageFree;
      do {
        if (exhausted()) return false;
        if (!first) pages++;
        first = false;
        const query = new URLSearchParams({ pageSize: '50' });
        if (nextPageToken) query.set('pageToken', nextPageToken);
        const data = await this.request(job, `${schedulerBase}${path}?${query}`, { budget });
        for (const row of records(data[field])) {
          if (budget.aborted || this.now() >= deadline || items >= 500) return false;
          items++;
          if (!await consume(row)) return false;
        }
        nextPageToken = token(data);
      } while (nextPageToken);
      return true;
    };
    const scanLocation = (location: string) => list(`${locationPath(job.projectId, location)}/jobs`, 'jobs', async data => {
      if (schedulerTargetsJob(job, data)) {
        const found = schedule(job, data);
        if (found.location === location) schedules.set(found.name, found);
      }
      return true;
    }, true);
    /** Lists `locations` a few at a time; true when every one was listed to its end. */
    const scanLocations = async (locations: readonly string[]) => {
      let next = 0;
      let complete = true;
      const worker = async () => {
        while (next < locations.length) {
          if (exhausted()) {
            complete = false;
            return;
          }
          const location = locations[next++]!;
          if (!await scanLocation(location)) complete = false;
        }
      };
      await Promise.all(Array.from({ length: Math.min(SCHEDULE_SCAN_CONCURRENCY, locations.length) }, worker));
      return complete;
    };
    try {
      if (job.schedulerNameHint) {
        try {
          const hinted = await this.verifiedSchedule(job, job.schedulerNameHint, budget);
          schedules.set(hinted.name, hinted);
        } catch (error) {
          if (!(error instanceof JobError) || !['provider_not_found', 'schedule_target_changed'].includes(error.code)) throw error;
        }
      }
      const visited = new Set([job.region]);
      const regionComplete = await scanLocation(job.region).catch(error => {
        if (error instanceof JobError && error.code === 'provider_not_found') return true;
        throw error;
      });
      const others: string[] = [];
      const listed = regionComplete && await list(
        `projects/${encodeURIComponent(job.projectId)}/locations`, 'locations', async data => {
          const location = str(data.locationId);
          if (!location || !/^[a-z0-9-]+$/.test(location) || visited.has(location)) return true;
          visited.add(location);
          others.push(location);
          return true;
        },
      );
      const complete = listed && await scanLocations(others);
      return { ...(complete ? { status: 'complete' as const } : partial), schedules: [...schedules.values()] };
    } catch (error) {
      return {
        status: budget.aborted || this.now() >= deadline ? 'partial' : 'unavailable',
        schedules: [...schedules.values()],
        errorCode: error instanceof JobError ? error.code : 'provider_unavailable',
      };
    }
  }

  async listExecutions(job: JobIdentity, input: JobExecutionsQuery) {
    const query = new URLSearchParams({ pageSize: String(input.pageSize) });
    if (input.pageToken) query.set('pageToken', input.pageToken);
    const data = await this.request(job, `${runBase}${jobPath(job)}/executions?${query}`);
    const rows = records(data.executions);
    const parent = await this.executionParent(job, rows);
    return { executions: rows.map(row => execution(job, parent, row, this.now())), nextPageToken: token(data) };
  }

  async readExecution(job: JobIdentity, name: string) {
    const row = await this.request(job, runBase + executionPath(job, name));
    const parent = await this.executionParent(job, [row]);
    return execution(job, parent, row, this.now(), name);
  }

  private async executionParent(job: JobIdentity, rows: RecordData[]) {
    if (!/^\d+$/.test(job.projectId) && rows.some(row =>
      /^projects\/\d+\//.test(str(row.name) ?? '') || /^projects\/\d+\//.test(str(row.job) ?? ''))) {
      return (await this.getJobResource(job)).name;
    }
    return jobPath(job);
  }

  async readExecutionLogs(job: JobIdentity, name: string, query: JobLogQuery) {
    await this.readExecution(job, name);
    const quoted = JSON.stringify;
    const filter = [
      'resource.type="cloud_run_job"',
      `resource.labels.project_id=${quoted(job.projectId)}`,
      `resource.labels.location=${quoted(job.region)}`,
      `resource.labels.job_name=${quoted(job.jobName)}`,
      `labels."run.googleapis.com/execution_name"=${quoted(name)}`,
      `timestamp>=${quoted(query.startTime)}`,
      `timestamp<=${quoted(query.endTime)}`,
    ];
    if (query.severity !== 'all') filter.push(`severity>=${query.severity === 'warnings' ? 'WARNING' : 'ERROR'}`);
    const data = await this.request(job, 'https://logging.googleapis.com/v2/entries:list', { body: {
      resourceNames: [`projects/${job.projectId}`], filter: filter.join(' AND '),
      pageSize: query.limit, orderBy: 'timestamp desc', pageToken: query.pageToken,
    } });
    const entries = records(data.entries).flatMap<ExternalResourceLogEntry>(row => {
      const timestamp = str(row.timestamp);
      if (!timestamp) return [];
      const severity = ['ERROR', 'CRITICAL', 'ALERT', 'EMERGENCY'].includes(str(row.severity) ?? '') ? 'ERROR'
        : row.severity === 'WARNING' ? 'WARNING' : row.severity === 'DEBUG' ? 'DEBUG' : 'INFO';
      const message = str(row.textPayload) ?? str(record(row.jsonPayload).message) ??
        str(record(record(row.protoPayload).status).message);
      return [{ timestamp, severity, message: message ?? '' }];
    });
    return { entries, nextPageToken: token(data) };
  }

  private async submit(job: JobIdentity, url: string, body: object) {
    const data = await this.request(job, url, { body, mutation: true });
    const operationName = str(data.name);
    const operation = /^projects\/([a-z0-9-]+)\/locations\/([a-z0-9-]+)\/operations\/[a-zA-Z0-9_-]+$/.exec(operationName ?? '');
    if (!operationName || !operation || operation[2] !== job.region ||
        (operation[1] !== job.projectId && !/^\d+$/.test(operation[1]))) throw submissionUnknown();
    return { operationName };
  }

  runJob(job: JobIdentity, input: JobRunRequest) {
    const { args, env, containerName, taskCount, timeoutSeconds } = input;
    const overrides = {
      taskCount, timeout: timeoutSeconds === undefined ? undefined : `${timeoutSeconds}s`,
      containerOverrides: args !== undefined || env !== undefined ? [{
        name: containerName, args: args?.length ? args : undefined, clearArgs: args?.length === 0 || undefined, env,
      }] : undefined,
    };
    return this.submit(job, `${runBase}${jobPath(job)}:run`,
      Object.values(overrides).some(value => value !== undefined) ? { overrides } : {});
  }

  async cancelExecution(job: JobIdentity, name: string, expectedExecutionUid: string) {
    const live = await this.readExecution(job, name);
    verifyCancellable(live, expectedExecutionUid);
    return this.submit(job, `${runBase}${executionPath(job, name)}:cancel`, { etag: live.etag!.trim() });
  }
}

export function verifyCancellable(live: JobExecution, expectedUid: string) {
  if (!live.uid || live.uid !== expectedUid) {
    throw new JobError('execution_identity_changed', 'The Execution identity changed.', 409);
  }
  if (live.status !== 'running') {
    throw new JobError('execution_not_running', 'The Execution is not running.', 409);
  }
  if (!live.etag?.trim()) {
    throw new JobError('provider_error', 'Cloud Run did not return an etag for this Execution.', 502);
  }
}
