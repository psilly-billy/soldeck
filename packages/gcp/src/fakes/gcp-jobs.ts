// The Cloud Run jobs adapter for the fake cloud mode (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. It never calls Google.
// Only the places that choose between the fake and the real adapter import it (eslint.config.mjs).
import {
  JobError,
  jobExecutionConsoleUrl,
  type JobConfiguration,
  type JobExecution,
  type JobExecutionsQuery,
  type JobIdentity,
  type JobLogQuery,
  type JobRunRequest,
  type JobSchedule,
  type JobScheduleDiscovery,
  type JobScheduleRequest,
  type JobsPort,
} from '../../../core/src/jobs';
import type { ExternalResourceLogEntry } from '../../../core/src/external-resources';
import { executionPath, jobPath, locationPath, verifyCancellable } from '../gcp-jobs';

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
