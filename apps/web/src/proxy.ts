import { NextResponse, type NextRequest } from 'next/server';
import { ACCESS_LINK_PATH } from '../../../packages/core/src/local-access-key';
import { newRequestId, REQUEST_ID_HEADER } from './json-body';
import { checkThisComputerAndUser, localRefusalResponse } from './local-access';
import {
  apiAddressHasOwnPage, applySecurityHeaders, newNonce, NONCE_HEADER, pageContentSecurityPolicy, type ResponseKind,
} from './security-headers';

/** The request header that tells server-side page code which page is being rendered (see server-auth.ts). */
const PAGE_PATH_HEADER = 'x-soldeck-path';
const CONTENT_SECURITY_POLICY = 'content-security-policy';

function isApiPath(pathname: string): boolean {
  return pathname === '/api' || pathname.startsWith('/api/');
}

/** The path of an address as it was sent, before Next.js tidied it. Empty when it cannot be read. */
function rawPathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return '';
  }
}

/** The security headers and the request id on an answer the proxy makes or passes on. */
function finish(response: Response, kind: ResponseKind, requestId: string, contentSecurityPolicy?: string): Response {
  applySecurityHeaders(response.headers, kind, { contentSecurityPolicy });
  response.headers.set('X-Request-Id', requestId);
  return response;
}

/**
 * The first stop of every request: pages, API addresses, `_next` files and icons alike (there is
 * no matcher, so no path is left out).
 *
 * 1. "This computer, and this user" (local-access.ts): a `Host` that is not a loopback name is
 *    refused with 403, a request without the access key with 401. The same function is called
 *    again by `apiRoute` for API routes and by `resolvePageAuth` for pages.
 * 2. Only API addresses take a request body: everything else accepts `GET` and `HEAD` only.
 * 3. The security headers (security-headers.ts) go on every answer. A page gets a policy with a
 *    nonce made for this request; the same policy is handed to Next.js as a request header, so
 *    that it puts the nonce on its own scripts.
 * 4. Server-side page code is told which page is being rendered (`x-soldeck-path`), so the page
 *    goes through the same "can the signed-in account reach this project" check as an API request
 *    (server-auth.ts, project-scope.ts), and the route is told the id of this request.
 *
 * The headers this sets for the code behind it are always overwritten here: what a browser sends
 * under those names is never used.
 *
 * A header set here wins over the same header set by a route handler, so `Cache-Control` is left
 * to the handlers (`apiRoute` adds `no-store` when a handler set none).
 */
export function proxy(request: NextRequest): Response {
  const pathname = request.nextUrl.pathname;
  const kind: ResponseKind = isApiPath(pathname) ? 'api' : 'page';
  const requestId = newRequestId();

  // The link address needs no key. It is recognised only when the address as it arrived says so too:
  // `nextUrl` is the address after Next.js tidied it (`/_next/data/<anything>/api/access.json` reads as
  // `/api/access` there). Everything else is checked as an address that is not the link.
  const isTheLink = pathname === ACCESS_LINK_PATH && rawPathOf(request.url) === ACCESS_LINK_PATH;
  const refusal = checkThisComputerAndUser(request, process.env, isTheLink ? ACCESS_LINK_PATH : pathname === ACCESS_LINK_PATH ? '' : pathname);
  if (refusal) return finish(localRefusalResponse(request, refusal, pathname), kind, requestId);

  const method = request.method.toUpperCase();
  if (kind === 'page' && method !== 'GET' && method !== 'HEAD') {
    return finish(new Response('This address accepts GET and HEAD only.\n', {
      status: 405,
      headers: { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
    }), kind, requestId);
  }

  const headers = new Headers(request.headers);
  headers.set(REQUEST_ID_HEADER, requestId);
  headers.delete(NONCE_HEADER);
  headers.delete(CONTENT_SECURITY_POLICY);
  headers.delete(PAGE_PATH_HEADER);

  if (kind === 'api') {
    const response = NextResponse.next({ request: { headers } });
    // Only the page itself: any other method to that address gets the policy of an API answer.
    if (apiAddressHasOwnPage(pathname) && (method === 'GET' || method === 'HEAD')) {
      // The handler answers with a page and that page's own policy; a policy set here would replace it.
      response.headers.set('X-Frame-Options', 'DENY');
      response.headers.set('X-Content-Type-Options', 'nosniff');
      response.headers.set('X-Request-Id', requestId);
      return response;
    }
    return finish(response, kind, requestId);
  }

  const nonce = newNonce();
  const policy = pageContentSecurityPolicy(nonce, {
    development: process.env.NODE_ENV === 'development', host: request.headers.get('host'),
  });
  headers.set(NONCE_HEADER, nonce);
  headers.set(CONTENT_SECURITY_POLICY, policy);
  headers.set(PAGE_PATH_HEADER, `${pathname}${request.nextUrl.search}`);
  return finish(NextResponse.next({ request: { headers } }), kind, requestId, policy);
}
