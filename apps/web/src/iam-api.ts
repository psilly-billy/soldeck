import { IamError, type IamApiError } from '../../../packages/core/src/iam';
import { authErrorResponse, authorizeRequest, jsonNoStore } from './auth';
import { getIamRuntime } from './runtime';

type Context = { params: Promise<{ id: string }> };
type AccountContext = { params: Promise<{ id: string; email: string }> };

async function respond(run: () => Promise<unknown>, status = 200) {
  try {
    return jsonNoStore(await run(), { status });
  } catch (error) {
    const auth = authErrorResponse(error);
    if (auth) {
      // Something in a project the account cannot reach: the same answer on every route.
      if (auth.status === 404) return auth;
      const body: { error: string; code?: string } = await auth.json();
      // Keep a specific code from the shared mapper (sign_in_required, confirmation_required, install_conflict).
      const code = body.code ?? (auth.status === 401 ? 'authentication_required' : auth.status === 403 ? 'forbidden' : 'auth_unavailable');
      return jsonNoStore({ ...body, code } satisfies IamApiError, { status: auth.status, headers: auth.headers });
    }
    if (error instanceof IamError) {
      const { retryAfterSeconds, correlationId } = error.details;
      return jsonNoStore({ error: error.message, code: error.code, retryAfterSeconds, correlationId } satisfies IamApiError, {
        status: error.status,
        headers: retryAfterSeconds === undefined ? undefined : { 'Retry-After': String(retryAfterSeconds) },
      });
    }
    // Log only the error itself: never the request body or credentials.
    console.error('IAM request failed with an unexpected error.',
      error instanceof Error ? { message: error.message, stack: error.stack } : { error: String(error) });
    return jsonNoStore({ error: 'IAM request failed.', code: 'internal_error' } satisfies IamApiError, { status: 500 });
  }
}

async function jsonInput(request: Request): Promise<unknown> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new IamError('unsupported_media_type', 'Send an application/json request body.', 415);
  }
  try {
    return await request.json();
  } catch {
    throw new IamError('invalid_request', 'Invalid JSON body.');
  }
}

export function iamRoute(getIam = getIamRuntime) {
  return {
    detail(request: Request, { params }: Context) {
      return respond(async () => {
        const actor = await authorizeRequest(request);
        return (await getIam(actor)).get((await params).id);
      });
    },
    check(request: Request, { params }: Context) {
      return respond(async () => {
        const actor = await authorizeRequest(request);
        return (await getIam(actor)).check((await params).id);
      });
    },
    // The IAM service validates each body and reads `confirmOverrides` from it.
    mutateBinding(request: Request, { params }: Context) {
      return respond(async () => {
        const actor = await authorizeRequest(request);
        const input = await jsonInput(request);
        return (await getIam(actor)).mutateBinding((await params).id, input);
      });
    },
    mutateMemberAccess(request: Request, { params }: Context) {
      return respond(async () => {
        const actor = await authorizeRequest(request);
        const input = await jsonInput(request);
        return (await getIam(actor)).mutateMemberAccess((await params).id, input);
      });
    },
    createServiceAccount(request: Request, { params }: Context) {
      return respond(async () => {
        const actor = await authorizeRequest(request);
        const input = await jsonInput(request);
        return (await getIam(actor)).createServiceAccount((await params).id, input);
      }, 201);
    },
    setServiceAccountState(request: Request, { params }: AccountContext) {
      return respond(async () => {
        const actor = await authorizeRequest(request);
        const { id, email } = await params;
        const input = await jsonInput(request);
        return (await getIam(actor)).setServiceAccountState(id, email, input);
      });
    },
  };
}
