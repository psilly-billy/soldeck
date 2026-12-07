import { cancelGoogleSignIn } from '../../../../../google-sign-in-api';

export const dynamic = 'force-dynamic';

/** Cancels the running "Sign in with Google" flow. */
export function POST(request: Request) {
  return cancelGoogleSignIn(request);
}
