/**
 * The Soldeck session (round 17): the signed-in Google account is the user.
 *
 * - `GET` answers the sign-in state: `{ signedIn, account, gcloudAccount, sessionAccount,
 *   signedInAt, actor, backgroundWork }`. `signedIn` is the one answer to "is somebody signed in".
 *   It never
 *   answers `sign_in_required`, so the sign-in screen can read it. `backgroundWork` is
 *   `{ paused, reason: 'signed_out' | 'account_changed' | null, waiting }`: the worker starts no new
 *   work while paused, and `waiting` counts queued jobs that have not started (for a signed-in
 *   account, without the jobs of projects it cannot reach).
 * - `POST { "action": "continue", "account"?: "<email>" }` confirms the account gcloud is signed in
 *   as on this machine ("Continue as <email>"). With `account`, it refuses (409 `account_changed`)
 *   when gcloud has meanwhile switched to another account.
 * - `DELETE` signs out: Soldeck forgets the session and the account's cached access. gcloud stays
 *   signed in. Background work pauses; jobs already running finish.
 */
import { DEFAULT_ORGANIZATION_ID } from '@soldeck/db';
import { apiRoute, respond } from '../../../../api-route';
import { jsonNoStore } from '../../../../auth';
import { confirmGoogleAccount, readBackgroundWork, readGoogleSessionState, signOutGoogleAccount, type GoogleSessionState } from '../../../../google-session';
import { resolveHiddenProjects } from '../../../../project-scope';

export const dynamic = 'force-dynamic';

/** The most a sign-in request body may be. */
const BODY_LIMIT = 8 * 1024;

/**
 * The projects the signed-in account cannot reach, for the count of waiting work. Null while
 * nobody is signed in: then there is no account to hide anything from, and the count is the total.
 */
async function hiddenFrom(state: GoogleSessionState) {
  if (!state.signedIn || !state.account) return null;
  const reach = await resolveHiddenProjects(DEFAULT_ORGANIZATION_ID, state.account);
  return reach && {
    organizationId: DEFAULT_ORGANIZATION_ID,
    hiddenCloudTargetIds: reach.hiddenCloudTargetIds,
    hiddenProjectIds: reach.hiddenProjectIds,
  };
}

async function sessionBody(state: GoogleSessionState) {
  return {
    signedIn: state.signedIn,
    account: state.account,
    gcloudAccount: state.gcloudAccount,
    sessionAccount: state.sessionAccount,
    signedInAt: state.signedInAt,
    /** The Soldeck user (the signed-in Google account), or null while signed out. */
    actor: state.account,
    /** Whether the worker starts new work: paused while signed out or until a changed account is confirmed. */
    backgroundWork: await readBackgroundWork(state, await hiddenFrom(state)),
  };
}

export const GET = apiRoute(() => respond(
  async () => sessionBody(await readGoogleSessionState()),
  { failure: 'Unable to verify session.' },
));

/** The JSON body, or the refusal to answer with. The wrapper has already limited its size. */
async function readJsonObject(request: Request): Promise<{ body?: Record<string, unknown>; response?: Response }> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return { response: jsonNoStore({ error: 'Send an application/json request body.' }, { status: 415 }) };
  }
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await request.arrayBuffer()));
  } catch {
    return { response: jsonNoStore({ error: 'Invalid JSON body.' }, { status: 400 }) };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { response: jsonNoStore({ error: 'Send a JSON object.' }, { status: 400 }) };
  }
  return { body: body as Record<string, unknown> };
}

export const POST = apiRoute(request => respond(async () => {
  const { body, response } = await readJsonObject(request);
  if (!body) return response;
  if (Object.keys(body).some(key => key !== 'action' && key !== 'account') || body.action !== 'continue' ||
      (body.account !== undefined && (typeof body.account !== 'string' || !body.account.trim()))) {
    return jsonNoStore(
      { error: 'Send {"action": "continue"} to continue with the Google account gcloud is signed in as.' },
      { status: 400 },
    );
  }
  const state = await confirmGoogleAccount(typeof body.account === 'string' ? body.account.trim() : undefined);
  return sessionBody(state);
}, { failure: 'Sign-in failed.' }), { maxBodyBytes: BODY_LIMIT });

export const DELETE = apiRoute(() => respond(async () => {
  const state = await signOutGoogleAccount();
  return { signedIn: false, gcloudAccount: state.gcloudAccount };
}, { failure: 'Sign-out failed.' }));
