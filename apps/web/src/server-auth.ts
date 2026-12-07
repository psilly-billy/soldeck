import { headers } from 'next/headers';
import { AuthorizationError, SignInRequiredError } from '../../../packages/core/src/actor';
import { AuthConfigurationError, authorizeRequest, type SignedInActor } from './auth';

export type PageAuthState =
  | { status: 'authenticated'; actor: SignedInActor }
  /** `signInRequired`: Soldeck is not signed in to a Google account. */
  | { status: 'unauthenticated'; message: string; signInRequired?: boolean }
  | { status: 'misconfigured'; message: string };

/**
 * Resolves the signed-in Google account for a Next.js Server Component page render.
 * Reads one request header, Host, and only to refuse a name that is not this computer's; it never
 * grants anything. X-Forwarded-* headers are never read.
 * Pages render `<AuthGate>` for anything but `authenticated`.
 */
export async function resolvePageAuth(): Promise<PageAuthState> {
  const headerStore = await headers();
  const forwarded = new Headers();
  // A Host that is not a loopback name is refused (see assertLocalRequest); it grants nothing.
  const host = headerStore.get('host');
  if (host) forwarded.set('host', host);

  const syntheticRequest = new Request('http://127.0.0.1/', {
    method: 'GET',
    headers: forwarded,
  });

  try {
    return { status: 'authenticated', actor: await authorizeRequest(syntheticRequest) };
  } catch (error) {
    if (error instanceof AuthConfigurationError) {
      return {
        status: 'misconfigured',
        message: error.message,
      };
    }
    if (error instanceof SignInRequiredError) {
      return { status: 'unauthenticated', message: error.message, signInRequired: true };
    }
    if (error instanceof AuthorizationError) {
      return {
        status: 'unauthenticated',
        message: error.message,
      };
    }
    throw error;
  }
}
