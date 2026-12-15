import { GCP_PERMISSION_DENIED_CODE, type GcpPermissionDeniedBody } from '../../../packages/core/src/gcp-permissions';
import { isSignInRequiredError } from '@soldeck/gcp/gcp-user-credentials';
import { jsonNoStore } from './auth';
import { currentRequestContext, newRequestId } from './json-body';

/** "Permission 'x.y.z' denied" / "doesn't have x.y.z" in a message already explained by packages/gcp/src/gcp-denied.ts. */
function permissionIn(message: string): string | undefined {
  return /(?:doesn't have |Permission ')([a-z][a-zA-Z]*\.[a-zA-Z]+\.[a-zA-Z]+)/.exec(message)?.[1];
}

/**
 * Answers a Google refusal as the API contract says (API.md §4): a 403 from Google becomes
 * `403 { error: <Google's reason in plain words>, code: 'gcp_permission_denied', permission? }`,
 * an expired or missing Google sign-in becomes `401 sign_in_required`. Anything else: null.
 * Matches on the error's shape, not its class, so errors crossing module copies still match.
 */
export function gcpRefusalResponse(error: unknown, project?: string): Response | null {
  if (isSignInRequiredError(error)) {
    return jsonNoStore({ error: (error as Error).message, code: 'sign_in_required' }, { status: 401 });
  }
  if (!(error instanceof Error) || error.name !== 'GcpApiError') return null;
  const status = (error as { status?: unknown }).status;
  if (status !== 403) return null;
  const permission = permissionIn(error.message);
  const body: GcpPermissionDeniedBody = {
    error: error.message, code: GCP_PERMISSION_DENIED_CODE,
    ...(permission && { permission }), ...(project && { project }),
  };
  return jsonNoStore(body, { status: 403 });
}

/**
 * Any error from Google, answered with Google's reason: a permission, an API that is off or an
 * expired sign-in as `gcpRefusalResponse` answers them; a used-up quota as
 * `429 { code: 'gcp_rate_limited' }` with the next step; anything else from Google as
 * `502 { error, requestId }`. That last kind is unexpected, so it is also written as one line on the
 * server console with the request id, Google's status, the address asked (without its query) and
 * Google's reason, as `unexpectedErrorResponse` (api-route.ts) does for other failures. Google's
 * reason holds no secret value: the adapters remove the value from it (gcp-token-provider.ts).
 * Not from Google: null, for the route's own handling.
 */
export function googleErrorResponse(error: unknown, project?: string): Response | null {
  const refused = gcpRefusalResponse(error, project);
  if (refused) return refused;
  if (!(error instanceof Error) || (error.name !== 'GcpApiError' && error.name !== 'GcpCredentialsError')) return null;
  if ((error as { status?: unknown }).status === 429) {
    return jsonNoStore({ error: `${error.message} Wait a minute, then try again.`, code: 'gcp_rate_limited' }, { status: 429 });
  }
  const context = currentRequestContext();
  const requestId = context?.requestId ?? newRequestId();
  const status = (error as { status?: unknown }).status;
  const where = context ? `${context.method} ${pathOf(context.url)}` : 'outside a request';
  const asked = (error as { endpoint?: unknown }).endpoint;
  console.error(`Request ${requestId} (${where}): Google answered ${typeof status === 'number' ? status : 'with an error'}`
    + `${typeof asked === 'string' ? ` for ${withoutQuery(asked)}` : ''}: ${error.message}`);
  return jsonNoStore({ error: error.message, requestId }, { status: 502 });
}

/** The path of a URL, without its query (a query can hold a one-time code). */
function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return withoutQuery(url);
  }
}

function withoutQuery(url: string): string {
  return url.split(/[?#]/)[0];
}
