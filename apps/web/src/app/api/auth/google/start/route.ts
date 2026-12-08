import { apiRoute } from '../../../../../api-route';
import { startGoogleSignIn } from '../../../../../google-sign-in-api';

export const dynamic = 'force-dynamic';

/** Starts `gcloud auth application-default login` on this computer. */
export const POST = apiRoute(request => startGoogleSignIn(request));
