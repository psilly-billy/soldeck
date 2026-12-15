import { expect, test, vi } from 'vitest';
import { GcpJobsAdapter } from '../packages/gcp/src/gcp-jobs';
import { parseJobRunRequest } from '../packages/core/src/jobs';

const job = { projectId: 'test-project', region: 'us-central1', jobName: 'cleanup' };
const path = 'projects/test-project/locations/us-central1/jobs/cleanup';
const execution = { name: path + '/executions/cleanup-one', uid: 'uid', etag: 'etag', job: path };
const operation = { name: 'projects/123/locations/us-central1/operations/operation-1' };
const schedule = {
  name: 'projects/test-project/locations/us-east1/jobs/cleanup-cron',
  state: 'ENABLED', scheduleTime: '2026-01-01T00:00:00Z',
  httpTarget: { httpMethod: 'POST', uri: `https://run.googleapis.com/v2/${path}:run` },
};

test('projects only allowed configuration fields, including secret references', async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
    name: path, uid: 'job-uid', arbitrary: 'private',
    conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED', message: 'private' }],
    template: { taskCount: 2, template: {
      timeout: '500s', containers: [{ name: 'cleanup', args: ['private'], env: [
        { name: 'LITERAL', value: 'private' }, { name: 'SECRET', valueSource: { secretKeyRef: { secret: 'ref', version: 'latest' } } },
      ] }],
      volumes: [{ name: 'secret-vol', secret: { secret: 'ref', items: [{ path: 'file', version: '2' }] } }],
    } },
  }));
  const result = await new GcpJobsAdapter({ getAccessToken: () => 'token', fetchImpl }).readJob(job);
  expect(result).toMatchObject({
    uid: 'job-uid', taskCount: 2, timeoutSeconds: 500,
    containers: [{ name: 'cleanup', env: [
      { name: 'LITERAL', source: 'literal' }, { name: 'SECRET', source: 'secret', secret: 'ref', version: 'latest' },
    ] }],
    secretVolumes: [{ name: 'secret-vol', secret: 'ref', items: [{ path: 'file', version: '2' }] }],
  });
  expect(JSON.stringify(result)).not.toContain('private');
  expect(fetchImpl.mock.calls[0][0]).toBe('https://run.googleapis.com/v2/' + path);
});

test('scans Scheduler locations, verifies exact targets and checks live target before pausing', async () => {
  const nearMatch = { ...schedule, name: schedule.name + '-other', httpTarget: { ...schedule.httpTarget, uri: schedule.httpTarget.uri + '?other=true' } };
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ jobs: [] }))
    .mockResolvedValueOnce(Response.json({ locations: [{ locationId: 'us-east1' }] }))
    .mockResolvedValueOnce(Response.json({ jobs: [schedule, nearMatch] }))
    .mockResolvedValueOnce(Response.json({ ...schedule, httpTarget: nearMatch.httpTarget }))
    .mockResolvedValueOnce(Response.json(schedule))
    .mockResolvedValueOnce(Response.json({ ...schedule, state: 'PAUSED' }));
  const port = new GcpJobsAdapter({ getAccessToken: () => 'token', fetchImpl });
  const result = await port.discoverSchedules(job);
  expect(result.status).toBe('complete');
  expect(result.schedules).toEqual([expect.objectContaining({ name: schedule.name, nextRunTime: schedule.scheduleTime })]);
  await expect(port.setScheduleState(job, schedule.name, 'pause')).rejects.toMatchObject({ code: 'schedule_target_changed' });
  expect(fetchImpl).toHaveBeenCalledTimes(4);
  await expect(port.setScheduleState(job, schedule.name, 'pause')).resolves.toMatchObject({ state: 'PAUSED' });
  expect(fetchImpl.mock.calls[5][0]).toMatch(/:pause$/);
  expect(fetchImpl.mock.calls[5][1]).toMatchObject({ method: 'POST', body: undefined });
});

test('bounds schedule discovery and returns unavailable for a denied API', async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ nextPageToken: 'repeat' }));
  const port = new GcpJobsAdapter({ getAccessToken: () => 'token', fetchImpl });
  await expect(port.discoverSchedules(job)).resolves.toMatchObject({ status: 'partial' });
  // The first page of the job's region is not counted; the 20 pages after it are.
  expect(fetchImpl).toHaveBeenCalledTimes(21);
  fetchImpl.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(port.discoverSchedules(job)).resolves.toMatchObject({ status: 'unavailable', errorCode: 'provider_forbidden' });
});

// The Scheduler locations a real project answered, and real timing: each location's list took 0.4 to
// 3 seconds (about 40 seconds one after another). An empty location answers `{}`.
const SCHEDULER_LOCATIONS = ['asia-east1', 'asia-east2', 'asia-northeast1', 'asia-northeast2', 'asia-northeast3', 'asia-south1',
  'asia-south2', 'asia-southeast1', 'asia-southeast2', 'asia-southeast3', 'australia-southeast1', 'europe-central2', 'europe-west1',
  'europe-west12', 'europe-west2', 'europe-west3', 'europe-west4', 'europe-west6', 'europe-west8', 'europe-west9', 'me-central1',
  'me-central2', 'me-west1', 'northamerica-northeast1', 'northamerica-northeast2', 'southamerica-east1', 'us-central1', 'us-east1',
  'us-east4', 'us-south1', 'us-west1', 'us-west2', 'us-west3', 'us-west4'];

test('lists every Scheduler location of a real project within the lookup budget', async () => {
  const listed: string[] = [];
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async input => {
    const url = String(input);
    if (/\/locations\?/.test(url)) {
      return Response.json({ locations: SCHEDULER_LOCATIONS.map(locationId => ({
        name: `projects/test-project/locations/${locationId}`, labels: { 'cloud.googleapis.com/region': locationId }, locationId,
      })) });
    }
    listed.push(/locations\/([a-z0-9-]+)\/jobs/.exec(url)![1]);
    // Scaled down from the real 0.4 to 3 seconds: one after another, 34 locations take longer than the 8-second budget.
    await new Promise(resolve => setTimeout(resolve, 300));
    return url.includes('/us-east1/') ? Response.json({ jobs: [schedule] }) : Response.json({});
  });
  const started = Date.now();
  const result = await new GcpJobsAdapter({ getAccessToken: () => 'token', fetchImpl }).discoverSchedules(job);
  expect(result).toMatchObject({ status: 'complete', schedules: [expect.objectContaining({ name: schedule.name })] });
  expect([...listed].sort()).toEqual([...SCHEDULER_LOCATIONS].sort());
  expect(Date.now() - started).toBeLessThan(4_000);
}, 15_000);

test('reads the managed Scheduler hint first and verifies a regional v1 target', async () => {
  const hinted = { ...schedule, httpTarget: {
    httpMethod: 'POST',
    uri: 'https://us-central1-run.googleapis.com/apis/run.googleapis.com/v1/namespaces/test-project/jobs/cleanup:run',
  } };
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(hinted))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ locations: [{ locationId: 'us-east1' }] }))
    .mockResolvedValueOnce(Response.json({ jobs: [hinted] }));
  const port = new GcpJobsAdapter({ getAccessToken: () => 'token', fetchImpl });
  await expect(port.discoverSchedules({ ...job, schedulerNameHint: hinted.name })).resolves.toMatchObject({
    status: 'complete', schedules: [expect.objectContaining({ name: hinted.name })],
  });
  expect(fetchImpl.mock.calls[0][0]).toBe('https://cloudscheduler.googleapis.com/v1/' + hinted.name);
});

test('scopes executions and log filters to the parent and uses terminal conditions first', async () => {
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ executions: [{
      ...execution, reconciling: true, conditions: [{ type: 'Completed', state: 'CONDITION_FAILED', executionReason: 'CANCELLED' }],
      startTime: '2026-01-01T00:00:00Z', completionTime: '2026-01-01T00:00:05Z',
    }], nextPageToken: 'next' }))
    .mockResolvedValueOnce(Response.json(execution))
    .mockResolvedValueOnce(Response.json({ entries: [{ timestamp: '2026-01-01T00:00:00Z', severity: 'CRITICAL', textPayload: 'failure' }] }))
    .mockResolvedValueOnce(Response.json({ ...execution, name: execution.name.replace('jobs/cleanup/', 'jobs/other/') }));
  const port = new GcpJobsAdapter({ getAccessToken: () => 'token', fetchImpl });
  await expect(port.listExecutions(job, { pageSize: 2 })).resolves.toMatchObject({
    executions: [{ name: 'cleanup-one', status: 'cancelled', durationSeconds: 5 }], nextPageToken: 'next',
  });
  const logs = await port.readExecutionLogs(job, 'cleanup-one', {
    startTime: '2026-01-01T00:00:00Z', endTime: '2026-01-01T12:00:00Z', severity: 'errors', limit: 2,
  });
  expect(logs.entries[0]).toMatchObject({ severity: 'ERROR', message: 'failure' });
  const request = JSON.parse(String(fetchImpl.mock.calls[2][1]?.body));
  expect(request.filter).toContain('labels."run.googleapis.com/execution_name"="cleanup-one"');
  expect(request.filter).toContain('resource.labels.project_id="test-project"');
  expect(request.filter).toContain('severity>=ERROR');
  await expect(port.readExecution(job, 'cleanup-one')).rejects.toMatchObject({ code: 'provider_invalid_response' });
});

test('verifies a canonical numeric execution parent through the project-scoped Job lookup', async () => {
  const canonicalParent = path.replace('test-project', '123');
  const numericExecution = { ...execution, name: canonicalParent + '/executions/cleanup-one', job: canonicalParent };
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(numericExecution))
    .mockResolvedValueOnce(Response.json({ name: canonicalParent }))
    .mockResolvedValueOnce(Response.json(numericExecution))
    .mockResolvedValueOnce(Response.json({ name: canonicalParent.replace('123', '456') }));
  const getAccessToken = vi.fn(() => 'token');
  const port = new GcpJobsAdapter({ getAccessToken, fetchImpl });
  await expect(port.readExecution(job, 'cleanup-one')).resolves.toMatchObject({ name: 'cleanup-one' });
  await expect(port.readExecution(job, 'cleanup-one')).rejects.toMatchObject({ code: 'provider_invalid_response' });
  expect(getAccessToken).toHaveBeenCalledWith(job.projectId, expect.any(AbortSignal));
});

test('sends overrides and live cancellation etag and classifies ambiguous writes without retry', async () => {
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(operation))
    .mockResolvedValueOnce(Response.json({ ...execution, reconciling: true }))
    .mockResolvedValueOnce(Response.json(operation))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({ ...execution, conditions: [{ type: 'Completed', state: 'CONDITION_SUCCEEDED' }] }));
  const port = new GcpJobsAdapter({ getAccessToken: () => 'token', fetchImpl });
  const input = parseJobRunRequest({ args: [], containerName: 'task', env: [{ name: 'A', value: ' x ' }], taskCount: 2, timeoutSeconds: 5 });
  await expect(port.runJob(job, input)).resolves.toEqual({ operationName: operation.name });
  expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({
    overrides: { taskCount: 2, timeout: '5s', containerOverrides: [{ name: 'task', clearArgs: true, env: [{ name: 'A', value: ' x ' }] }] },
  });
  await expect(port.cancelExecution(job, 'cleanup-one', 'uid')).resolves.toEqual({ operationName: operation.name });
  expect(JSON.parse(String(fetchImpl.mock.calls[2][1]?.body))).toEqual({ etag: 'etag' });
  await expect(port.runJob(job, input)).rejects.toMatchObject({ code: 'submission_unknown', status: 502 });
  await expect(port.runJob(job, input)).rejects.toMatchObject({ code: 'submission_unknown', status: 502 });
  await expect(port.cancelExecution(job, 'cleanup-one', 'uid')).rejects.toMatchObject({ code: 'execution_not_running' });
  expect(fetchImpl).toHaveBeenCalledTimes(6);
});

test('reports an ambiguous timeout for a submitted run and never resends it', async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(() => new Promise(() => {}));
  const port = new GcpJobsAdapter({ getAccessToken: () => 'token', fetchImpl, requestTimeoutMs: 20 });
  await expect(port.runJob(job, parseJobRunRequest({}))).rejects.toMatchObject({ code: 'submission_unknown', status: 502 });
  expect(fetchImpl).toHaveBeenCalledOnce();
});

test('rejects cancellation when the live Execution omits an etag and never sends a cancel POST', async () => {
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ ...execution, etag: undefined, reconciling: true }))
    .mockResolvedValueOnce(Response.json({ ...execution, etag: '   ', reconciling: true }));
  const port = new GcpJobsAdapter({ getAccessToken: () => 'token', fetchImpl });
  await expect(port.cancelExecution(job, 'cleanup-one', 'uid')).rejects.toMatchObject({ code: 'provider_error', status: 502 });
  await expect(port.cancelExecution(job, 'cleanup-one', 'uid')).rejects.toMatchObject({ code: 'provider_error', status: 502 });
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  expect(fetchImpl.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
});

