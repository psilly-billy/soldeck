import { googleSignInStatus } from '../../../../../google-sign-in-api';

export const dynamic = 'force-dynamic';

/** Where the running "Sign in with Google" flow is (polled by the sign-in screen). */
export function GET(request: Request) {
  return googleSignInStatus(request);
}
