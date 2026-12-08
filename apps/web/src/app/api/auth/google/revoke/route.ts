import { apiRoute } from '../../../../../api-route';
import { revokeGoogleSignIn } from '../../../../../google-sign-in-api';

export const dynamic = 'force-dynamic';

/** Revokes gcloud's application sign-in on this computer and signs Soldeck out. Needs `{ "confirm": true }`. */
export const POST = apiRoute(request => revokeGoogleSignIn(request));
