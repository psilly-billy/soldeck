import type { ActorContext } from '../../../packages/core/src/actor';
import { StateLocationRequestError } from '../../../packages/core/src/state-location';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { requestJson } from './json-body';
import { getStateLocationsRuntime } from './runtime';

type Context = { params: Promise<{ id: string }> };
type GetStateLocations = (actor: ActorContext) => ReturnType<typeof getStateLocationsRuntime>;

const answer = (run: () => Promise<unknown>, status = 200) => respond(run, {
  failure: 'State location request failed. Try again.',
  code: 'internal_error',
  status,
  errors: error => error instanceof StateLocationRequestError
    ? jsonNoStore({ error: error.message, code: error.code }, { status: error.status })
    : null,
});

/** GET shows where a project's OpenTofu state lives; POST .../move is "Move state to this project". */
export function stateLocationRoute(get: GetStateLocations = getStateLocationsRuntime) {
  return {
    detail(request: Request, { params }: Context) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        return (await get(actor)).get((await params).id);
      });
    },
    move(request: Request, { params }: Context) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
          throw new StateLocationRequestError('unsupported_media_type', 'Send an application/json request body.', 415);
        }
        let body: unknown;
        try {
          body = await requestJson(request);
        } catch {
          throw new StateLocationRequestError('invalid_request', 'Invalid JSON body.', 400);
        }
        return (await get(actor)).requestMove((await params).id, body);
      }, 202);
    },
  };
}
