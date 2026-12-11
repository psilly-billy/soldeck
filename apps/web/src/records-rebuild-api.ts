import type { ActorContext } from '../../../packages/core/src/actor';
import { recordsRebuild, RecordsRebuildRequestError } from '../../../packages/db/src/records-rebuild';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { requestJson } from './json-body';
import { getRuntime } from './runtime';

type Context = { params: Promise<{ id: string }> };
type Service = ReturnType<typeof recordsRebuild>;
type GetService = (actor: ActorContext) => Promise<Service>;

async function runtimeService(actor: ActorContext): Promise<Service> {
  const { pool, boss } = await getRuntime();
  return recordsRebuild(pool, boss, actor);
}

const answer = (run: () => Promise<unknown>, status = 200) => respond(run, {
  failure: 'The records request failed. Try again.',
  code: 'internal_error',
  status,
  errors: error => error instanceof RecordsRebuildRequestError
    ? jsonNoStore({ error: error.message, code: error.code }, { status: error.status })
    : null,
});

async function jsonBody(request: Request): Promise<unknown> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new RecordsRebuildRequestError('Send an application/json request body.', 400, 'unsupported_media_type');
  }
  try {
    return await requestJson(request);
  } catch {
    throw new RecordsRebuildRequestError('Invalid JSON body.', 400, 'invalid_request');
  }
}

function jobParam(request: Request): string {
  return new URL(request.url).searchParams.get('job')?.trim() ?? '';
}

/**
 * "Records from another install" on a project's Settings → Connection:
 * - `POST /api/cloud-targets/{id}/records-copies` queues a read of the project's records buckets (202 `{ jobId }`);
 *   `GET ...?job=<id>` answers `{ status: 'running' }` until the worker has the list.
 * - `POST /api/cloud-targets/{id}/records-copies/rebuild` with `{ bucket, key, generation }` queues
 *   "Rebuild this environment here" (202 `{ jobId }`); `GET ...?job=<id>` answers its outcome.
 * A project the account cannot reach is answered 404, like one that does not exist.
 */
export function recordsRebuildRoute(get: GetService = runtimeService) {
  return {
    requestList(request: Request, { params }: Context) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        await jsonBody(request);
        return (await get(actor)).requestList((await params).id);
      }, 202);
    },
    readList(request: Request, { params }: Context) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        return (await get(actor)).readJob((await params).id, 'list', jobParam(request));
      });
    },
    requestRebuild(request: Request, { params }: Context) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        const body = await jsonBody(request);
        return (await get(actor)).requestRebuild((await params).id, body);
      }, 202);
    },
    readRebuild(request: Request, { params }: Context) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        return (await get(actor)).readJob((await params).id, 'rebuild', jobParam(request));
      });
    },
  };
}
