import type { ActorContext } from '../../../packages/core/src/actor';
import { BillingError, type BillingApiError } from '../../../packages/core/src/billing';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { JsonBodyTooLarge, readJsonBody } from './json-body';
import { getBillingRuntime } from './runtime';

type Context = { params: Promise<{ id: string }> };
type GetBilling = (actor: ActorContext) => ReturnType<typeof getBillingRuntime>;

async function withAuthCode(response: Response): Promise<Response> {
  if (response.status !== 401 && response.status !== 403 && response.status !== 503) return response;
  const body = await response.clone().json() as { error: string; code?: string };
  if (body.code) return response;
  const code = response.status === 401 ? 'authentication_required' : response.status === 403 ? 'forbidden' : 'auth_unavailable';
  return jsonNoStore({ ...body, code: code as BillingApiError['code'] } satisfies BillingApiError, { status: response.status, headers: response.headers });
}

const answer = async (run: () => Promise<unknown>) => withAuthCode(await respond(run, {
  failure: 'Billing request failed. Try again.',
  code: 'internal_error',
  errors: error => error instanceof BillingError
    ? jsonNoStore({
      error: error.message, code: error.code, guidance: error.guidance, retryAfterSeconds: error.retryAfterSeconds,
    } satisfies BillingApiError, {
      status: error.status,
      headers: error.retryAfterSeconds === undefined ? undefined : { 'Retry-After': String(error.retryAfterSeconds) },
    })
    : null,
}));

async function parseBody(request: Request): Promise<unknown> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new BillingError('invalid_request', 'Send an application/json request body.', 415);
  }
  try {
    return await readJsonBody(request);
  } catch (error) {
    if (error instanceof JsonBodyTooLarge) throw new BillingError('invalid_request', error.message, 413);
    throw new BillingError('invalid_request', 'Invalid JSON body.', 400);
  }
}

export function billingRoute(getBilling: GetBilling = getBillingRuntime) {
  /** A budget change: the body is checked by the store once the project is found (its ID names the default budget). */
  function changeBudget(action: 'createBudget' | 'updateBudget' | 'deleteBudget', status = 200) {
    return (request: Request, { params }: Context) => answer(async () => {
      const actor = await authorizeRequest(request);
      const body = await parseBody(request);
      const result = await (await getBilling(actor))[action]((await params).id, body);
      return jsonNoStore(result, { status });
    });
  }

  return {
    createBudget: changeBudget('createBudget', 201),
    updateBudget: changeBudget('updateBudget'),
    deleteBudget: changeBudget('deleteBudget'),
    detail(request: Request, { params }: Context) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        return (await getBilling(actor)).get((await params).id);
      });
    },
    refresh(request: Request, { params }: Context) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        return (await getBilling(actor)).refresh((await params).id);
      });
    },
  };
}
