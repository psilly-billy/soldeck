/**
 * Who is acting. Since round 17 the actor is the Google account Soldeck is signed in as (the
 * gcloud Application Default Credentials of the machine Soldeck runs on). What it may do is
 * decided by Google Cloud alone (see `gcp-permissions.ts`), never by Soldeck.
 */
export interface ActorContext {
  /** Recorded in audit entries. The signed-in Google account email for every request since round 17. */
  actor: string;
  /** The signed-in Google account email. */
  googleEmail?: string;
  organizationId: string;
}

export class AuthorizationError extends Error {
  constructor(message: string, readonly status: 401 | 403) {
    super(message);
    this.name = 'AuthorizationError';
  }
}

/** `code` of the 401 answered while Soldeck is not signed in to a Google account. */
export const SIGN_IN_REQUIRED_CODE = 'sign_in_required';

/**
 * Soldeck is not signed in to a Google account: gcloud has no Application Default Credentials,
 * the user has not confirmed the account in Soldeck, or gcloud is now signed in as someone else.
 * Every API route answers it with HTTP 401 and `toBody()`; pages show the sign-in screen.
 */
export class SignInRequiredError extends AuthorizationError {
  readonly code = SIGN_IN_REQUIRED_CODE;

  constructor(
    /** The account gcloud is signed in as on this machine, or null. */
    readonly gcloudAccount: string | null,
    /** The account the user confirmed in Soldeck, or null. */
    readonly sessionAccount: string | null,
  ) {
    super(signInRequiredMessage(gcloudAccount, sessionAccount), 401);
    this.name = 'SignInRequiredError';
  }

  toBody() {
    return {
      error: this.message,
      code: SIGN_IN_REQUIRED_CODE,
      gcloudAccount: this.gcloudAccount,
      sessionAccount: this.sessionAccount,
    } as const;
  }
}

function signInRequiredMessage(gcloudAccount: string | null, sessionAccount: string | null): string {
  if (!gcloudAccount) return 'Sign in with your Google account to use Soldeck.';
  if (sessionAccount && sessionAccount.toLowerCase() !== gcloudAccount.toLowerCase()) {
    return `Google is now signed in as ${gcloudAccount}, not ${sessionAccount}. Confirm the account to continue.`;
  }
  return `Confirm the Google account ${gcloudAccount} to use Soldeck.`;
}
