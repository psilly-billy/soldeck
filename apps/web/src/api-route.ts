/**
 * The request pipeline of every API route: one wrapper, `apiRoute`, and one error responder,
 * `respond`. A route cannot forget a check, because it has none of its own to remember
 * (tests/api-route-table.test.ts fails for a route that is not wrapped).
 *
 * ## Contract
 *
 * `apiRoute(handler, options?)` returns the function Next.js calls. For every request, in this order:
 *
 * 1. A request id (short, random, safe to show) is created and is available to everything that
 *    runs inside the request: `currentRequestId()`.
 * 2. "This computer": `assertLocalRequest` (503 for a setup that could reach beyond this computer,
 *    403 for a `Host` that is not a loopback name).
 * 3. A request another page started is refused, reads included (403, or the "link this browser"
 *    page for a page view), before any byte of its body is read.
 * 4. "This user": the access key (local-access.ts). 401 `access_link_required` without it. No
 *    route is exempt: the one address that needs no key is answered by the check in front of the
 *    server and has no route file (front-check.ts). The agent address alone asks for an agent key
 *    instead (`options.agentDoor`); every other route refuses a request with an agent key.
 * 5. The address must be readable: a path with a segment that is not valid percent-encoding is
 *    answered 400, the same for every account and before any account is looked at. So the
 *    account-scope guard (project-scope.ts) never has to read a path it cannot decode.
 * 6. The body is read once, up to a limit: 64 KiB, or `options.maxBodyBytes` (at most 1 MiB).
 *    Over the limit: 413, by `Content-Length` when present and by counting the bytes when not,
 *    with `options.tooLargeMessage` when the route gives one.
 *    The handler gets a new `Request` holding the buffered body, so `request.json()`,
 *    `request.text()`, `request.formData()` and `readJsonBody()` all work and none can read more
 *    than the limit. The bytes are kept for the account-scope guard (project-scope.ts), which
 *    therefore sees the body whatever its content type and whether or not the handler read it.
 * 7. The handler runs. What it throws is answered by the known mapper (`authErrorResponse`),
 *    otherwise as an unexpected error (see `respond`).
 * 8. Every answer, the refusals above included, gets the security headers (security-headers.ts),
 *    `X-Request-Id`, and `Cache-Control: no-store` when the handler set none.
 *
 * `respond(run, { failure, failureStatus?, code?, errors?, status? })` runs `run` and answers:
 * - what `run` returns: a `Response` as it is, anything else as JSON (`status`, default 200);
 * - a known error: `authErrorResponse` first (sign-in, hidden project, a body over the limit, ...),
 *   then the module's own `errors(error)` for its domain errors (a `Response`, or null for "not mine");
 * - anything else: ONE line on the server console (`console.error`) with the request id, the
 *   method, the path and the error with its stack, and HTTP 500 `{ error: failure, code?, requestId }`
 *   (`failureStatus` 502 or 503 instead of 500 for a module whose work is asking Google Cloud).
 *   The error's own message and stack never go into the answer.
 * Outside `apiRoute` (a unit test calling a module function) it still logs and still answers a
 * request id.
 *
 * ## Converting a route file
 *
 * Before:
 *
 *     export function POST(request: Request, context: { params: Promise<{ id: string }> }) {
 *       return createThing(request, context);
 *     }
 *     export const GET = listThings;
 *
 * After:
 *
 *     import { apiRoute } from '<path>/api-route';
 *     export const POST = apiRoute((request, context: { params: Promise<{ id: string }> }) => createThing(request, context));
 *     export const GET = apiRoute(request => listThings(request));
 *     // A route that needs a larger body than 64 KiB says so:
 *     export const PUT = apiRoute(request => replaceThing(request), { maxBodyBytes: 512 * 1024 });
 *
 * Every exported handler is wrapped, and a route file exports nothing else but `dynamic` and
 * `runtime`, which stay as they are. Remove the handler's own size counting of the body: reading
 * with `readJsonBody(request)`, `request.json()` or `request.text()` is fine, the body is already
 * limited. `authorizeRequest(request)` stays: it is the Google-account check. A module function
 * that calls `assertLocalRequest` or `assertRequestIsNotCrossSite` itself may keep doing so (unit
 * tests call module functions without the wrapper).
 *
 * ## Converting a module's `respond`
 *
 * Before:
 *
 *     async function respond(run: () => Promise<unknown>) {
 *       try {
 *         return jsonNoStore(await run());
 *       } catch (error) {
 *         const auth = authErrorResponse(error);
 *         if (auth) return auth;
 *         if (error instanceof ThingError) return jsonNoStore({ error: error.message, code: error.code }, { status: error.status });
 *         return jsonNoStore({ error: 'Thing request failed. Try again.', code: 'internal_error' }, { status: 500 });
 *       }
 *     }
 *
 * After (delete the private function, import the shared one):
 *
 *     import { respond } from './api-route';
 *     const answer = (run: () => Promise<unknown>) => respond(run, {
 *       failure: 'Thing request failed. Try again.', code: 'internal_error',
 *       errors: error => error instanceof ThingError
 *         ? jsonNoStore({ error: error.message, code: error.code }, { status: error.status }) : null,
 *     });
 *
 * Keep the module's sentence and its `code`, so pages and tests keep working.
 */
import { inspect } from 'node:util';
import { authErrorResponse, jsonNoStore } from './auth';
import {
  currentRequestContext, DEFAULT_BODY_LIMIT_BYTES, InvalidJsonBody, MAX_BODY_LIMIT_BYTES, newRequestId, readStreamWithLimit,
  RequestBodyTooLarge, requestIdOf, runInRequestContext, type RequestContext,
} from './json-body';
import { checkThisComputerAndUser, localRefusalResponse } from './local-access';
import { hasReadableAddress, MalformedAddressError } from './project-scope';
import { applySecurityHeaders } from './security-headers';

export type ApiHandler<Context> = (request: Request, context: Context) => Response | Promise<Response>;

/**
 * What `apiRoute` returns. A route without path parameters can be called with the request alone
 * (tests do); one whose handler names its `context` needs it.
 */
export type ApiRoute<Context> = (
  request: Request, ...rest: undefined extends Context ? [context?: Context] : [context: Context]
) => Promise<Response>;

export interface ApiRouteOptions {
  /** The most this route's request body may be, in bytes. Default 64 KiB, at most 1 MiB. */
  maxBodyBytes?: number;
  /**
   * The sentence of the 413 answer, for a route whose real limit is one the user knows by another
   * name (a Secret value of 64 KiB). Default: the body size and that it is the most the address takes.
   */
  tooLargeMessage?: string;
  /**
   * True for the agent address only (apps/web/src/app/api/agent/mcp/route.ts): step 4 then asks for
   * a valid agent key and refuses the access key, a browser's headers and any cookie
   * (`agentDoorRefusal`, local-access.ts). Every other route refuses an agent key. The route checks
   * the key again itself. tests/agent-door-routes.test.ts fails when another route says this.
   */
  agentDoor?: true;
}

export { newRequestId, REQUEST_ID_HEADER } from './json-body';

const API_ROUTE_MARK = Symbol.for('soldeck.apiRoute');

/** The id of the request being handled, or undefined outside `apiRoute`. */
export function currentRequestId(): string | undefined {
  return currentRequestContext()?.requestId;
}

/** True for a function made by `apiRoute`. */
export function isApiRoute(value: unknown): boolean {
  return typeof value === 'function' && (value as unknown as Record<symbol, unknown>)[API_ROUTE_MARK] === true;
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

/**
 * The answer for an error nobody foresaw: one console line with the request id and the cause, and
 * HTTP 500 with the module's sentence and the id. The error's own text stays on the server.
 */
export function unexpectedErrorResponse(error: unknown, failure: string, code?: string, status: FailureStatus = 500): Response {
  const context = currentRequestContext();
  const requestId = context?.requestId ?? newRequestId();
  // The path without its query: a query can hold a one-time code.
  const where = context ? `${context.method} ${pathOf(context.url)}` : 'outside a request';
  console.error(`Request ${requestId} failed (${where}): ${inspect(error, { depth: 4, breakLength: Infinity })}`);
  return jsonNoStore({ error: failure, ...(code ? { code } : {}), requestId }, { status });
}

/** The statuses an unforeseen failure may be answered with. */
export type FailureStatus = 500 | 502 | 503;

export interface RespondOptions {
  /** The sentence the user reads when something unforeseen went wrong. */
  failure: string;
  /**
   * Status of that answer. Default 500. A module whose work is asking Google Cloud says 502 or 503,
   * because there the unforeseen failure is nearly always Google not answering.
   */
  failureStatus?: FailureStatus;
  /** The `code` of that answer, for a module whose 500 answer has one. */
  code?: string;
  /** The module's own errors: a `Response` for one it knows, null or undefined otherwise. */
  errors?: (error: unknown) => Response | null | undefined;
  /** Status of the answer when `run` returns a value instead of a `Response`. Default 200. */
  status?: number;
}

function invalidJsonBodyResponse(error: unknown): Response | null {
  return error instanceof InvalidJsonBody ? jsonNoStore({ error: error.message }, { status: error.status }) : null;
}

const UNREADABLE_ADDRESS = 'The address of this request is not valid.';

/** A path with a segment that cannot be decoded: 400, whoever asks. */
function unreadableAddressResponse(error?: unknown): Response | null {
  return error === undefined || error instanceof MalformedAddressError ? jsonNoStore({ error: UNREADABLE_ADDRESS }, { status: 400 }) : null;
}

/** The one error responder of the API modules. See the contract at the top of this file. */
export async function respond(run: () => unknown, options: RespondOptions): Promise<Response> {
  try {
    const value = await run();
    if (value instanceof Response) return value;
    return jsonNoStore(value, options.status ? { status: options.status } : undefined);
  } catch (error) {
    return unreadableAddressResponse(error) ?? authErrorResponse(error) ?? invalidJsonBodyResponse(error) ?? options.errors?.(error)
      ?? unexpectedErrorResponse(error, options.failure, options.code, options.failureStatus);
  }
}

class UnreadableBody extends Error {}

/** Reads the body once, up to `limit`. Answers the request to hand to the handler, and the bytes. */
async function bufferBody(request: Request, limit: number, tooLargeMessage?: string): Promise<{ request: Request; bytes: Uint8Array<ArrayBuffer> }> {
  const tooLarge = () => new RequestBodyTooLarge(limit, tooLargeMessage);
  if (Number(request.headers.get('content-length')) > limit) throw tooLarge();
  if (!request.body) return { request, bytes: new Uint8Array() };
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = await readStreamWithLimit(request.body, limit, tooLarge);
  } catch (error) {
    if (error instanceof RequestBodyTooLarge) throw error;
    throw new UnreadableBody();
  }
  return {
    request: new Request(request.url, { method: request.method, headers: request.headers, body: bytes, signal: request.signal }),
    bytes,
  };
}

/** The security headers, the request id and `no-store` on an answer about to go out. */
function finish(response: Response, requestId: string): Response {
  let out = response;
  try {
    out.headers.set('X-Request-Id', requestId);
  } catch {
    // Headers that cannot be changed (a `Response.redirect`): the same answer with headers that can.
    out = new Response(response.body, { status: response.status, statusText: response.statusText, headers: new Headers(response.headers) });
    out.headers.set('X-Request-Id', requestId);
  }
  applySecurityHeaders(out.headers, 'api');
  if (!out.headers.has('Cache-Control')) out.headers.set('Cache-Control', 'no-store');
  return out;
}

const UNEXPECTED = 'Soldeck could not answer this request. Try again.';

/** Wraps a route handler in the request pipeline. See the contract at the top of this file. */
export function apiRoute<Context = unknown>(
  handler: ApiHandler<Context>, options: ApiRouteOptions = {},
): ApiRoute<Context> {
  const limit = options.maxBodyBytes ?? DEFAULT_BODY_LIMIT_BYTES;
  if (!Number.isInteger(limit) || limit < 0 || limit > MAX_BODY_LIMIT_BYTES) {
    throw new Error(`maxBodyBytes must be a whole number of bytes, at most ${MAX_BODY_LIMIT_BYTES}.`);
  }

  async function pipeline(request: Request, context: Context, state: RequestContext): Promise<Response> {
    // Steps 2 to 4, one function. It takes no word from the request about which address needs no key.
    const refusal = checkThisComputerAndUser(request, process.env, { agentDoor: options.agentDoor === true });
    if (refusal) return localRefusalResponse(request, refusal);
    if (!hasReadableAddress(request.url)) return unreadableAddressResponse()!;
    const body = await bufferBody(request, limit, options.tooLargeMessage);
    state.body = body.bytes;
    const response = await handler(body.request, context);
    if (!(response instanceof Response)) throw new Error('The route handler did not return a Response.');
    return response;
  }

  const route = (request: Request, context?: Context): Promise<Response> => {
    const state: RequestContext = {
      requestId: requestIdOf(request),
      method: request.method.toUpperCase(),
      url: request.url,
      body: new Uint8Array(),
      contentType: request.headers.get('content-type'),
    };
    return runInRequestContext(state, async () => {
      let response: Response;
      try {
        response = await pipeline(request, context as Context, state);
      } catch (error) {
        response = unreadableAddressResponse(error)
          ?? authErrorResponse(error)
          ?? invalidJsonBodyResponse(error)
          ?? (error instanceof UnreadableBody ? jsonNoStore({ error: 'The request body could not be read.' }, { status: 400 }) : null)
          ?? unexpectedErrorResponse(error, UNEXPECTED);
      }
      return finish(response, state.requestId);
    });
  };
  Object.defineProperty(route, API_ROUTE_MARK, { value: true });
  return route as ApiRoute<Context>;
}
