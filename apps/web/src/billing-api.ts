import type { ActorContext } from '../../../packages/core/src/actor';
import { BillingError, parseBillingExportConfigInput, type BillingApiError } from '../../../packages/core/src/billing';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { requestJson } from './json-body';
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

async function configInput(request: Request) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new BillingError('unsupported_media_type', 'Send an application/json request body.', 415);
  }
  let body: unknown;
  try {
    body = await requestJson(request);
  } catch {
    throw new BillingError('invalid_request', 'Invalid JSON body.');
  }
  return parseBillingExportConfigInput(body);
}

export function billingRoute(getBilling: GetBilling = getBillingRuntime) {
  return {
    detail(request: Request, { params }: Context) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        return (await getBilling(actor)).get((await params).id);
      });
    },
    saveConfig(request: Request, { params }: Context) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        const input = await configInput(request);
        return (await getBilling(actor)).saveConfig((await params).id, input);
      });
    },
    clearConfig(request: Request, { params }: Context) {
      return answer(async () => {
        const actor = await authorizeRequest(request);
        return (await getBilling(actor)).clearConfig((await params).id);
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
