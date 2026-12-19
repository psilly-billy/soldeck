import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { AuthorizationError, NotVisibleToAccountError, SignInRequiredError } from '../../../packages/core/src/actor';
import { AuthConfigurationError, authorizeRequest, type SignedInActor } from './auth';
import { checkThisComputerAndUser } from './local-access';

export type PageAuthState =
  | { status: 'authenticated'; actor: SignedInActor }
  /** `signInRequired`: Soldeck is not signed in to a Google account. */
  | { status: 'unauthenticated'; message: string; signInRequired?: boolean }
  | { status: 'misconfigured'; message: string };

/** The request header proxy.ts sets to the address of the page being rendered. */
export const PAGE_PATH_HEADER = 'x-soldeck-path';

/**
 * Resolves the signed-in Google account for a Next.js Server Component page render.
 *
 * It first repeats the two checks the proxy made for this request ("this computer, and this
 * user", local-access.ts), so a page does not depend on the proxy alone: the `Host` must be a
 * loopback name, and the `Cookie` must carry the access key. Those headers, where the request
 * says it comes from and `Authorization` are read only to refuse; X-Forwarded-* headers are never read.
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
  const cookie = headerStore.get('cookie');
  if (cookie) forwarded.set('cookie', cookie);
  // Where the browser says the request comes from: a page another page started is refused (local-access.ts).
  // An `Authorization` header (an agent key) is refused on every page.
  for (const name of ['origin', 'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'authorization']) {
    const value = headerStore.get(name);
    if (value) forwarded.set(name, value);
  }

  const path = headerStore.get(PAGE_PATH_HEADER) ?? '/';
  let address: URL;
  try {
    address = new URL(path.startsWith('/') && !path.startsWith('//') ? path : '/', 'http://127.0.0.1');
  } catch {
    address = new URL('http://127.0.0.1/');
  }
  const syntheticRequest = new Request(address, { method: 'GET', headers: forwarded });

  // No address is exempt from the key here, whatever the path header says (local-access.ts).
  const refusal = checkThisComputerAndUser(syntheticRequest, process.env);
  if (refusal) {
    return refusal.status === 503
      ? { status: 'misconfigured', message: refusal.message }
      : { status: 'unauthenticated', message: refusal.message };
  }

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
