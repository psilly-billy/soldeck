import { isUuid, type ProtectionTier } from './applications';
import type { ExternalResourceLogEntry } from './external-resources';

export type JobOrigin = 'managed' | 'external';
export type JobExecutionStatus = 'succeeded' | 'cancelled' | 'failed' | 'running' | 'unknown';
export type JobLogSeverity = 'all' | 'warnings' | 'errors';

export interface JobIdentity {
  projectId: string;
  region: string;
  jobName: string;
  schedulerNameHint?: string;
}

export interface JobTarget {
  id: string;
  projectId: string;
  displayName: string;
}

export interface JobCapability {
  canRun: boolean;
  canCancel: boolean;
  canManageSchedules: boolean;
  code: string | null;
  reason: string | null;
  requiresExternalWriteConfirmation: boolean;
}

export interface JobDetail extends JobIdentity {
  origin: JobOrigin;
  resourceId: string;
  target: JobTarget;
  provisioned: boolean;
  disconnected: boolean;
  lastKnownStatus: string;
  environment: { id: string; name: string; protectionTier: ProtectionTier } | null;
  protectedEnvironments: { id: string; name: string }[];
  capability: JobCapability;
  consoleUrls: ReturnType<typeof jobConsoleUrls>;
}

export interface JobCondition {
  type: string;
  state?: string;
  reason?: string;
  lastTransitionTime?: string;
}

export interface JobContainer {
  name: string;
  image?: string;
  env: ({ name: string; source: 'literal' } |
    { name: string; source: 'secret'; secret: string; version: string })[];
}

export interface JobSchedule {
  name: string;
  location: string;
  state: 'ENABLED' | 'PAUSED' | 'DISABLED' | 'UPDATE_FAILED' | 'STATE_UNSPECIFIED';
  schedule?: string;
  timeZone?: string;
  nextRunTime?: string;
  consoleUrl: string;
}

export interface JobScheduleDiscovery {
  status: 'complete' | 'partial' | 'unavailable';
  schedules: JobSchedule[];
  errorCode?: string;
}

export interface JobConfiguration {
  uid?: string;
  etag?: string;
  taskCount?: number;
  parallelism?: number;
  timeoutSeconds?: number;
  maxRetries?: number;
  serviceAccount?: string;
  containers: JobContainer[];
  conditions: JobCondition[];
  secretVolumes: { name: string; secret: string; items: { path: string; version: string }[] }[];
}

export interface JobObservation extends JobConfiguration {
  observedAt: string;
  scheduleDiscovery: JobScheduleDiscovery;
}

export interface JobExecution {
  name: string;
  uid?: string;
  etag?: string;
  status: JobExecutionStatus;
  createTime?: string;
  startTime?: string;
  completionTime?: string;
  durationSeconds?: number;
  taskCount?: number;
  runningCount?: number;
  succeededCount?: number;
  failedCount?: number;
  cancelledCount?: number;
  conditions: JobCondition[];
  consoleUrl: string;
}

export interface JobExecutionsQuery {
  pageSize: number;
  pageToken?: string;
}

export interface JobExecutionPage {
  executions: JobExecution[];
  nextPageToken?: string;
}

export interface JobLogQuery {
  severity: JobLogSeverity;
  limit: number;
  startTime: string;
  endTime: string;
  pageToken?: string;
}

export interface JobLogPage {
  entries: ExternalResourceLogEntry[];
  nextPageToken?: string;
}

export interface JobMutationConfirmation {
  externalWriteConfirmed?: boolean;
  protectedEnvironmentConfirmations: { environmentId: string; confirmationText: string }[];
}

export interface JobRunRequest extends JobMutationConfirmation {
  requestId?: string;
  containerName?: string;
  args?: string[];
  env?: { name: string; value: string }[];
  taskCount?: number;
  timeoutSeconds?: number;
}

export interface JobCancelRequest extends JobMutationConfirmation {
  expectedExecutionUid: string;
}

export interface JobScheduleRequest extends JobMutationConfirmation {
  schedulerName: string;
  action: 'pause' | 'resume';
}

export interface JobSubmission {
  operationName: string;
}

export type JobMutationResult =
  | { correlationId: string; submission: JobSubmission }
  | { correlationId: string; schedule: JobSchedule };

export interface JobErrorResponse {
  error: string;
  code: string;
  correlationId?: string;
}

export interface JobsPort {
  readJob(job: JobIdentity): Promise<JobConfiguration>;
  discoverSchedules(job: JobIdentity): Promise<JobScheduleDiscovery>;
  readSchedule(job: JobIdentity, schedulerName: string): Promise<JobSchedule>;
  setScheduleState(job: JobIdentity, schedulerName: string, action: JobScheduleRequest['action']): Promise<JobSchedule>;
  listExecutions(job: JobIdentity, query: JobExecutionsQuery): Promise<JobExecutionPage>;
  readExecution(job: JobIdentity, executionName: string): Promise<JobExecution>;
  readExecutionLogs(job: JobIdentity, executionName: string, query: JobLogQuery): Promise<JobLogPage>;
  runJob(job: JobIdentity, input: JobRunRequest): Promise<JobSubmission>;
  cancelExecution(job: JobIdentity, executionName: string, expectedExecutionUid: string): Promise<JobSubmission>;
}

export class JobError extends Error {
  constructor(readonly code: string, message: string, readonly status: number, readonly correlationId?: string) {
    super(message);
    this.name = 'JobError';
  }
}

export function jobConsoleUrls(projectId: string, region: string, jobName: string) {
  const base = `https://console.cloud.google.com/run/jobs/details/${encodeURIComponent(region)}/${encodeURIComponent(jobName)}`;
  const project = encodeURIComponent(projectId);
  return { details: `${base}/executions?project=${project}`, logs: `${base}/logs?project=${project}` };
}

export function jobExecutionConsoleUrl(projectId: string, region: string, _jobName: string, executionName: string) {
  return `https://console.cloud.google.com/run/jobs/executions/details/${encodeURIComponent(region)}/${encodeURIComponent(executionName)}/tasks?project=${encodeURIComponent(projectId)}`;
}

export function schedulerJobConsoleUrl(projectId: string, location: string, schedulerName: string) {
  return `https://console.cloud.google.com/cloudscheduler/jobs/details/${encodeURIComponent(location)}/${encodeURIComponent(schedulerName.split('/').at(-1)!)}?project=${encodeURIComponent(projectId)}`;
}

function invalid(field: string): never {
  throw new JobError('invalid_request', `Provide a valid ${field}.`, 400);
}

function object(input: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !fields.includes(key))) invalid('request object');
  return input as Record<string, unknown>;
}

function integer(input: unknown, field: string, max: number): number {
  if (typeof input !== 'number' || !Number.isInteger(input) || input < 1 || input > max) invalid(field);
  return input;
}

function string(input: unknown, field: string): string {
  if (typeof input !== 'string' || input.includes('\0')) invalid(field);
  return input;
}

export function parseJobExecutionName(input: unknown): string {
  if (typeof input !== 'string' || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(input)) invalid('executionName');
  return input;
}

const schedulerNamePattern = /^projects\/[a-z0-9][a-z0-9-]*\/locations\/[a-z0-9][a-z0-9-]*\/jobs\/[a-zA-Z0-9_-]{1,500}$/;

export function parseJobSchedulerName(input: unknown): string {
  if (typeof input !== 'string' || !schedulerNamePattern.test(input)) invalid('schedulerName');
  return input;
}

function queryFields(query: URLSearchParams, allowed: string[]) {
  for (const key of query.keys()) {
    if (!allowed.includes(key) || query.getAll(key).length !== 1) invalid('query');
  }
}

function queryInteger(query: URLSearchParams, field: string, fallback: number) {
  const value = query.get(field);
  if (value === null) return fallback;
  if (!/^\d+$/.test(value)) invalid(field);
  return integer(Number(value), field, 100);
}

function pageToken(query: URLSearchParams) {
  const value = query.get('pageToken');
  if (value === null) return {};
  if (!value || value.includes('\0') || new TextEncoder().encode(value).length > 8192) invalid('pageToken');
  return { pageToken: value };
}

export function parseJobExecutionsQuery(query: URLSearchParams): JobExecutionsQuery {
  queryFields(query, ['pageSize', 'pageToken']);
  return { pageSize: queryInteger(query, 'pageSize', 25), ...pageToken(query) };
}

const dayMs = 86_400_000;

function timestamp(value: string | null, field: string, fallback: number) {
  if (value === null) return new Date(fallback).toISOString();
  const date = value.slice(0, 10);
  const midnight = new Date(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || !Number.isFinite(midnight.getTime()) ||
      midnight.toISOString().slice(0, 10) !== date) invalid(field);
  return value;
}

export function parseJobLogsQuery(query: URLSearchParams, now = Date.now()): JobLogQuery {
  queryFields(query, ['severity', 'limit', 'startTime', 'endTime', 'pageToken']);
  const severity = query.get('severity') ?? 'all';
  if (severity !== 'all' && severity !== 'warnings' && severity !== 'errors') invalid('severity');
  const endTime = timestamp(query.get('endTime'), 'endTime', now);
  const startTime = timestamp(query.get('startTime'), 'startTime', Date.parse(endTime) - dayMs);
  const range = Date.parse(endTime) - Date.parse(startTime);
  if (range < 0 || range > 7 * dayMs) invalid('log time range');
  return { severity, limit: queryInteger(query, 'limit', 50), startTime, endTime, ...pageToken(query) };
}

const confirmationFields = ['externalWriteConfirmed', 'protectedEnvironmentConfirmations'];

function confirmation(body: Record<string, unknown>): JobMutationConfirmation {
  const { externalWriteConfirmed, protectedEnvironmentConfirmations = [] } = body;
  if (externalWriteConfirmed !== undefined && typeof externalWriteConfirmed !== 'boolean') invalid('externalWriteConfirmed');
  if (!Array.isArray(protectedEnvironmentConfirmations)) invalid('protectedEnvironmentConfirmations');
  const seen = new Set<string>();
  const entries = protectedEnvironmentConfirmations.map(value => {
    const item = object(value, ['environmentId', 'confirmationText']);
    const environmentId = string(item.environmentId, 'environmentId').toLowerCase();
    if (!isUuid(environmentId) || seen.has(environmentId)) invalid('protectedEnvironmentConfirmations');
    seen.add(environmentId);
    return { environmentId, confirmationText: string(item.confirmationText, 'confirmationText') };
  });
  return { externalWriteConfirmed, protectedEnvironmentConfirmations: entries };
}

export function parseJobRunRequest(input: unknown): JobRunRequest {
  const body = object(input, [...confirmationFields, 'containerName', 'args', 'env', 'taskCount', 'timeoutSeconds', 'requestId']);
  const result: JobRunRequest = confirmation(body);
  if (body.requestId !== undefined) {
    const requestId = string(body.requestId, 'requestId').toLowerCase();
    if (!isUuid(requestId)) invalid('requestId');
    result.requestId = requestId;
  }
  if (body.containerName !== undefined) {
    result.containerName = string(body.containerName, 'containerName');
    if (!result.containerName) invalid('containerName');
  }
  if (body.args !== undefined) {
    if (!Array.isArray(body.args) || body.args.length > 100) invalid('args');
    result.args = body.args.map(value => string(value, 'argument'));
  }
  if (body.env !== undefined) {
    if (!Array.isArray(body.env) || body.env.length > 100) invalid('env');
    const seen = new Set<string>();
    result.env = body.env.map(value => {
      const row = object(value, ['name', 'value']);
      const name = string(row.name, 'environment variable name');
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || name === 'PORT' ||
          name.startsWith('X_GOOGLE_') || seen.has(name)) invalid('environment variable name');
      seen.add(name);
      return { name, value: string(row.value, 'environment variable value') };
    });
  }
  if (body.taskCount !== undefined) result.taskCount = integer(body.taskCount, 'taskCount', 10_000);
  if (body.timeoutSeconds !== undefined) result.timeoutSeconds = integer(body.timeoutSeconds, 'timeoutSeconds', 604_800);
  return result;
}

export function parseJobCancelRequest(input: unknown): JobCancelRequest {
  const body = object(input, [...confirmationFields, 'expectedExecutionUid']);
  const expectedExecutionUid = string(body.expectedExecutionUid, 'expectedExecutionUid');
  if (!expectedExecutionUid.trim()) invalid('expectedExecutionUid');
  return { ...confirmation(body), expectedExecutionUid };
}

export function parseJobScheduleRequest(input: unknown): JobScheduleRequest {
  const body = object(input, [...confirmationFields, 'schedulerName', 'action']);
  if (body.action !== 'pause' && body.action !== 'resume') invalid('schedule action');
  return { ...confirmation(body), schedulerName: parseJobSchedulerName(body.schedulerName), action: body.action };
}

