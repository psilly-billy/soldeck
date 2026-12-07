import type { ActorContext } from '../../../packages/core/src/actor';
import { StateLocationRequestError } from '../../../packages/core/src/state-location';
import { authErrorResponse, authorizeRequest, jsonNoStore } from './auth';
import { getStateLocationsRuntime } from './runtime';

type Context = { params: Promise<{ id: string }> };
type GetStateLocations = (actor: ActorContext) => ReturnType<typeof getStateLocationsRuntime>;

async function respond(run: () => Promise<unknown>, status = 200) {
  try {
    return jsonNoStore(await run(), { status });
  } catch (error) {
    const auth = authErrorResponse(error);
    if (auth) return auth;
    if (error instanceof StateLocationRequestError) {
      return jsonNoStore({ error: error.message, code: error.code }, { status: error.status });
    }
    return jsonNoStore({ error: 'State location request failed. Try again.', code: 'internal_error' }, { status: 500 });
  }
}

/** GET shows where a project's OpenTofu state lives; POST .../move is "Move state to this project". */
export function stateLocationRoute(get: GetStateLocations = getStateLocationsRuntime) {
  return {
    detail(request: Request, { params }: Context) {
      return respond(async () => {
        const actor = await authorizeRequest(request);
        return (await get(actor)).get((await params).id);
      });
    },
    move(request: Request, { params }: Context) {
      return respond(async () => {
        const actor = await authorizeRequest(request);
        if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
          throw new StateLocationRequestError('unsupported_media_type', 'Send an application/json request body.', 415);
        }
        let body: unknown;
        try {
          body = await request.json();
        } catch {
          throw new StateLocationRequestError('invalid_request', 'Invalid JSON body.', 400);
        }
        return (await get(actor)).requestMove((await params).id, body);
      }, 202);
    },
  };
}
