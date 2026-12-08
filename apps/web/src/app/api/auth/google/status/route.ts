import { apiRoute } from '../../../../../api-route';
import { googleSignInStatus } from '../../../../../google-sign-in-api';

export const dynamic = 'force-dynamic';

/** Where the running "Sign in with Google" flow is (polled by the sign-in screen). */
export const GET = apiRoute(request => googleSignInStatus(request));
