/**
 * "Sign in with Google" routes (round 17): Soldeck starts the gcloud browser sign-in on the
 * computer it runs on (apps/worker/src/gcloud-sign-in.ts).
 *
 * - `POST /api/auth/google/start` `{ "kind"?: "application_default" | "cli" }` starts the flow
 *   (one at a time; a second start returns the running one).
 * - `GET /api/auth/google/status` is polled by the sign-in screen.
 * - `POST /api/auth/google/cancel` stops it.
 * - `POST /api/auth/google/revoke` `{ "confirm": true }` runs
 *   `gcloud auth application-default revoke --quiet` and signs Soldeck out.
 *
 * They work while nobody is signed in: the request must come from this computer, and not from
 * another site's page. Every POST needs a JSON body, and an `Origin` header, when sent, must be
 * this server's.
 */
import {
  GcloudSignIn, SignInRunningError, type GcloudSignInDependencies, type SignInFlowStatus, type SignInKind,
} from '../../worker/src/gcloud-sign-in';
import { invalidateUserCredentials } from '../../worker/src/gcp-user-credentials';
import { assertLocalRequest, assertRequestIsNotCrossSite, authErrorResponse, jsonNoStore } from './auth';
import {
  confirmGoogleAccount, getAccountAccessPort, invalidateGoogleSessionCache, readGoogleSessionState, signOutGoogleAccount,
} from './google-session';

const BODY_LIMIT = 4 * 1024;

const holder = globalThis as typeof globalThis & { __soldeckGoogleSignIn?: GcloudSignIn };

/** The dependencies the real flow uses: gcloud on this computer, and Soldeck's own session. */
export function defaultSignInDependencies(): GcloudSignInDependencies {
  return {
    readAdcAccount: async () => {
      invalidateUserCredentials();
      return (await getAccountAccessPort()).signedInAccount();
    },
    onSignedIn: async account => {
      invalidateUserCredentials();
      invalidateGoogleSessionCache();
      await confirmGoogleAccount(account);
    },
  };
}

/** One flow per process, kept across development reloads. */
export function getGoogleSignInFlow(): GcloudSignIn {
  return holder.__soldeckGoogleSignIn ??= new GcloudSignIn(defaultSignInDependencies());
}

/** Tests: replace the flow (`null` makes a fresh default one on next use). */
export function setGoogleSignInFlow(flow: GcloudSignIn | null): void {
  holder.__soldeckGoogleSignIn = flow ?? undefined;
}

/** From this computer, and same-origin when the browser says where the request came from. */
function assertLocalSignInRequest(request: Request) {
  assertLocalRequest(request);
  assertRequestIsNotCrossSite(request);
}

class BadRequest extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new BadRequest('Send an application/json request body.', 415);
  }
  const text = await request.text();
  if (text.length > BODY_LIMIT) throw new BadRequest('The request body is too large.', 413);
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new BadRequest('Invalid JSON body.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new BadRequest('Send a JSON object.');
  return parsed as Record<string, unknown>;
}

async function respond(run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (error) {
    const mapped = authErrorResponse(error);
    if (mapped) return mapped;
    if (error instanceof BadRequest) return jsonNoStore({ error: error.message }, { status: error.status });
    if (error instanceof SignInRunningError) return jsonNoStore({ error: error.message, code: error.code }, { status: 409 });
    return jsonNoStore({ error: 'Soldeck could not run gcloud. Try again.' }, { status: 500 });
  }
}

export function signInStatusBody(status: SignInFlowStatus) {
  return { flow: status };
}

export function startGoogleSignIn(request: Request, flow: () => GcloudSignIn = getGoogleSignInFlow) {
  return respond(async () => {
    assertLocalSignInRequest(request);
    const body = await readJsonObject(request);
    if (Object.keys(body).some(key => key !== 'kind') ||
        (body.kind !== undefined && body.kind !== 'application_default' && body.kind !== 'cli')) {
      throw new BadRequest('Send {} or {"kind": "application_default" | "cli"}.');
    }
    const status = flow().start((body.kind as SignInKind | undefined) ?? 'application_default');
    return jsonNoStore(signInStatusBody(status), { status: 202 });
  });
}

export function googleSignInStatus(request: Request, flow: () => GcloudSignIn = getGoogleSignInFlow) {
  return respond(async () => {
    assertLocalSignInRequest(request);
    return jsonNoStore(signInStatusBody(flow().status()));
  });
}

export function cancelGoogleSignIn(request: Request, flow: () => GcloudSignIn = getGoogleSignInFlow) {
  return respond(async () => {
    assertLocalSignInRequest(request);
    await readJsonObject(request);
    return jsonNoStore(signInStatusBody(flow().cancel()));
  });
}

/**
 * Revoke: gcloud forgets the Application Default sign-in on this computer (it also signs out
 * other tools that use it), and Soldeck forgets the session. Needs `{ "confirm": true }`.
 */
export function revokeGoogleSignIn(request: Request, flow: () => GcloudSignIn = getGoogleSignInFlow) {
  return respond(async () => {
    assertLocalSignInRequest(request);
    const body = await readJsonObject(request);
    if (Object.keys(body).some(key => key !== 'confirm') || body.confirm !== true) {
      throw new BadRequest('Revoking signs out every tool on this computer that uses gcloud\'s application login. Send {"confirm": true} to go ahead.');
    }
    const result = await flow().revoke();
    invalidateUserCredentials();
    const session = await signOutGoogleAccount();
    const after = await readGoogleSessionState({ fresh: true });
    return jsonNoStore({
      revoked: result.revoked, message: result.message,
      signedIn: false, gcloudAccount: after.gcloudAccount ?? session.gcloudAccount,
    });
  });
}
