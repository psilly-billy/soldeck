import { IamError, type IamApiError } from '../../../packages/core/src/iam';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { requestJson } from './json-body';
import { getIamRuntime } from './runtime';

type Context = { params: Promise<{ id: string }> };
type AccountContext = { params: Promise<{ id: string; email: string }> };

async function withAuthCode(response: Response): Promise<Response> {
  if (response.status !== 401 && response.status !== 403 && response.status !== 503) return response;
  const body = await response.clone().json() as { error: string; code?: string };
  if (body.code) return response;
  const code = response.status === 401 ? 'authentication_required' : response.status === 403 ? 'forbidden' : 'auth_unavailable';
  return jsonNoStore({ ...body, code } satisfies IamApiError, { status: response.status, headers: response.headers });
}

const answer = async (run: () => Promise<unknown>, status = 200) => withAuthCode(await respond(run, {
  failure: 'IAM request failed.',
  code: 'internal_error',
  status,
  errors: error => {
    if (error instanceof IamError) {
      const { retryAfterSeconds, correlationId, problems, expected } = error.details;
      return jsonNoStore({ error: error.message, code: error.code, retryAfterSeconds, correlationId, problems, expected } satisfies IamApiError, {
        status: error.status,
        headers: retryAfterSeconds === undefined ? undefined : { 'Retry-After': String(retryAfterSeconds) },
      });
    }
    return null;
  },
}));

async function jsonInput(request: Request): Promise<unknown> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new IamError('unsupported_media_type', 'Send an application/json request body.', 415);
  }
  try {
    return await requestJson(request);
  } catch {
    throw new IamError('invalid_request', 'Invalid JSON body.');
  }
}

export function iamRoute(getIam = getIamRuntime) {
  return {
    detail(request: Request, { params }: Context) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        return (await getIam(actor)).get((await params).id);
      });
    },
    check(request: Request, { params }: Context) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        return (await getIam(actor)).check((await params).id);
      });
    },
    // The IAM service validates each body and reads `confirmOverrides` from it.
    mutateBinding(request: Request, { params }: Context) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        const input = await jsonInput(request);
        return (await getIam(actor)).mutateBinding((await params).id, input);
      });
    },
    mutateMemberAccess(request: Request, { params }: Context) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        const input = await jsonInput(request);
        return (await getIam(actor)).mutateMemberAccess((await params).id, input);
      });
    },
    createServiceAccount(request: Request, { params }: Context) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        const input = await jsonInput(request);
        return (await getIam(actor)).createServiceAccount((await params).id, input);
      }, 201);
    },
    setServiceAccountState(request: Request, { params }: AccountContext) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        const { id, email } = await params;
        const input = await jsonInput(request);
        return (await getIam(actor)).setServiceAccountState(id, email, input);
      });
    },
  };
}
