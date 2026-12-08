import type { ActorContext } from '../../../packages/core/src/actor';
import { JobError, type JobErrorResponse, type JobOrigin } from '../../../packages/core/src/jobs';
import { respond as apiRespond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { getJobsRuntime } from './runtime';

export type JobsService = Awaited<ReturnType<typeof getJobsRuntime>>;
export type GetJobsService = (actor: ActorContext) => Promise<JobsService>;

type JobRoute = { origin: string; id: string };
type JobExecutionRoute = JobRoute & { executionName: string };
const bodyLimit = 64 * 1024;

async function readBody(request: Request): Promise<unknown> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new JobError('unsupported_media_type', 'Send an application/json request body.', 415);
  }
  const tooLarge = () => new JobError('request_too_large', 'The request body exceeds 64 KiB.', 413);
  if (Number(request.headers.get('content-length')) > bodyLimit) throw tooLarge();
  const reader = request.body?.getReader();
  const bytes = new Uint8Array(bodyLimit);
  let length = 0;
  try {
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (length + value.byteLength > bodyLimit) {
          void reader.cancel().catch(() => undefined);
          throw tooLarge();
        }
        bytes.set(value, length);
        length += value.byteLength;
      }
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
  } catch (error) {
    if (error instanceof JobError) throw error;
    throw new JobError('invalid_request', 'Provide a valid JSON body.', 400);
  } finally {
    reader?.releaseLock();
  }
}

async function normalizeAuthResponse(response: Response): Promise<Response> {
  if (response.status !== 401 && response.status !== 403 && response.status !== 503) return response;
  const body = await response.clone().json().catch(() => null) as { error?: unknown; code?: string } | null;
  if (!body || typeof body.error !== 'string' || body.code !== undefined) return response;
  // Keep a specific code from the shared mapper (sign_in_required, confirmation_required, install_conflict).
  const code = response.status === 401 ? 'unauthenticated' : response.status === 403 ? 'forbidden' : 'auth_unavailable';
  return jsonNoStore({ ...body, error: body.error, code } satisfies JobErrorResponse, { status: response.status, headers: response.headers });
}

async function respond(request: Request, params: JobRoute, get: GetJobsService,
  mutationStatus: 200 | 202 | undefined,
  run: (service: JobsService, origin: JobOrigin, body: unknown) => Promise<unknown>) {
  const response = await apiRespond(async () => {
    const actor = await authorizeRequest(request);
    const { origin } = params;
    if (origin !== 'managed' && origin !== 'external') throw new JobError('not_found', 'Job was not found.', 404);
    const body = mutationStatus ? await readBody(request) : undefined;
    return run(await get(actor), origin, body);
  }, {
    failure: 'The Job request failed.',
    code: 'internal_error',
    status: mutationStatus ?? 200,
    errors: error => error instanceof JobError
      ? jsonNoStore({
          error: error.message, code: error.code, correlationId: error.correlationId,
        } satisfies JobErrorResponse, { status: error.status })
      : null,
  });
  return normalizeAuthResponse(response);
}

export function jobDetailHandler(request: Request, params: JobRoute, get = getJobsRuntime) {
  return respond(request, params, get, undefined, (service, origin) => service.detail(origin, params.id));
}

export function jobObserveHandler(request: Request, params: JobRoute, get = getJobsRuntime) {
  return respond(request, params, get, undefined, (service, origin) => service.observe(origin, params.id));
}

export function jobExecutionsHandler(request: Request, params: JobRoute, get = getJobsRuntime) {
  return respond(request, params, get, undefined, (service, origin) =>
    service.executions(origin, params.id, new URL(request.url).searchParams));
}

export function jobLogsHandler(request: Request, params: JobExecutionRoute, get = getJobsRuntime) {
  return respond(request, params, get, undefined, (service, origin) =>
    service.logs(origin, params.id, params.executionName, new URL(request.url).searchParams));
}

export function jobRunHandler(request: Request, params: JobRoute, get = getJobsRuntime) {
  return respond(request, params, get, 202, (service, origin, body) => service.run(origin, params.id, body));
}

export function jobCancelHandler(request: Request, params: JobExecutionRoute, get = getJobsRuntime) {
  return respond(request, params, get, 202, (service, origin, body) => service.cancel(origin, params.id, params.executionName, body));
}

export function jobScheduleHandler(request: Request, params: JobRoute, get = getJobsRuntime) {
  return respond(request, params, get, 200, (service, origin, body) => service.schedule(origin, params.id, body));
}

