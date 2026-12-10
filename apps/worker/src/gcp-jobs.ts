import {
  JobError, jobExecutionConsoleUrl, parseJobExecutionName, parseJobSchedulerName, schedulerJobConsoleUrl,
  type JobCondition, type JobConfiguration, type JobContainer, type JobExecution, type JobExecutionsQuery,
  type JobIdentity, type JobLogQuery, type JobRunRequest, type JobSchedule, type JobScheduleDiscovery,
  type JobScheduleRequest, type JobsPort,
} from '../../../packages/core/src/jobs';
import type { ExternalResourceLogEntry } from '../../../packages/core/src/external-resources';
import { GcpCredentialsError, GcpUserTokenProvider } from './gcp-ops-adapter';
import {
  googleFetch, isGoogleRead, isTransientAnswer, MAX_GOOGLE_READ_MS, transientReadMessage,
  type TransientReadOptions,
} from './transient-read';

const runBase = 'https://run.googleapis.com/v2/';
const schedulerBase = 'https://cloudscheduler.googleapis.com/v1/';
const locationPath = (project: string, region: string) =>
  `projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(region)}`;
const jobPath = (job: JobIdentity) => `${locationPath(job.projectId, job.region)}/jobs/${encodeURIComponent(job.jobName)}`;
const executionPath = (job: JobIdentity, name: string) => `${jobPath(job)}/executions/${parseJobExecutionName(name)}`;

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
      if (read) {
        const payload = await response.clone().json().catch(() => undefined);
        // Still failing after its retries: name what could not be read and what to do.
        if (isTransientAnswer(response.status, payload)) throw new JobError('provider_unavailable', transientReadMessage(url, response.status), 502);
      }
      if (response.status === 404) throw new JobError('provider_not_found', 'The Google Cloud resource was not found.', 404);
      if (response.status === 401 || response.status === 403) {
        throw new JobError('provider_forbidden', 'Google Cloud denied the request.', 502);
      }
      if (response.status === 409 || response.status === 412) {
        throw new JobError('provider_conflict', 'The Google Cloud resource changed or cannot accept this action.', 409);
      }
      throw new JobError('provider_rejected', 'Google Cloud rejected the request.', response.status === 400 ? 400 : 502);
    }
    try {
      const bodyDeadline = AbortSignal.timeout(this.requestTimeoutMs);
      const data: unknown = await beforeAbort(budget ? AbortSignal.any([bodyDeadline, budget]) : bodyDeadline, () => response.json());
      if (data !== record(data)) throw new Error();
      return data as RecordData;
    } catch {
      throw mutation ? submissionUnknown() : new JobError('provider_invalid_response', 'Google Cloud returned an invalid response.', 502);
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

  async discoverSchedules(job: JobIdentity): Promise<JobScheduleDiscovery> {
    const schedules = new Map<string, JobSchedule>();
    const budget = AbortSignal.timeout(8_000);
    const deadline = this.now() + 8_000;
    let pages = 0;
    let items = 0;
    const exhausted = () => budget.aborted || this.now() >= deadline || pages >= 20 || items >= 500;
    const partial = { status: 'partial' as const };
    const list = async (path: string, field: string, consume: (row: RecordData) => Promise<boolean>) => {
      let nextPageToken: string | undefined;
      do {
        if (exhausted()) return false;
        pages++;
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
    });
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
      const complete = regionComplete && await list(
        `projects/${encodeURIComponent(job.projectId)}/locations`, 'locations', async data => {
          const location = str(data.locationId);
          if (!location || !/^[a-z0-9-]+$/.test(location) || visited.has(location)) return true;
          visited.add(location);
          return scanLocation(location);
        },
      );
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

function verifyCancellable(live: JobExecution, expectedUid: string) {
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

export class FakeJobsAdapter implements JobsPort {
  readonly configurations = new Map<string, JobConfiguration>();
  readonly schedules = new Map<string, JobSchedule[]>();
  readonly executions = new Map<string, JobExecution[]>();
  readonly logs = new Map<string, ExternalResourceLogEntry[]>();
  readonly failures = new Map<keyof JobsPort, JobError>();
  readonly calls: { method: keyof JobsPort; job: string; details?: object }[] = [];
  private sequence = 0;

  private call(method: keyof JobsPort, job: JobIdentity, details?: object) {
    const key = jobPath(job);
    this.calls.push({ method, job: key, details });
    const failure = this.failures.get(method);
    if (failure) throw failure;
    return key;
  }

  async readJob(job: JobIdentity) {
    return structuredClone(this.configurations.get(this.call('readJob', job)) ??
      { containers: [{ name: 'job', env: [] }], conditions: [], secretVolumes: [] });
  }

  async discoverSchedules(job: JobIdentity): Promise<JobScheduleDiscovery> {
    try {
      return { status: 'complete', schedules: structuredClone(this.schedules.get(this.call('discoverSchedules', job)) ?? []) };
    } catch (error) {
      return { status: 'unavailable', schedules: [], errorCode: error instanceof JobError ? error.code : 'provider_unavailable' };
    }
  }

  async readSchedule(job: JobIdentity, name: string) {
    const live = this.schedules.get(this.call('readSchedule', job, { name }))?.find(item => item.name === name);
    if (!live) throw new JobError('provider_not_found', 'Scheduler job not found.', 404);
    return structuredClone(live);
  }

  async setScheduleState(job: JobIdentity, name: string, action: JobScheduleRequest['action']) {
    const key = this.call('setScheduleState', job, { name, action });
    const live = await this.readSchedule(job, name);
    live.state = action === 'pause' ? 'PAUSED' : 'ENABLED';
    this.schedules.set(key, this.schedules.get(key)!.map(item => item.name === name ? live : item));
    return structuredClone(live);
  }

  async listExecutions(job: JobIdentity, query: JobExecutionsQuery) {
    const key = this.call('listExecutions', job);
    const { entries, nextPageToken } = fakePage(this.executions.get(key) ?? [], query.pageSize, query.pageToken);
    return { executions: entries, nextPageToken };
  }

  async readExecution(job: JobIdentity, name: string) {
    const live = this.executions.get(this.call('readExecution', job, { name }))?.find(item => item.name === name);
    if (!live) throw new JobError('provider_not_found', 'Execution not found.', 404);
    return structuredClone(live);
  }

  async readExecutionLogs(job: JobIdentity, name: string, query: JobLogQuery) {
    this.call('readExecutionLogs', job, { name });
    await this.readExecution(job, name);
    const logs = (this.logs.get(executionPath(job, name)) ?? []).filter(entry =>
      Date.parse(entry.timestamp) >= Date.parse(query.startTime) &&
      Date.parse(entry.timestamp) <= Date.parse(query.endTime) &&
      (query.severity === 'all' || entry.severity === 'ERROR' || (query.severity === 'warnings' && entry.severity === 'WARNING')));
    return fakePage(logs, query.limit, query.pageToken);
  }

  async runJob(job: JobIdentity, input: JobRunRequest) {
    const key = this.call('runJob', job, {
      containerName: input.containerName, envKeys: input.env?.map(item => item.name),
      argCount: input.args?.length, taskCount: input.taskCount, timeoutSeconds: input.timeoutSeconds,
    });
    const uid = `fake-${++this.sequence}`;
    const name = `${job.jobName}-${uid}`;
    this.executions.set(key, [{
      name, uid, etag: `fake-etag-${this.sequence}`, status: 'running', taskCount: input.taskCount, createTime: new Date().toISOString(),
      conditions: [{ type: 'Completed', state: 'CONDITION_PENDING' }],
      consoleUrl: jobExecutionConsoleUrl(job.projectId, job.region, job.jobName, name),
    }, ...(this.executions.get(key) ?? [])]);
    return { operationName: `${locationPath(job.projectId, job.region)}/operations/${uid}` };
  }

  async cancelExecution(job: JobIdentity, name: string, expectedExecutionUid: string) {
    const key = this.call('cancelExecution', job, { name });
    const live = await this.readExecution(job, name);
    verifyCancellable(live, expectedExecutionUid);
    this.executions.set(key, this.executions.get(key)!.map(item => item.name === name
      ? { ...live, status: 'cancelled', completionTime: new Date().toISOString(),
        conditions: [{ type: 'Completed', state: 'CONDITION_FAILED', reason: 'CANCELLED' }] } : item));
    return { operationName: `${locationPath(job.projectId, job.region)}/operations/fake-${++this.sequence}` };
  }
}

function fakePage<T>(items: T[], size: number, pageToken?: string) {
  const offset = Number(pageToken ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new JobError('invalid_request', 'Invalid page token.', 400);
  const end = offset + size;
  return { entries: structuredClone(items.slice(offset, end)), nextPageToken: end < items.length ? String(end) : undefined };
}

