import type { ActorContext } from '../../../packages/core/src/actor';
import { JobError, type JobErrorResponse, type JobOrigin } from '../../../packages/core/src/jobs';
import { authErrorResponse, authorizeRequest, jsonNoStore } from './auth';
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

async function respond(request: Request, params: JobRoute, get: GetJobsService,
  mutationStatus: 200 | 202 | undefined,
  run: (service: JobsService, origin: JobOrigin, body: unknown) => Promise<unknown>) {
  try {
    const actor = await authorizeRequest(request);
    const { origin } = params;
    if (origin !== 'managed' && origin !== 'external') throw new JobError('not_found', 'Job was not found.', 404);
    const body = mutationStatus ? await readBody(request) : undefined;
    return jsonNoStore(await run(await get(actor), origin, body), { status: mutationStatus ?? 200 });
  } catch (error) {
    const auth = authErrorResponse(error);
    if (auth) {
      // Something in a project the account cannot reach: the same answer on every route.
      if (auth.status === 404) return auth;
      const body = await auth.json() as { error: string; code?: string };
      // Keep a specific code from the shared mapper (sign_in_required, confirmation_required, install_conflict).
      const code = body.code ?? (auth.status === 401 ? 'unauthenticated' : auth.status === 403 ? 'forbidden' : 'auth_unavailable');
      return jsonNoStore({ ...body, code } satisfies JobErrorResponse, { status: auth.status, headers: auth.headers });
    }
    const failure = error instanceof JobError ? error : new JobError('internal_error', 'The Job request failed.', 500);
    return jsonNoStore({
      error: failure.message, code: failure.code, correlationId: failure.correlationId,
    } satisfies JobErrorResponse, { status: failure.status });
  }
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

