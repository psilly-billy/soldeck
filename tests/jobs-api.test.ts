import { afterEach, expect, test, vi } from 'vitest';
import { createMemoryGoogleSessionStore, setGoogleSessionDependencies } from '../apps/web/src/google-session';
import { jobDetailHandler, jobRunHandler, jobScheduleHandler, type JobsService } from '../apps/web/src/jobs-api';
import { JobError } from '../packages/core/src/jobs';
import { FakeAccountAccessAdapter } from '../packages/core/src/fakes/gcp-permissions';

const params = { origin: 'managed', id: 'resource-id' };
const url = 'http://localhost/api/jobs/managed/resource-id';
const post = (body: string, headers: HeadersInit = { 'content-type': 'application/json' }) =>
  new Request(url, { method: 'POST', headers, body });
const service = (overrides: Partial<JobsService>) => async () => overrides as JobsService;
afterEach(() => setGoogleSessionDependencies(null));

test('returns the mutation status, no-store, and standardized errors', async () => {
  const run = vi.fn<JobsService['run']>().mockResolvedValue({ correlationId: 'cid', submission: { operationName: 'op' } });
  const requestId = 'c41abe26-b79f-4e16-a4cc-b99917c77c64';
  const response = await jobRunHandler(post(JSON.stringify({ args: [], requestId })), params, service({ run }));
  expect(response.status).toBe(202);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual({ correlationId: 'cid', submission: { operationName: 'op' } });
  expect(run).toHaveBeenCalledWith('managed', params.id, { args: [], requestId });
  run.mockRejectedValueOnce(new JobError('submission_unknown', 'Unknown.', 503, 'cid'));
  const failed = await jobRunHandler(post('{}'), params, service({ run }));
  expect(failed.status).toBe(503);
  expect(await failed.json()).toEqual({ error: 'Unknown.', code: 'submission_unknown', correlationId: 'cid' });

  const schedule = vi.fn<JobsService['schedule']>().mockRejectedValue(new JobError('invalid_request', 'Invalid.', 400));
  expect((await jobScheduleHandler(post('{}'), params, service({ schedule }))).status).toBe(400);
  expect(schedule).toHaveBeenCalledOnce();
});

test('rejects invalid media, oversized UTF-8 bytes, malformed JSON, and invalid origin before DB access', async () => {
  const unavailable = vi.fn(async () => { throw new Error('must not initialize'); });
  const cases = [
    [post('{}', { 'content-type': 'text/plain' }), 415, 'unsupported_media_type'],
    [post('"' + 'é'.repeat(32768) + '"'), 413, 'request_too_large'],
    [post('{}', { 'content-type': 'application/json', 'content-length': '65537' }), 413, 'request_too_large'],
    [post('{'), 400, 'invalid_request'],
  ] as const;
  for (const [request, status, code] of cases) {
    const response = await jobRunHandler(request, params, unavailable);
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ code });
  }
  expect((await jobDetailHandler(new Request(url), { ...params, origin: 'invalid' }, unavailable)).status).toBe(404);
  expect(unavailable).not.toHaveBeenCalled();
});

test('refuses a signed-out caller and a mutation sent from another site', async () => {
  const get = vi.fn(async () => { throw new Error('must not initialize'); });
  const crossOrigin = await jobRunHandler(post('{}', {
    'content-type': 'application/json', origin: 'https://other.example',
  }), params, get);
  expect(crossOrigin.status).toBe(403);
  expect(await crossOrigin.json()).toMatchObject({ code: 'forbidden' });
  setGoogleSessionDependencies({ store: createMemoryGoogleSessionStore(null), accounts: new FakeAccountAccessAdapter() });
  const signedOut = await jobDetailHandler(new Request(url), params, get);
  expect(signedOut.status).toBe(401);
  expect(await signedOut.json()).toMatchObject({ code: 'sign_in_required' });
  expect(get).not.toHaveBeenCalled();
});

