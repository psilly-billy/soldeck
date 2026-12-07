import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { AuthorizationError, NotVisibleToAccountError, SignInRequiredError } from '../../../packages/core/src/actor';
import { AuthConfigurationError, authorizeRequest, type SignedInActor } from './auth';

export type PageAuthState =
  | { status: 'authenticated'; actor: SignedInActor }
  /** `signInRequired`: Soldeck is not signed in to a Google account. */
  | { status: 'unauthenticated'; message: string; signInRequired?: boolean }
  | { status: 'misconfigured'; message: string };

/** The request header proxy.ts sets to the address of the page being rendered. */
export const PAGE_PATH_HEADER = 'x-soldeck-path';

/**
 * Resolves the signed-in Google account for a Next.js Server Component page render.
 * Reads one request header, Host, and only to refuse a name that is not this computer's; it never
 * grants anything. X-Forwarded-* headers are never read.
 * Pages render `<AuthGate>` for anything but `authenticated`.
 *
 * The page's own address (set by proxy.ts as `x-soldeck-path`, which always overwrites what the
 * browser sent) goes through the same check as an API request: a page about something in a project
 * the signed-in account cannot reach is the "not found" page.
 */
export async function resolvePageAuth(): Promise<PageAuthState> {
  const headerStore = await headers();
  const forwarded = new Headers();
  // A Host that is not a loopback name is refused (see assertLocalRequest); it grants nothing.
  const host = headerStore.get('host');
  if (host) forwarded.set('host', host);

  const path = headerStore.get(PAGE_PATH_HEADER) ?? '/';
  const syntheticRequest = new Request(new URL(path.startsWith('/') ? path : '/', 'http://127.0.0.1'), {
    method: 'GET',
    headers: forwarded,
  });

  try {
    return { status: 'authenticated', actor: await authorizeRequest(syntheticRequest) };
  } catch (error) {
    if (error instanceof NotVisibleToAccountError) notFound();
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
