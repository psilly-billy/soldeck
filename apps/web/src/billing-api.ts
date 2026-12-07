import type { ActorContext } from '../../../packages/core/src/actor';
import { BillingError, parseBillingExportConfigInput, type BillingApiError } from '../../../packages/core/src/billing';
import { authErrorResponse, authorizeRequest, jsonNoStore } from './auth';
import { getBillingRuntime } from './runtime';

type Context = { params: Promise<{ id: string }> };
type GetBilling = (actor: ActorContext) => ReturnType<typeof getBillingRuntime>;

async function respond(run: () => Promise<unknown>) {
  try {
    return jsonNoStore(await run());
  } catch (error) {
    const auth = authErrorResponse(error);
    if (auth) {
      // Something in a project the account cannot reach: the same answer on every route.
      if (auth.status === 404) return auth;
      const body: { error: string; code?: string } = await auth.json();
      // Keep a specific code from the shared mapper (sign_in_required, confirmation_required, install_conflict).
      const code = body.code ?? (auth.status === 401 ? 'authentication_required' : auth.status === 403 ? 'forbidden' : 'auth_unavailable');
      return jsonNoStore({ ...body, code: code as BillingApiError['code'] } satisfies BillingApiError, { status: auth.status, headers: auth.headers });
    }
    if (error instanceof BillingError) {
      return jsonNoStore({
        error: error.message, code: error.code, guidance: error.guidance, retryAfterSeconds: error.retryAfterSeconds,
      } satisfies BillingApiError, {
        status: error.status,
        headers: error.retryAfterSeconds === undefined ? undefined : { 'Retry-After': String(error.retryAfterSeconds) },
      });
    }
    return jsonNoStore({ error: 'Billing request failed. Try again.', code: 'internal_error' } satisfies BillingApiError, { status: 500 });
  }
}

async function configInput(request: Request) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new BillingError('unsupported_media_type', 'Send an application/json request body.', 415);
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new BillingError('invalid_request', 'Invalid JSON body.');
  }
  return parseBillingExportConfigInput(body);
}

export function billingRoute(getBilling: GetBilling = getBillingRuntime) {
  return {
    detail(request: Request, { params }: Context) {
      return respond(async () => {
        const actor = await authorizeRequest(request);
        return (await getBilling(actor)).get((await params).id);
      });
    },
    saveConfig(request: Request, { params }: Context) {
      return respond(async () => {
        const actor = await authorizeRequest(request);
        const input = await configInput(request);
        return (await getBilling(actor)).saveConfig((await params).id, input);
      });
    },
    clearConfig(request: Request, { params }: Context) {
      return respond(async () => {
        const actor = await authorizeRequest(request);
        return (await getBilling(actor)).clearConfig((await params).id);
      });
    },
    refresh(request: Request, { params }: Context) {
      return respond(async () => {
        const actor = await authorizeRequest(request);
        return (await getBilling(actor)).refresh((await params).id);
      });
    },
  };
}
