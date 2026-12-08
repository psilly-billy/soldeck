import { apiRoute } from '../../../../../api-route';
import { cancelGoogleSignIn } from '../../../../../google-sign-in-api';

export const dynamic = 'force-dynamic';

/** Cancels the running "Sign in with Google" flow. */
export const POST = apiRoute(request => cancelGoogleSignIn(request));
