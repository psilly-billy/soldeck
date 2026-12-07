import { GCP_PERMISSION_DENIED_CODE, type GcpPermissionDeniedBody } from '../../../packages/core/src/gcp-permissions';
import { isSignInRequiredError } from '../../worker/src/gcp-user-credentials';
import { jsonNoStore } from './auth';

/** "Permission 'x.y.z' denied" / "doesn't have x.y.z" in a message already explained by apps/worker/src/gcp-denied.ts. */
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
