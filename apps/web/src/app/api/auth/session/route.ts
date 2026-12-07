/**
 * The Soldeck session (round 17): the signed-in Google account is the user.
 *
 * - `GET` answers the sign-in state: `{ authenticated, signedIn, account, gcloudAccount,
 *   sessionAccount, signedInAt, actor, backgroundWork }`. It never
 *   answers `sign_in_required`, so the sign-in screen can read it. `backgroundWork` is
 *   `{ paused, reason: 'signed_out' | 'account_changed' | null, waiting }`: the worker starts no new
 *   work while paused, and `waiting` counts queued jobs that have not started.
 * - `POST { "action": "continue", "account"?: "<email>" }` confirms the account gcloud is signed in
 *   as on this machine ("Continue as <email>"). With `account`, it refuses (409 `account_changed`)
 *   when gcloud has meanwhile switched to another account.
 * - `DELETE` signs out: Soldeck forgets the session and the account's cached access. gcloud stays
 *   signed in. Background work pauses; jobs already running finish.
 */
import { assertLocalRequest, assertRequestIsNotCrossSite, authErrorResponse } from '../../../../auth';
import { confirmGoogleAccount, readBackgroundWork, readGoogleSessionState, signOutGoogleAccount, type GoogleSessionState } from '../../../../google-session';

export const dynamic = 'force-dynamic';

const BODY_LIMIT = 8 * 1024;
const NO_STORE = { 'Cache-Control': 'no-store' };

async function sessionBody(state: GoogleSessionState) {
  return {
    authenticated: true,
    signedIn: state.signedIn,
    account: state.account,
    gcloudAccount: state.gcloudAccount,
    sessionAccount: state.sessionAccount,
    signedInAt: state.signedInAt,
    /** The Soldeck user (the signed-in Google account), or null while signed out. */
    actor: state.account,
    /** Whether the worker starts new work: paused while signed out or until a changed account is confirmed. */
    backgroundWork: await readBackgroundWork(state),
  };
}

export async function GET(request: Request) {
  try {
    assertLocalRequest(request);
    return Response.json(await sessionBody(await readGoogleSessionState()), { status: 200, headers: NO_STORE });
  } catch (error) {
    const mapped = authErrorResponse(error);
    if (mapped) return mapped;
    return Response.json({ error: 'Unable to verify session.' }, { status: 500, headers: NO_STORE });
  }
}

async function readSmallJson(request: Request): Promise<{ body?: unknown; response?: Response }> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return { response: Response.json({ error: 'Send an application/json request body.' }, { status: 415, headers: NO_STORE }) };
  }
  const tooLarge = () => ({
    response: Response.json({ error: 'The request body exceeds 8 KiB.' }, { status: 413, headers: NO_STORE }),
  });
  if (Number(request.headers.get('content-length')) > BODY_LIMIT) return tooLarge();
  const reader = request.body?.getReader();
  const bytes = new Uint8Array(BODY_LIMIT);
  let length = 0;
  try {
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (length + value.byteLength > BODY_LIMIT) {
          void reader.cancel().catch(() => undefined);
          return tooLarge();
        }
        bytes.set(value, length);
        length += value.byteLength;
      }
    }
    return { body: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length))) };
  } catch {
    return { response: Response.json({ error: 'Invalid JSON body.' }, { status: 400, headers: NO_STORE }) };
  } finally {
    reader?.releaseLock();
  }
}

export async function POST(request: Request) {
  try {
    const { body, response } = await readSmallJson(request);
    if (response) return response;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return Response.json({ error: 'Send a JSON object.' }, { status: 400, headers: NO_STORE });
    }
    return await continueAsGoogleAccount(request, body as Record<string, unknown>);
  } catch (error) {
    const mapped = authErrorResponse(error);
    if (mapped) return mapped;
    return Response.json({ error: 'Sign-in failed.' }, { status: 500, headers: NO_STORE });
  }
}

async function continueAsGoogleAccount(request: Request, body: Record<string, unknown>) {
  if (Object.keys(body).some(key => key !== 'action' && key !== 'account') || body.action !== 'continue' ||
      (body.account !== undefined && (typeof body.account !== 'string' || !body.account.trim()))) {
    return Response.json(
      { error: 'Send {"action": "continue"} to continue with the Google account gcloud is signed in as.' },
      { status: 400, headers: NO_STORE },
    );
  }
  assertLocalRequest(request);
  assertRequestIsNotCrossSite(request);
  const state = await confirmGoogleAccount(typeof body.account === 'string' ? body.account.trim() : undefined);
  return Response.json(await sessionBody(state), { status: 200, headers: NO_STORE });
}

export async function DELETE(request: Request) {
  try {
    assertLocalRequest(request);
    assertRequestIsNotCrossSite(request);
    const state = await signOutGoogleAccount();
    return Response.json(
      { authenticated: false, signedIn: false, gcloudAccount: state.gcloudAccount },
      { status: 200, headers: NO_STORE },
    );
  } catch (error) {
    const mapped = authErrorResponse(error);
    if (mapped) return mapped;
    return Response.json({ error: 'Sign-out failed.' }, { status: 500, headers: NO_STORE });
  }
}
