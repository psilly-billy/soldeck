import { startGoogleSignIn } from '../../../../../google-sign-in-api';

export const dynamic = 'force-dynamic';

/** Starts `gcloud auth application-default login` on this computer. */
export function POST(request: Request) {
  return startGoogleSignIn(request);
}
