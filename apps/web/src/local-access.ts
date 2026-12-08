/**
 * "This computer, and this user": the checks every request passes before anything else.
 *
 * 1. The request is for this computer: Soldeck is set up to serve 127.0.0.1 only, and the `Host`
 *    is exactly `127.0.0.1`, `localhost` or `[::1]`, with or without a port (`assertLocalRequest`).
 * 2. No other page started it: the browser's `Sec-Fetch-Site` and `Origin` say Soldeck's own
 *    page, or are absent as with a command-line client (`startedByAnotherPage`). Such a request
 *    is not this user's, whatever key it carries, reads included.
 * 3. The request comes from this operating-system user: it carries the access key in the
 *    `soldeck_access` cookie (packages/core/src/local-access-key.ts). A browser gets the cookie by
 *    opening a one-time link, once. No setting turns this off, and when the key cannot be read
 *    every request is refused.
 *
 * `checkThisComputerAndUser` is the one function the check in front of the server (front-check.ts,
 * every request and upgrade), the proxy (every path), `apiRoute` (every API route) and
 * `resolvePageAuth` (every page) call. It does not look at the Google account.
 *
 * Kept free of imports from the rest of the app (no database): the proxy loads it for every request.
 */
import { AuthorizationError } from '../../../packages/core/src/actor';
import {
  ACCESS_LINK_PATH, AccessKeyError, accessLinkOutstanding, accessLinkUrl, accessSetCookie, cookieCarriesKey,
  createAccessLinkTicket, readOrCreateAccessKey, useAccessLinkTicket,
} from '../../../packages/core/src/local-access-key';
import { FRAME_ANCESTORS_NONE, newNonce } from './security-headers';

export class AuthConfigurationError extends Error {
  readonly status = 503;

  constructor(message: string) {
    super(message);
    this.name = 'AuthConfigurationError';
  }
}

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** Set by scripts/soldeck/front-check.mjs when it was loaded into this process before Next.js. */
export const FRONT_CHECK_MARKER = Symbol.for('soldeck.front-check');

/**
 * True when the check in front of the whole web server is in place (front-check.ts): every request
 * passed the two checks before Next.js saw it, its own development addresses included.
 */
export function frontCheckInPlace(): boolean {
  return (globalThis as unknown as Record<symbol, unknown>)[FRONT_CHECK_MARKER] === true;
}

/**
 * Refuses (HTTP 503) a way of running Soldeck that could reach beyond this computer or this user:
 * a production build, a declared bind address that is not loopback, or a development server
 * started without the check in front of it (`next dev` by hand instead of `pnpm start`). Reads
 * server settings only, never caller-controlled request headers (Host, X-Forwarded-*). Nothing
 * here can widen access.
 */
export function assertLocalOnlyConfiguration(env: NodeJS.ProcessEnv = process.env): void {
  const nodeEnv = (env.NODE_ENV ?? '').trim().toLowerCase();
  if (nodeEnv !== '' && nodeEnv !== 'development' && nodeEnv !== 'test') {
    throw new AuthConfigurationError('Soldeck runs on your own computer only. Start it with pnpm start.');
  }
  // Every server needs the check in front of it, whatever NODE_ENV says: `NODE_ENV=test next dev`
  // is a development server too. Only a test runner, which serves nothing, runs app code without it.
  if (!frontCheckInPlace() && (nodeEnv === 'development' || !isTestRunner())) {
    throw new AuthConfigurationError('Soldeck was started without its request check. Stop it and start it with pnpm start.');
  }
  const bindAddress = env.SOLDECK_LOCAL_BIND_ADDRESS?.trim() || '127.0.0.1';
  if (!LOOPBACK_HOSTNAMES.has(bindAddress.toLowerCase())) {
    throw new AuthConfigurationError(
      'SOLDECK_LOCAL_BIND_ADDRESS must be a loopback address (127.0.0.1, ::1, or localhost).',
    );
  }
}

/** True in a test runner's process (Vitest sets this in every process that runs tests). */
function isTestRunner(): boolean {
  return process.env.VITEST === 'true';
}

/**
 * A `Host` as a browser on this computer sends it: one of the three loopback names in lower case,
 * with or without a port, and nothing else. Other spellings a URL parser would read as the same
 * name (`127.1`, a number, `user@127.0.0.1`, a path or query after the name) are refused: a second
 * reader of the header must never see another name than this one does.
 */
const LOCAL_HOST_PATTERN = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::([1-9][0-9]{0,4}))?$/;

/** True when `host` (a `Host` header, or the host part of an address) names this computer in the one accepted form. */
export function isLocalHost(host: string): boolean {
  const match = LOCAL_HOST_PATTERN.exec(host);
  return Boolean(match) && (match![1] === undefined || Number(match![1]) <= 65_535);
}

/** The `Host` the request was sent to. A request object built without the header (a test) is read from its address. */
function hostOf(request: Request): string | null {
  const header = request.headers.get('host');
  if (header !== null) return header;
  try {
    return new URL(request.url).host;
  } catch {
    return null;
  }
}

const NOT_THIS_COMPUTER = 'Open Soldeck at http://127.0.0.1 or http://localhost on this computer.';

/**
 * The first check, for every request: Soldeck is set up to serve this computer only (503
 * otherwise), and the `Host` is a loopback name (403 otherwise: another site's name pointed at
 * 127.0.0.1, DNS rebinding). Does not look at the access key or the Google account.
 */
export function assertLocalRequest(request: Request, env: NodeJS.ProcessEnv = process.env): void {
  assertLocalOnlyConfiguration(env);
  const host = hostOf(request);
  if (host === null || !isLocalHost(host)) throw new AuthorizationError(NOT_THIS_COMPUTER, 403);
}

/** `http://127.0.0.1` and `http://127.0.0.1:80` are one origin: the host with a default port left out. */
function withoutDefaultPort(protocol: string, host: string): string {
  return host.replace(protocol === 'https:' ? /:443$/ : /:80$/, '');
}

/**
 * True when a browser says that another page started this request: a page of another site, or a
 * page served from another port of this computer.
 *
 * Browsers keep cookies per host name and ignore the port, so the page of any program that listens
 * on another loopback port can make the browser send requests here with the access key attached.
 * The browser also says where such a request comes from, in headers no page can change:
 * `Sec-Fetch-Site` (`same-site` for another port, `cross-site` for another site) and `Origin`
 * (sent with every request that is not a plain page or file load, and with every websocket). A
 * request marked that way is not treated as one from this user, whatever key it carries.
 * Command-line clients send neither header and are unaffected.
 */
export function startedByAnotherPage(request: Request): boolean {
  const fetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return true;
  const origin = request.headers.get('origin')?.trim();
  if (!origin) return false;
  const host = hostOf(request);
  if (host === null) return true;
  try {
    const from = new URL(origin);
    // Soldeck's own pages are served the way this request arrived (plain http on this computer).
    if (from.protocol !== new URL(request.url).protocol) return true;
    // The whole origin as text: `null`, or anything with a path, a user name or a query, is not ours.
    if (origin.toLowerCase() !== `${from.protocol}//${from.host}`) return true;
    return from.host !== withoutDefaultPort(from.protocol, host.toLowerCase());
  } catch {
    return true;
  }
}

const CROSS_SITE_MESSAGE = 'Cross-site request rejected.';

/**
 * Refuses (403) a request another page started. `checkThisComputerAndUser` already refuses these
 * for every request; this is the same rule as an assertion, for code that has a request in hand.
 */
export function assertRequestIsNotCrossSite(request: Request): void {
  if (startedByAnotherPage(request)) throw new AuthorizationError(CROSS_SITE_MESSAGE, 403);
}

/* ---------------------------------------------------------------------------------------------
 * The access key
 * --------------------------------------------------------------------------------------------- */

export const ACCESS_LINK_REQUIRED_CODE = 'access_link_required';
export const ACCESS_KEY_UNAVAILABLE_CODE = 'access_key_unavailable';

export const ACCESS_LINK_REQUIRED_MESSAGE =
  'This browser is not linked to Soldeck. Open the one-time link from the terminal where Soldeck runs, or run pnpm access-link in the Soldeck folder.';

/**
 * Addresses GitHub sends the browser back to. The browser does not send a `SameSite=Strict` cookie
 * on a request that another site started, so a page view of exactly these paths without the cookie
 * gets a tiny page that loads the same address again from Soldeck's own origin (once: the marker in
 * the address stops a loop).
 */
export const BROWSER_RETURN_PATHS: readonly string[] = ['/api/github/app/setup', '/api/github/app/callback'];
export const RETURN_MARKER = 'soldeck_return';

/** What a caller is told when the key cannot be read. Where and why is written to the terminal only. */
export const ACCESS_KEY_UNAVAILABLE_MESSAGE =
  'Soldeck cannot read its access key, so it refuses every request. The terminal where Soldeck runs says why.';

/** Why a request is refused before anything looks at the Google account. */
export type LocalRefusal =
  | { reason: 'configuration'; status: 503; message: string }
  | { reason: 'host'; status: 403; message: string }
  | { reason: 'cross_site'; status: 403; message: string }
  | { reason: 'access_key_unavailable'; status: 503; message: string }
  | { reason: 'access_link_required'; status: 401; message: string };

const keyProblemHolder = globalThis as typeof globalThis & { __soldeckKeyProblem?: { message: string; at: number } };

/**
 * Writes why the key cannot be read to the terminal: the message names the key folder, which is
 * nothing to tell a caller who has no key. The same message is written at most once a minute.
 */
function reportKeyProblem(error: AccessKeyError): void {
  const last = keyProblemHolder.__soldeckKeyProblem;
  if (last && last.message === error.message && Date.now() - last.at < 60_000) return;
  keyProblemHolder.__soldeckKeyProblem = { message: error.message, at: Date.now() };
  console.error(`${error.message} Until this is fixed Soldeck refuses every request.`, error.cause ?? '');
}

/** Tests: forget that a key problem was written to the terminal. */
export function forgetReportedKeyProblem(): void {
  keyProblemHolder.__soldeckKeyProblem = undefined;
}

function keyUnavailable(error: AccessKeyError): LocalRefusal {
  reportKeyProblem(error);
  return { reason: 'access_key_unavailable', status: 503, message: ACCESS_KEY_UNAVAILABLE_MESSAGE };
}

function pathnameOf(request: Request): string {
  try {
    return new URL(request.url).pathname;
  } catch {
    return '/';
  }
}

/** True for the one address that needs no cookie: where a browser gets it. */
export function isAccessLinkPath(pathname: string): boolean {
  return pathname === ACCESS_LINK_PATH;
}

/** True when the request carries the access key. Throws `AccessKeyError` when the key cannot be read. */
export function requestCarriesAccessKey(request: Request): boolean {
  return cookieCarriesKey(request.headers.get('cookie'), readOrCreateAccessKey());
}

/**
 * The checks every request passes. Answers null when the request may go on, or why it is refused.
 *
 * 1. Soldeck serves this computer only, and the `Host` is a loopback name.
 * 2. The one address that needs no key (where a browser gets it) is let through: `pathname` must
 *    be exactly that address and the request a `GET` or `HEAD`. `pathname` defaults to the
 *    request's own path; a caller that knows the request cannot be that address passes `''`.
 * 3. A request another page started is not one from this user, whatever it carries
 *    (`startedByAnotherPage`): a page view gets the "not linked" page, whose "Continue" link then
 *    starts from Soldeck's own page, and anything else is refused with 403.
 * 4. The request carries the access key.
 */
export function checkThisComputerAndUser(
  request: Request, env: NodeJS.ProcessEnv = process.env, pathname: string = pathnameOf(request),
): LocalRefusal | null {
  try {
    assertLocalRequest(request, env);
  } catch (error) {
    if (error instanceof AuthConfigurationError) return { reason: 'configuration', status: 503, message: error.message };
    if (error instanceof AuthorizationError) return { reason: 'host', status: 403, message: error.message };
    throw error;
  }
  if (isAccessLinkPath(pathname) && ['GET', 'HEAD'].includes(request.method.toUpperCase())) return null;
  if (startedByAnotherPage(request)) {
    return isDocumentNavigation(request)
      ? { reason: 'access_link_required', status: 401, message: ACCESS_LINK_REQUIRED_MESSAGE }
      : { reason: 'cross_site', status: 403, message: CROSS_SITE_MESSAGE };
  }
  try {
    if (requestCarriesAccessKey(request)) return null;
  } catch (error) {
    if (!(error instanceof AccessKeyError)) throw error;
    // Fail closed: without the key nobody can be told apart, so nobody gets in.
    return keyUnavailable(error);
  }
  return { reason: 'access_link_required', status: 401, message: ACCESS_LINK_REQUIRED_MESSAGE };
}

/**
 * True for a page view: the browser is loading a document to show in a tab. Browsers say so with
 * `Sec-Fetch-Mode: navigate`; an old browser that sends no `Sec-Fetch-*` header at all is
 * recognised by asking for HTML.
 */
export function isDocumentNavigation(request: Request): boolean {
  if (!['GET', 'HEAD'].includes(request.method.toUpperCase())) return false;
  const mode = request.headers.get('sec-fetch-mode')?.trim().toLowerCase();
  const destination = request.headers.get('sec-fetch-dest')?.trim().toLowerCase();
  if (mode || destination) return mode === 'navigate' && (!destination || destination === 'document');
  return (request.headers.get('accept') ?? '').toLowerCase().includes('text/html');
}

function isApiPath(pathname: string): boolean {
  return pathname.startsWith('/api/');
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const NO_STORE = 'no-store';

function htmlPage(status: number, title: string, body: string, options: { script?: string } = {}): Response {
  const nonce = newNonce();
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style nonce="${nonce}">
body { margin: 0; font: 16px/1.5 system-ui, sans-serif; background: #fafafa; color: #18181b; }
main { max-width: 34rem; margin: 12vh auto; padding: 0 1.25rem; }
h1 { font-size: 1.25rem; margin: 0 0 1rem; }
p { margin: 0 0 0.9rem; }
code { font: 0.9em ui-monospace, monospace; background: #e4e4e7; padding: 0.1em 0.35em; border-radius: 4px; }
a.continue { display: inline-block; margin-top: 0.4rem; padding: 0.5rem 1rem; border-radius: 8px; background: #18181b; color: #fafafa; text-decoration: none; }
@media (prefers-color-scheme: dark) {
  body { background: #09090b; color: #e4e4e7; }
  code { background: #27272a; }
  a.continue { background: #e4e4e7; color: #09090b; }
}
</style>
</head>
<body>
<main>
<h1>${escapeHtml(title)}</h1>
${body}
</main>
${options.script ? `<script nonce="${nonce}">${options.script}</script>\n` : ''}</body>
</html>
`;
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': NO_STORE,
      // Nothing from the app, and nothing from anywhere else: this page stands alone.
      'Content-Security-Policy':
        `default-src 'none'; style-src 'nonce-${nonce}'${options.script ? `; script-src 'nonce-${nonce}'` : ''}; base-uri 'none'; form-action 'none'; ${FRAME_ANCESTORS_NONE}`,
      'Referrer-Policy': 'no-referrer',
    },
  });
}

/** The address to continue to: this server only, never another site. */
function localAddress(request: Request): string {
  try {
    const url = new URL(request.url);
    return `${url.pathname}${url.search}`;
  } catch {
    return '/';
  }
}

/**
 * The "not linked" page: what happened, where the link is, why, and a plain link to the same
 * address. A browser that came here from a link on another site left the cookie out of that first
 * request; the click on "Continue" starts from Soldeck's own page, so the cookie is sent.
 */
export function notLinkedPage(continueTo: string, firstSentence = 'This browser has not been linked to Soldeck yet, so Soldeck did not open the page.'): Response {
  const target = continueTo.startsWith('/') && !continueTo.startsWith('//') ? continueTo : '/';
  return htmlPage(401, 'This browser is not linked to Soldeck', `<p>${escapeHtml(firstSentence)}</p>
<p>Open the one-time link Soldeck printed in the terminal where it runs. If there is none, or it is older than 10 minutes, run <code>pnpm access-link</code> in the Soldeck folder and open the link it prints.</p>
<p>Soldeck acts as your Google account. The link gives this browser a key that only you can read, so other users and programs on this computer cannot use Soldeck as you.</p>
<p>Already opened a link in this browser? A browser that follows a link from another website leaves the key out of that first request.</p>
<p><a class="continue" href="${escapeHtml(target)}">Continue</a></p>`);
}

/** The page for a browser coming back from GitHub without the cookie: loads the same address again, once. */
function returnPage(request: Request): Response {
  const url = new URL(request.url);
  url.searchParams.set(RETURN_MARKER, '1');
  const target = `${url.pathname}${url.search}`;
  return htmlPage(401, 'Returning to Soldeck', `<p>One moment.</p>
<p><a class="continue" id="continue" href="${escapeHtml(target)}">Continue</a></p>`,
  { script: "location.replace(document.getElementById('continue').href);" });
}

interface ServerLink { hash: string }
interface ServerAddress { address: string; port: number }
const linkHolder = globalThis as typeof globalThis & { __soldeckServerLink?: ServerLink; __soldeckServerAddress?: ServerAddress };

/**
 * Remembers where this server listens, as the operating system reports it for an accepted
 * connection (front-check.ts calls this for every request). Never taken from a request header.
 */
export function rememberServerAddress(address: string | undefined, port: number | undefined): void {
  if (!address || !Number.isInteger(port) || port! < 1 || port! > 65_535) return;
  // An IPv4 connection accepted by an IPv6 socket reports `::ffff:127.0.0.1`.
  const plain = address.replace(/^::ffff:/i, '');
  if (plain !== '127.0.0.1' && plain !== '::1') return;
  linkHolder.__soldeckServerAddress = { address: plain, port: port! };
}

/**
 * How a browser on this computer reaches this server (`http://127.0.0.1:3000`), from what the
 * server knows about itself: the address it accepted a connection on. Null before the first
 * request (and in a test that serves nothing).
 */
export function ownOrigin(): string | null {
  const known = linkHolder.__soldeckServerAddress;
  return known ? `http://${known.address === '::1' ? '[::1]' : known.address}:${known.port}` : null;
}

/**
 * Prints a one-time link to the terminal where Soldeck runs, unless the last one it printed still
 * works. At most one such link is outstanding, so somebody hammering the port cannot flood the
 * terminal. The address in it is the server's own (`ownOrigin`): nothing a caller sends, such as
 * the `Host`, ends up in the terminal, where the user is told to open what they see. When the
 * server does not know its own address it prints no link; the page names `pnpm access-link`.
 * Never throws.
 */
export function printAccessLinkOnce(): void {
  try {
    const last = linkHolder.__soldeckServerLink;
    if (last && accessLinkOutstanding(last.hash)) return;
    const origin = ownOrigin();
    if (!origin) return;
    const { ticket, hash } = createAccessLinkTicket();
    linkHolder.__soldeckServerLink = { hash };
    console.log(`\nOpen this link once to use Soldeck in this browser: ${accessLinkUrl(origin, ticket)}\n`);
  } catch {
    // The key folder cannot be written: the request is refused anyway.
  }
}

/** Tests: forget the link the server printed and the address it remembered. */
export function forgetPrintedAccessLink(): void {
  linkHolder.__soldeckServerLink = undefined;
  linkHolder.__soldeckServerAddress = undefined;
}

/**
 * The answer for a refused request, without the common security headers (the caller adds them):
 * a page for a page view, the JSON error for an API address, plain text otherwise.
 */
export function localRefusalResponse(request: Request, refusal: LocalRefusal, pathname: string = pathnameOf(request)): Response {
  if (refusal.reason === 'access_link_required' && isDocumentNavigation(request)) {
    let marked = false;
    try {
      marked = new URL(request.url).searchParams.has(RETURN_MARKER);
    } catch {
      marked = true;
    }
    if (BROWSER_RETURN_PATHS.includes(pathname) && !marked) return returnPage(request);
    // A page view that came from another page needs no new link: "Continue" loads it from Soldeck's own page.
    if (!startedByAnotherPage(request)) printAccessLinkOnce();
    return notLinkedPage(localAddress(request));
  }
  const code = refusal.reason === 'access_link_required' ? ACCESS_LINK_REQUIRED_CODE
    : refusal.reason === 'access_key_unavailable' ? ACCESS_KEY_UNAVAILABLE_CODE : undefined;
  if (isApiPath(pathname) || code) {
    return Response.json({ error: refusal.message, ...(code ? { code } : {}) }, { status: refusal.status, headers: { 'Cache-Control': NO_STORE } });
  }
  return new Response(`${refusal.message}\n`, {
    status: refusal.status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': NO_STORE },
  });
}

/**
 * `GET /api/access?link=<ticket>`: gives the browser the access key as a cookie when the ticket is
 * good, and sends it to the start page. A ticket works once: using it deletes it first. A wrong,
 * used or run-out ticket gets the "not linked" page, unless the browser is linked already.
 */
export function linkBrowser(request: Request): Response {
  let key: string;
  try {
    key = readOrCreateAccessKey();
  } catch (error) {
    if (!(error instanceof AccessKeyError)) throw error;
    return localRefusalResponse(request, keyUnavailable(error));
  }
  let ticket = '';
  try {
    ticket = new URL(request.url).searchParams.get('link') ?? '';
  } catch {
    // No readable address: no ticket.
  }
  const toStartPage = (headers: Record<string, string> = {}) => new Response(null, {
    status: 303, headers: { Location: '/', 'Cache-Control': NO_STORE, 'Referrer-Policy': 'no-referrer', ...headers },
  });
  if (useAccessLinkTicket(ticket)) {
    // The ticket itself is never written anywhere.
    console.log('A browser was linked to Soldeck.');
    return toStartPage({ 'Set-Cookie': accessSetCookie(key) });
  }
  if (cookieCarriesKey(request.headers.get('cookie'), key)) return toStartPage();
  if (isDocumentNavigation(request) && !startedByAnotherPage(request)) printAccessLinkOnce();
  return notLinkedPage('/', 'This link was already used, or it is older than 10 minutes.');
}
