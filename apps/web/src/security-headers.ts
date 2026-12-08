/**
 * The security headers every answer carries, set in one place.
 *
 * Used by the proxy (proxy.ts, every path), by `apiRoute` (api-route.ts, every API answer) and
 * mirrored as a static baseline in next.config.ts. Every response carries at least:
 *
 * - `Content-Security-Policy` with `frame-ancestors 'none'`, and `X-Frame-Options: DENY`: no other
 *   site can show Soldeck in a frame and get the user to click its buttons.
 * - `X-Content-Type-Options: nosniff`.
 * - `Referrer-Policy`: `no-referrer` for API answers, `same-origin` for pages.
 *
 * In Next.js a header the proxy or next.config.ts sets wins over the same header set by a route
 * handler. So an API address that answers with a page of its own, with its own policy, is named in
 * `API_ADDRESSES_WITH_OWN_PAGE`: the proxy leaves the policy of those to the handler, and
 * `apiRoute` makes sure `frame-ancestors 'none'` is in whatever goes out.
 *
 * No imports from the rest of the app: the proxy loads this for every request.
 */

/** What is being answered: an API address, or a page (or one of its files). */
export type ResponseKind = 'api' | 'page';

export const FRAME_ANCESTORS_NONE = "frame-ancestors 'none'";
/** API answers are data: nothing in them may load or run. */
export const API_CONTENT_SECURITY_POLICY = `default-src 'none'; ${FRAME_ANCESTORS_NONE}`;
/** A page answered without a per-request policy (the proxy did not run). */
export const BASELINE_PAGE_CONTENT_SECURITY_POLICY = `object-src 'none'; base-uri 'self'; ${FRAME_ANCESTORS_NONE}`;
export const API_REFERRER_POLICY = 'no-referrer';
export const PAGE_REFERRER_POLICY = 'same-origin';
/** The request header that tells page code the nonce of this request (set by the proxy, which overwrites what a browser sent). */
export const NONCE_HEADER = 'x-nonce';

/**
 * API addresses whose handler answers with an HTML page and sets that page's own policy. The proxy
 * sets no `Content-Security-Policy` and no `Referrer-Policy` for exactly these paths. Leaving an
 * address out fails safe: its page gets the API policy and nothing in it loads or runs.
 */
export const API_ADDRESSES_WITH_OWN_PAGE: readonly string[] = ['/api/github/app/start'];

/** Policies a handler may choose for itself. Anything else is replaced with the default. */
const ALLOWED_REFERRER_POLICIES = new Set(['no-referrer', 'same-origin']);

/** A fresh nonce for one response. */
export function newNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}

export interface PagePolicyOptions {
  /** `next dev`: React needs `eval` for its error overlay, and hot reload needs a websocket. */
  development: boolean;
  /** The `Host` the browser used (already checked to be this computer), for the hot-reload websocket. */
  host?: string | null;
}

/**
 * The policy of a page. Scripts run only with this request's nonce (Next.js puts it on its own
 * scripts when it finds the policy in the request headers); `'strict-dynamic'` lets those scripts
 * load the page's other chunks. See docs/adr/0008 and the security notes for each relaxation.
 */
export function pageContentSecurityPolicy(nonce: string, options: PagePolicyOptions): string {
  const development = options.development;
  const websocket = development && options.host && /^[A-Za-z0-9.:[\]-]+$/.test(options.host) ? ` ws://${options.host}` : '';
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${development ? " 'unsafe-eval'" : ''}`,
    // Stylesheets come from Soldeck itself. Components set `style` attributes (sizes, positions),
    // and Next.js adds small inline <style> blocks, so inline styles are allowed; scripts are not.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src 'self'${websocket}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    FRAME_ANCESTORS_NONE,
  ].join('; ');
}

/** `policy` with `frame-ancestors 'none'`, whatever it said about frames before. */
export function withFrameAncestorsNone(policy: string): string {
  // Several policies may arrive joined by commas; each one gets the directive.
  return policy.split(',').map(one => {
    const directives = one.split(';').map(directive => directive.trim())
      .filter(directive => directive && !/^frame-ancestors(\s|$)/i.test(directive));
    return [...directives, FRAME_ANCESTORS_NONE].join('; ');
  }).join(', ');
}

/** True when the proxy leaves the policy of this API path to its handler. */
export function apiAddressHasOwnPage(pathname: string): boolean {
  return API_ADDRESSES_WITH_OWN_PAGE.includes(pathname);
}

/**
 * Sets the security headers on `headers`. A `Content-Security-Policy` or `Referrer-Policy` already
 * there (a handler's own, stricter one) is kept: the policy always ends up with
 * `frame-ancestors 'none'`, and a referrer policy that is neither `no-referrer` nor `same-origin`
 * is replaced.
 */
export function applySecurityHeaders(
  headers: Headers, kind: ResponseKind, options: { contentSecurityPolicy?: string } = {},
): void {
  const own = headers.get('Content-Security-Policy')?.trim();
  const policy = own || options.contentSecurityPolicy
    || (kind === 'api' ? API_CONTENT_SECURITY_POLICY : BASELINE_PAGE_CONTENT_SECURITY_POLICY);
  headers.set('Content-Security-Policy', withFrameAncestorsNone(policy));
  headers.set('X-Frame-Options', 'DENY');
  headers.set('X-Content-Type-Options', 'nosniff');
  const referrer = headers.get('Referrer-Policy')?.trim().toLowerCase();
  if (!referrer || !ALLOWED_REFERRER_POLICIES.has(referrer)) {
    headers.set('Referrer-Policy', kind === 'api' ? API_REFERRER_POLICY : PAGE_REFERRER_POLICY);
  }
}

/** True when `headers` carries the four headers every answer must have. */
export function hasSecurityHeaders(headers: Headers): boolean {
  return /(^|;)\s*frame-ancestors 'none'\s*(;|$)/.test(headers.get('Content-Security-Policy') ?? '')
    && headers.get('X-Frame-Options') === 'DENY'
    && headers.get('X-Content-Type-Options') === 'nosniff'
    && Boolean(headers.get('Referrer-Policy'));
}
