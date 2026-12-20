/**
 * "This computer, and this user": the checks every request passes before anything else.
 *
 * 1. The request is for this computer: Soldeck is set up to serve 127.0.0.1 only, and the `Host`
 *    is exactly `127.0.0.1`, `localhost` or `[::1]`, with or without a port (`assertLocalRequest`).
 * 2. No other page started it: the browser's `Sec-Fetch-Site` and `Origin` say Soldeck's own
 *    page, or are absent as with a command-line client (`startedByAnotherPage`). Such a request
 *    is not this user's, whatever key it carries, reads included.
 * 3. The request comes from this operating-system user: it carries the access key in the
 *    access cookie (`soldeck_access_<port>`, or the older `soldeck_access`), or a signature made with the key for exactly this request
 *    (packages/core/src/local-access-key.ts). A browser gets the cookie by opening a one-time
 *    link, once. No setting turns this off, and when the key cannot be read every request is
 *    refused.
 *
 * `checkThisComputerAndUser` is the one function the check in front of the server (front-check.ts,
 * every request and upgrade), the proxy (every path), `apiRoute` (every API route) and
 * `resolvePageAuth` (every page) call. It does not look at the Google account.
 *
 * The development server's own addresses have a rule of their own on top (`devServerRequestRefusal`):
 * only the scripts of Soldeck's own pages use them, never a page view.
 *
 * Exactly one address needs no key: where a browser gets it (`/api/access`). Only the check in
 * front of the server knows that address, and it answers it itself (access-address.ts); nothing
 * behind it has an exemption to give.
 *
 * Exactly one address takes an agent key (packages/core/src/agent-keys.ts) instead of the access
 * key: the agent address (`AGENT_DOOR_PATH`), and only when the caller says so (`agentDoor`). Every
 * other request that carries an `Authorization` header is refused.
 *
 * Kept free of imports from the rest of the app (no database): the proxy loads it for every request.
 */
import { AuthorizationError } from '../../../packages/core/src/actor';
import {
  ACCESS_LINK_PATH, ACCESS_NEXT_PARAM, ACCESS_SIGNATURE_HEADER, AccessKeyError, accessLinkOutstanding, accessLinkUrl, cookieCarriesKey,
  createAccessLinkTicket, DEV_TOOLS_SETTING, devServerAddressKind, devToolsWanted, readOrCreateAccessKey, safeLocalPath,
  signedAccessRequestConnection,
} from '../../../packages/core/src/local-access-key';
import { AGENT_KEY_PATTERN, type AgentKeyRecord, findAgentKeyByPresentedKey } from '../../../packages/core/src/agent-keys';
import { browserOpeningUnavailable, openInBrowser } from '../../../packages/core/src/local-access-open';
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
 * a server started without the check in front of it (`next start` or `next dev` by hand instead
 * of `pnpm start` or `pnpm dev`), or an address to listen on that is not loopback. The production
 * build that `pnpm start` serves and the development server of `pnpm dev` pass alike: what
 * matters is where the server listens, not how it was built. The check in front of the server
 * also refuses every connection that reached a non-loopback address of this computer
 * (scripts/soldeck/front-check.mjs), and the wrapper that starts Next.js passes the address it
 * listens on here (scripts/soldeck/next-dev.mjs). Reads server settings only, never
 * caller-controlled request headers (Host, X-Forwarded-*). Nothing here can widen access.
 */
export function assertLocalOnlyConfiguration(env: NodeJS.ProcessEnv = process.env): void {
  const nodeEnv = (env.NODE_ENV ?? '').trim().toLowerCase();
  // Every server needs the check in front of it, whatever NODE_ENV says: `NODE_ENV=test next dev`
  // is a server too. Only a test runner, which serves nothing, runs app code without it, and only
  // as a test (NODE_ENV unset or `test`).
  if (!frontCheckInPlace() && !(isTestRunner() && (nodeEnv === '' || nodeEnv === 'test'))) {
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

/**
 * The port in the address the browser opened (`Host`), or the scheme's default port when the
 * address names none: what tells two Soldecks on one computer apart for the browser, whose cookies
 * ignore the port. Call it after `assertLocalRequest` (or `checkThisComputerAndUser`) passed.
 */
export function browserPort(request: Request): string {
  const host = hostOf(request) ?? '';
  const port = LOCAL_HOST_PATTERN.exec(host)?.[1];
  if (port) return port;
  try {
    return new URL(request.url).protocol === 'https:' ? '443' : '80';
  } catch {
    return '80';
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
 * The development server's own addresses
 * --------------------------------------------------------------------------------------------- */

export const DEV_SERVER_ADDRESS_MESSAGE =
  "This address belongs to the web server behind Soldeck. Only Soldeck's own pages use it.";
export const DEV_SERVER_TOOL_MESSAGE =
  `Soldeck keeps this developer tool of its web server switched off. To work on Soldeck's own code, set ${DEV_TOOLS_SETTING}=1 and restart Soldeck.`;

/**
 * Why a request to an address of the development server's own is refused, or null when it may go
 * on to the other checks (`target` is the address as it arrived; null too for every address that
 * is not the development server's own).
 *
 * Soldeck lets a page view through when no other page started it: a typed address, a bookmark, a
 * link clicked in a mail or chat program. That is safe only because a page view changes nothing,
 * and the development server's helpers break that: one opens the Node debugger on a plain `GET`,
 * one starts an editor program. So for these addresses the rule is the other way round. They are
 * used by the scripts of Soldeck's own pages and by nothing else, and the browser says so in
 * headers a page cannot set: `Sec-Fetch-Site: same-origin`, or for a websocket (where some
 * browsers send no `Sec-Fetch-*`) an `Origin` that is Soldeck's own. A request that does not say
 * so, or that is a page view, is refused whatever key it carries. That covers a link from
 * anywhere, the "Continue" link, a redirect, and a command-line client.
 *
 * The two helpers that start something on this computer are refused altogether unless
 * `SOLDECK_DEV_TOOLS` asks for them. Files for the pages (`/_next/static/…`) are not covered:
 * reading one changes nothing.
 */
export function devServerRequestRefusal(request: Request, target: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const kind = devServerAddressKind(target);
  if (kind === null || kind === 'asset') return null;
  if (kind === 'tool' && !devToolsWanted(env)) return DEV_SERVER_TOOL_MESSAGE;
  const site = request.headers.get('sec-fetch-site')?.trim().toLowerCase();
  const mode = request.headers.get('sec-fetch-mode')?.trim().toLowerCase();
  const saysOwnPage = site ? site === 'same-origin' : Boolean(request.headers.get('origin')?.trim());
  if (!saysOwnPage || startedByAnotherPage(request)) return DEV_SERVER_ADDRESS_MESSAGE;
  if (mode === 'navigate' || isDocumentNavigation(request)) return DEV_SERVER_ADDRESS_MESSAGE;
  return null;
}

/* ---------------------------------------------------------------------------------------------
 * The access key
 * --------------------------------------------------------------------------------------------- */

export const ACCESS_LINK_REQUIRED_CODE = 'access_link_required';
export const ACCESS_KEY_UNAVAILABLE_CODE = 'access_key_unavailable';

export const ACCESS_LINK_REQUIRED_MESSAGE =
  'This browser is not linked to Soldeck. Open Soldeck in a browser tab and choose "Link this browser", or run pnpm access-link in the Soldeck folder and open the link it prints.';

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
  | { reason: 'access_link_required'; status: 401; message: string }
  | { reason: 'agent_door'; status: 401 | 403 | 405; message: string; code: AgentDoorCode };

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

/** The path and query of the request, as the caller wrote them. Null when the address cannot be read. */
function targetOf(request: Request): string | null {
  try {
    const url = new URL(request.url);
    return `${url.pathname}${url.search}`;
  } catch {
    return null;
  }
}

/** True for the one address that needs no cookie: where a browser gets it. */
export function isAccessLinkPath(pathname: string): boolean {
  return pathname === ACCESS_LINK_PATH;
}

/**
 * The connection a request signed by a command-line tool of this user names
 * (`signAccessRequest`), or null when the request carries no good signature. Throws
 * `AccessKeyError` when the key cannot be read.
 */
export function signedRequestConnection(request: Request): string | null {
  const header = request.headers.get(ACCESS_SIGNATURE_HEADER);
  if (header === null) return null;
  const target = targetOf(request);
  if (target === null) return null;
  return signedAccessRequestConnection(header, readOrCreateAccessKey(), { method: request.method, target });
}

/**
 * True when the request is this user's: it carries the access key as a cookie (a browser), or a
 * signature made with the key for this very request (`pnpm start`, `pnpm doctor`). Throws
 * `AccessKeyError` when the key cannot be read.
 */
export function requestCarriesAccessKey(request: Request): boolean {
  if (cookieCarriesKey(request.headers.get('cookie'), readOrCreateAccessKey())) return true;
  return signedRequestConnection(request) !== null;
}

export interface LocalCheckOptions {
  /**
   * True for the one address that needs no key. Only the check in front of the server says so,
   * for the literal address of a plain request (front-check.ts). Everything else leaves it out,
   * so nothing behind that check can be reached without the key under any address.
   */
  needsNoKey?: boolean;
  /**
   * True for the agent address only (`AGENT_DOOR_PATH`): the request must then carry a valid agent
   * key and nothing of a browser or of this user's own key (`agentDoorRefusal`), instead of the
   * access key. The check in front of the server says so for the literal address only, the proxy
   * for that path, and `apiRoute` only for the one route that opts in (`agentDoor: true`). Without
   * it, a request that carries an `Authorization` header is refused, whatever else it carries.
   */
  agentDoor?: boolean;
}

/* ---------------------------------------------------------------------------------------------
 * The agent address
 * --------------------------------------------------------------------------------------------- */

/** The one address an agent key opens, matched as this exact text and nothing else. */
export const AGENT_DOOR_PATH = '/api/agent/mcp';

export type AgentDoorCode = 'agent_key_required' | 'agent_key_invalid' | 'agent_door_browser' | 'agent_key_not_here' | 'agent_door_method';

const AGENT_KEY_NOT_HERE_MESSAGE = 'This address does not take an Authorization header. An agent key opens the agent address only.';
const AGENT_DOOR_BROWSER_MESSAGE =
  'The agent address takes an agent key and nothing else: no cookie, no Origin, no Sec-Fetch headers, no Soldeck signature.';

function agentDoorRefused(status: 401 | 403 | 405, code: AgentDoorCode, message: string): LocalRefusal {
  return { reason: 'agent_door', status, code, message };
}

/**
 * The agent key a request presents, as `Authorization: Bearer soldeck_agent_…` (one header, the
 * scheme in any case), or null.
 */
function presentedAgentKey(request: Request): string | null {
  const match = /^bearer ([^\s,]+)$/i.exec(request.headers.get('authorization') ?? '');
  return match && AGENT_KEY_PATTERN.test(match[1]!) ? match[1]! : null;
}

/**
 * The record of the valid agent key of this install (`ownPort`) the request carries, or null. Reads
 * the key file each time. `unclaimed` also takes a key no install has claimed yet: the checks in
 * front of the agent address have no database to claim it with, and the agent address claims it
 * before it asks without (agent/door.ts).
 */
export function agentKeyOfRequest(request: Request, options: { unclaimed?: boolean } = {}): AgentKeyRecord | null {
  const presented = presentedAgentKey(request);
  return presented ? findAgentKeyByPresentedKey(presented, ownPort(), options) : null;
}

/**
 * What the agent address demands, after "this computer" and "not another page" passed:
 *
 * - nothing a browser or this user's own tools send: no `Cookie` at all, no `Origin`, no
 *   `Sec-Fetch-*` header, no Soldeck signature (403). Browsers send `Origin` with every POST that
 *   is not a plain form and `Sec-Fetch-*` with every request; MCP clients (Claude Code checked)
 *   send none of them;
 * - a valid agent key (401 without one);
 * - `POST` (405 otherwise; asked after the key, so the address says nothing to a caller without one).
 */
export function agentDoorRefusal(request: Request): LocalRefusal | null {
  const headers = request.headers;
  let browserHeader = headers.has('cookie') || headers.has('origin') || headers.has(ACCESS_SIGNATURE_HEADER);
  headers.forEach((_value, name) => {
    if (name.toLowerCase().startsWith('sec-fetch-')) browserHeader = true;
  });
  if (browserHeader) return agentDoorRefused(403, 'agent_door_browser', AGENT_DOOR_BROWSER_MESSAGE);
  if (!headers.has('authorization')) {
    return agentDoorRefused(401, 'agent_key_required', 'This address needs an agent key: Authorization: Bearer <key>.');
  }
  if (!agentKeyOfRequest(request, { unclaimed: true })) {
    return agentDoorRefused(401, 'agent_key_invalid', 'This agent key is not valid. It may have been revoked, or the access key was reset.');
  }
  if (request.method.toUpperCase() !== 'POST') return agentDoorRefused(405, 'agent_door_method', 'The agent address accepts POST only.');
  return null;
}

/**
 * The checks every request passes. Answers null when the request may go on, or why it is refused.
 *
 * 1. Soldeck serves this computer only, and the `Host` is a loopback name.
 * 2. A request another page started is not one from this user, whatever it carries and whatever
 *    address it names (`startedByAnotherPage`): a page view gets a page with one link to follow
 *    (`continuePage`), which then starts from Soldeck's own page, and anything else is refused
 *    with 403.
 * 3. The one address that needs no key is let through (`needsNoKey`, see `LocalCheckOptions`).
 * 4. The request carries the access key, or is signed with it.
 */
export function checkThisComputerAndUser(
  request: Request, env: NodeJS.ProcessEnv = process.env, options: LocalCheckOptions = {},
): LocalRefusal | null {
  try {
    assertLocalRequest(request, env);
  } catch (error) {
    if (error instanceof AuthConfigurationError) return { reason: 'configuration', status: 503, message: error.message };
    if (error instanceof AuthorizationError) return { reason: 'host', status: 403, message: error.message };
    throw error;
  }
  if (startedByAnotherPage(request)) {
    return isDocumentNavigation(request)
      ? { reason: 'access_link_required', status: 401, message: ACCESS_LINK_REQUIRED_MESSAGE }
      : { reason: 'cross_site', status: 403, message: CROSS_SITE_MESSAGE };
  }
  if (options.agentDoor === true) return agentDoorRefusal(request);
  // Nothing of Soldeck's own sends this header to Soldeck: here it can only be an agent key sent
  // to an address it does not open (or something sent by mistake). Refused before anything else,
  // the address that needs no key included.
  if (request.headers.has('authorization')) return agentDoorRefused(403, 'agent_key_not_here', AGENT_KEY_NOT_HERE_MESSAGE);
  if (options.needsNoKey === true) return null;
  try {
    if (requestCarriesAccessKey(request)) return null;
  } catch (error) {
    if (!(error instanceof AccessKeyError)) throw error;
    // Fail closed: without the key nobody can be told apart, so nobody gets in.
    return keyUnavailable(error);
  }
  return { reason: 'access_link_required', status: 401, message: ACCESS_LINK_REQUIRED_MESSAGE };
}

/** The refusal for a request whose key cannot be checked because the key cannot be read (503). */
export function accessKeyUnavailable(error: AccessKeyError): LocalRefusal {
  return keyUnavailable(error);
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

/* ---------------------------------------------------------------------------------------------
 * The pages a browser without the key gets
 *
 * They stand alone: an unlinked browser is given nothing from the app, so the styles are in the
 * page, in the app's own colours (apps/web/src/app/globals.css) and in its light and dark theme.
 * --------------------------------------------------------------------------------------------- */

const DARK_COLOURS = `--canvas: oklch(0.165 0.005 285.823); --card: oklch(0.21 0.006 285.885); --text: oklch(0.985 0 0);
  --muted: oklch(0.705 0.015 286.067); --soft: oklch(0.274 0.006 286.033); --border: oklch(1 0 0 / 18%); --input: oklch(1 0 0 / 38%);
  --primary: oklch(0.76 0.11 218); --primary-text: oklch(0.2 0.035 230); --solar: #f5b942; --solar-soft: rgba(245, 185, 66, 0.14);
  --info: #7fb2ff; color-scheme: dark;`;

const PAGE_STYLE = `:root { --canvas: oklch(0.985 0 0); --card: oklch(1 0 0); --text: oklch(0.141 0.005 285.823);
  --muted: oklch(0.552 0.016 285.938); --soft: oklch(0.967 0.001 286.375); --border: oklch(0.86 0.008 286.32); --input: oklch(0.65 0.012 286.32);
  --primary: oklch(0.52 0.105 223.128); --primary-text: oklch(0.984 0.019 200.873); --solar: #b66d11; --solar-soft: #fff5df;
  --info: #1d5fbf; color-scheme: light; }
html.dark { ${DARK_COLOURS} }
@media (prefers-color-scheme: dark) { html:not(.light) { ${DARK_COLOURS} } }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; font: 15px/1.55 "DM Sans", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  background: var(--canvas); color: var(--text); }
main { width: 100%; max-width: 31rem; margin: 0 auto; padding: 9vh 1rem 3rem; }
.brand { display: flex; align-items: center; gap: 0.6rem; margin: 0 0 1.1rem 0.15rem; font-weight: 600; font-size: 1.05rem; letter-spacing: -0.01em; }
.brand-mark { display: grid; place-items: center; width: 2.1rem; height: 2.1rem; border-radius: 0.55rem; background: var(--solar-soft); color: var(--solar); }
.card { background: var(--card); border: 1px solid var(--border); border-radius: 0.7rem; padding: 1.35rem 1.35rem 1.2rem; }
h1 { font-size: 1.2rem; line-height: 1.3; margin: 0 0 0.6rem; letter-spacing: -0.01em; }
h2 { font-size: 0.95rem; margin: 0 0 0.35rem; }
p { margin: 0 0 0.8rem; }
.muted { color: var(--muted); font-size: 0.86rem; }
.notice { margin: 0 0 1rem; padding: 0.6rem 0.75rem; border-radius: 0.45rem; border: 1px solid color-mix(in oklab, var(--info) 40%, transparent);
  background: color-mix(in oklab, var(--info) 10%, transparent); font-size: 0.9rem; }
code { font: 0.86em ui-monospace, "Geist Mono", SFMono-Regular, Consolas, monospace; background: var(--soft); padding: 0.12em 0.4em; border-radius: 0.3rem;
  overflow-wrap: anywhere; }
.button { display: inline-flex; align-items: center; justify-content: center; min-height: 2.5rem; padding: 0 1.1rem; border: 0; border-radius: 0.45rem;
  background: var(--primary); color: var(--primary-text); font: inherit; font-weight: 600; text-decoration: none; cursor: pointer; }
.button:hover { filter: brightness(1.07); }
.button.plain { background: transparent; color: var(--text); border: 1px solid var(--border); font-weight: 500; }
.button:focus-visible, input:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
form { margin: 0; }
.other { margin-top: 1.2rem; padding-top: 1.05rem; border-top: 1px solid var(--border); }
.row { display: flex; gap: 0.5rem; flex-wrap: wrap; }
input[type=text] { flex: 1 1 12rem; min-width: 0; min-height: 2.5rem; padding: 0 0.7rem; border: 1px solid var(--input); border-radius: 0.45rem;
  background: var(--card); color: var(--text); font: inherit; }
.foot { margin: 1rem 0.15rem 0; }`;

/** The app's sun mark (apps/web/src/app/icon.svg). */
const BRAND = `<div class="brand"><span class="brand-mark"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg></span><span>Soldeck</span></div>`;

/** The theme the user chose in the app, when this browser was linked before (same key as the app's own layout). */
const THEME_SCRIPT = "try{var t=localStorage.getItem('soldeck-theme');if(t==='dark'||t==='light')document.documentElement.className=t;}catch(e){}";

interface HtmlPageOptions {
  script?: string;
  refresh?: { seconds: number; to: string };
  /**
   * True for a page with forms that post to Soldeck. Such a page is sent with
   * `Referrer-Policy: same-origin`: under `no-referrer` a browser sends `Origin: null` with the
   * page's own forms, and Soldeck would refuse them as coming from another page. A page with forms
   * must never be served at an address that holds a one-time link.
   */
  hasForms?: boolean;
}

function htmlPage(status: number, title: string, body: string, options: HtmlPageOptions = {}): Response {
  const nonce = newNonce();
  const refresh = options.refresh ? `<meta http-equiv="refresh" content="${options.refresh.seconds};url=${escapeHtml(options.refresh.to)}">\n` : '';
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
${refresh}<title>${escapeHtml(title)}</title>
<style nonce="${nonce}">
${PAGE_STYLE}
</style>
<script nonce="${nonce}">${THEME_SCRIPT}</script>
</head>
<body>
<main>
${BRAND}
<div class="card">
<h1>${escapeHtml(title)}</h1>
${body}
</div>
</main>
${options.script ? `<script nonce="${nonce}">${options.script}</script>\n` : ''}</body>
</html>
`;
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': NO_STORE,
      // Nothing from the app, and nothing from anywhere else: this page stands alone. Its forms go to Soldeck only.
      'Content-Security-Policy':
        `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'self'; ${FRAME_ANCESTORS_NONE}`,
      // The address of this page may hold a one-time link that is not used yet, so it is told to
      // nobody: not to another site, and not to Soldeck's own server in a `Referer` either.
      'Referrer-Policy': options.hasForms ? 'same-origin' : 'no-referrer',
    },
  });
}

/** The address to continue to: this server only, never another site. */
function localAddress(request: Request): string {
  return safeLocalPath(targetOf(request));
}

/** What the page says about what just happened. Fixed sentences: nothing a caller sends is shown. */
export const NOT_LINKED_NOTICES = {
  used: 'That link was already used, or it is older than 10 minutes.',
  opened: 'Soldeck opened a new tab in the default browser of the user account it runs under. Carry on there.',
  elsewhere: 'No new tab, or it opened in another browser? Use a link from the terminal instead, as described below.',
  wait: 'Soldeck opened a tab a short while ago. Look for it in your default browser, or use a link from the terminal, as described below.',
  unavailable: 'Soldeck could not open a browser on this computer. Use a link from the terminal instead, as described below.',
} as const;
export type NotLinkedNotice = keyof typeof NOT_LINKED_NOTICES;

/** The form field names of the page's two forms, which post to the access address (access-address.ts). */
export const ACCESS_FORM = { action: 'do', open: 'open', paste: 'link', link: 'link', next: ACCESS_NEXT_PARAM, notice: 'notice' } as const;

export const NOT_LINKED_TITLE = 'Link this browser to Soldeck';

export interface NotLinkedPageOptions {
  /** Where the browser goes once it is linked: a path inside Soldeck. */
  next?: string;
  notice?: NotLinkedNotice;
  /** Look once more, a few seconds from now: set after the button opened a tab. */
  lookAgainAt?: string;
}

/**
 * The page a browser without the key gets, however it arrived: what is happening, in two
 * sentences, and one button, "Link this browser".
 *
 * The button does not hand over anything. It asks Soldeck to open a one-time link in the default
 * browser of the operating-system user who runs Soldeck: the person at that user's desktop gets a
 * linked tab, and anybody else who pressed it gets nothing. Below it is the way that always works:
 * a link from the terminal, pasted into the field.
 */
export function notLinkedPage(options: NotLinkedPageOptions = {}): Response {
  const next = safeLocalPath(options.next ?? '/');
  const hidden = `<input type="hidden" name="${ACCESS_FORM.next}" value="${escapeHtml(next)}">`;
  const canOpen = browserOpener().unavailable() === null && ownOrigin() !== null;
  const notice = options.notice ? `<p class="notice" role="status">${escapeHtml(NOT_LINKED_NOTICES[options.notice])}</p>\n` : '';
  const button = canOpen ? `<form method="post" action="${ACCESS_LINK_PATH}">
<input type="hidden" name="${ACCESS_FORM.action}" value="${ACCESS_FORM.open}">${hidden}
<p><button class="button" type="submit">Link this browser</button></p>
<p class="muted">A new tab opens in the default browser of the user account that runs Soldeck. Nobody else gets in this way.</p>
</form>` : '';
  const paste = `<div class="${button ? 'other' : ''}">
<h2>${button ? 'No new tab, or the wrong browser?' : 'Link it with a link from the terminal'}</h2>
<p class="muted">Run <code>pnpm access-link</code> in the Soldeck folder, or copy the link from the terminal where Soldeck runs. Paste it here.</p>
<form method="post" action="${ACCESS_LINK_PATH}">
<input type="hidden" name="${ACCESS_FORM.action}" value="${ACCESS_FORM.paste}">${hidden}
<div class="row"><input type="text" name="${ACCESS_FORM.link}" aria-label="One-time link from the terminal" placeholder="${escapeHtml(ownOrigin() ?? 'http://127.0.0.1:3000')}${ACCESS_LINK_PATH}?link=…" autocomplete="off" autocapitalize="off" spellcheck="false" required>
<button class="button${button ? ' plain' : ''}" type="submit">Use this link</button></div>
</form>
</div>`;
  return htmlPage(401, NOT_LINKED_TITLE, `${notice}<p>Soldeck acts as your Google account, so it answers only a browser you have linked. This browser is not linked yet.</p>
${button}
${paste}`, { hasForms: true, ...(options.lookAgainAt ? { refresh: { seconds: 4, to: options.lookAgainAt } } : {}) });
}

export const CONTINUE_TITLE = 'Continue to Soldeck';

/** The most of an address the "Continue" page shows; the rest is left out. */
const SHOWN_ADDRESS_LENGTH = 160;

/** Runs only when the one link of the "Continue" page is chosen: follows it in place of this page. */
export const CONTINUE_SCRIPT = "document.querySelector('a.button').addEventListener('click',function(event){event.preventDefault();location.replace(this.href);});";

function shownAddress(path: string): string {
  if (path === '/') return 'the start page';
  const text = path.length > SHOWN_ADDRESS_LENGTH ? `${path.slice(0, SHOWN_ADDRESS_LENGTH)}…` : path;
  return `<code>${escapeHtml(text)}</code>`;
}

/**
 * The page for a page view that another page or program started. Soldeck answers such a request
 * with nothing of its own, whatever it carries: the browser may be linked or not, and a request
 * that did not start in Soldeck cannot show which. The one link on the page leads to `target`, a
 * path inside Soldeck and never an address of the development server's own (`safeLocalPath`), and
 * following it is a request Soldeck's own page started. The page says where the link leads, so
 * the choice is an informed one, and nothing follows it automatically. A one-time link is named as
 * what it does; its ticket is not shown.
 *
 * Choosing the link puts the next page in this page's place in the browser history
 * (`CONTINUE_SCRIPT`), so the address of this page, which may hold a one-time link, is not kept
 * there. The script does nothing until the link is chosen; without scripts the link is a plain link.
 */
function continuePage(target: string, linkThenTo?: string): Response {
  const leadsTo = linkThenTo === undefined
    ? `It leads to ${shownAddress(target)}.`
    : `It links this browser to Soldeck, and then opens ${shownAddress(linkThenTo)}.`;
  return htmlPage(401, CONTINUE_TITLE, `<p>This link to Soldeck was opened from another page or program. Soldeck answers only what starts in Soldeck itself, so continue from here.</p>
<p>${leadsTo}</p>
<p><a class="button" href="${escapeHtml(target)}">Continue</a></p>
<p class="muted">Not what you meant to open? Close this tab.</p>`, { script: CONTINUE_SCRIPT });
}

/** The one-time link in `url` when `url` is one: as a path inside Soldeck, and where it goes afterwards. Its ticket is not checked here. */
function oneTimeLinkPath(url: URL | null): { path: string; next: string } | null {
  const ticket = url && url.pathname === ACCESS_LINK_PATH ? url.searchParams.get('link') : null;
  if (!ticket || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) return null;
  const next = safeLocalPath(url!.searchParams.get(ACCESS_NEXT_PARAM));
  return { path: `${ACCESS_LINK_PATH}?link=${ticket}${next === '/' ? '' : `&${ACCESS_NEXT_PARAM}=${encodeURIComponent(next)}`}`, next };
}

/** The page for a browser coming back from GitHub without the cookie: loads the same address again, once. */
function returnPage(request: Request): Response {
  const url = new URL(request.url);
  url.searchParams.set(RETURN_MARKER, '1');
  const target = `${url.pathname}${url.search}`;
  return htmlPage(401, 'Returning to Soldeck', `<p>One moment.</p>
<p><a class="button" id="continue" href="${escapeHtml(target)}">Continue</a></p>`,
  { script: "location.replace(document.getElementById('continue').href);" });
}

/* ---------------------------------------------------------------------------------------------
 * Opening a link in the browser of the user who runs Soldeck
 * --------------------------------------------------------------------------------------------- */

/** What opens a browser for the "Link this browser" button. Tests put a stand-in here. */
export interface BrowserOpener {
  /** Why no browser can be opened from this process, or null when one can. */
  unavailable(): 'off' | 'no_desktop' | null;
  /** True when the program that opens `url` was started. Never throws. */
  open(url: string): Promise<boolean>;
}

const REAL_OPENER: BrowserOpener = {
  unavailable: () => browserOpeningUnavailable(process.env),
  open: url => openInBrowser(url),
};

interface OpenState { lastAt: number; tabs: number }
const openHolder = globalThis as typeof globalThis & { __soldeckBrowserOpener?: BrowserOpener; __soldeckOpenState?: OpenState };

function browserOpener(): BrowserOpener {
  return openHolder.__soldeckBrowserOpener ?? REAL_OPENER;
}

/** Tests: a stand-in for the program that opens a browser (null puts the real one back), and a fresh rate limit. */
export function setBrowserOpenerForTests(opener: BrowserOpener | null): void {
  openHolder.__soldeckBrowserOpener = opener ?? undefined;
  openHolder.__soldeckOpenState = undefined;
}

/** The shortest time between two tabs Soldeck opens. It doubles with every tab, up to `OPEN_WAIT_MAX_MS`. */
export const OPEN_WAIT_MS = 20_000;
export const OPEN_WAIT_MAX_MS = 15 * 60_000;
/** After this long without a tab, the wait starts again from the shortest. Longer than the longest wait. */
export const OPEN_QUIET_MS = 60 * 60_000;

/**
 * Opens a fresh one-time link in the default browser of the operating-system user who runs
 * Soldeck, for a press of "Link this browser". `next` is where that tab goes once it is linked.
 *
 * The link never goes back to whoever asked: this only says whether a tab was opened. Anybody who
 * can reach the port can ask, the key is not needed, so it is limited, and the limit counts tabs
 * and nothing else: after a tab, a wait of 20 seconds, which doubles with every further tab up to
 * 15 minutes, and starts again from 20 seconds only after an hour without a tab. What happens to a
 * tab or its link afterwards changes nothing: a link that was used, by a browser that was linked
 * already or not, does not shorten the wait. (It once did, and on a system where the opened tab
 * uses its link at once, every press cleared the limit.) A press that is refused does not lengthen
 * the wait either. The limit is on the button only: a link from the terminal, pasted into the
 * field, always works, so nobody without the key can keep the user out by pressing the button.
 *
 * The address in the link is the server's own, never one the request named.
 */
export async function openLinkInBrowser(next: string, now: number = Date.now()): Promise<'opened' | 'wait' | 'unavailable'> {
  const opener = browserOpener();
  const origin = ownOrigin();
  if (opener.unavailable() !== null || !origin) return 'unavailable';
  const state = openHolder.__soldeckOpenState;
  // A clock that was set back counts as time passed, so it cannot hold the button for long.
  const since = state ? Math.abs(now - state.lastAt) : Infinity;
  const tabs = state && since < OPEN_QUIET_MS ? state.tabs : 0;
  if (tabs > 0 && since < Math.min(OPEN_WAIT_MS * 2 ** (tabs - 1), OPEN_WAIT_MAX_MS)) return 'wait';
  // Counted before the tab opens, so two presses at the same moment open one.
  openHolder.__soldeckOpenState = { lastAt: now, tabs: tabs + 1 };
  let url: string;
  try {
    url = accessLinkUrl(origin, createAccessLinkTicket().ticket, next);
  } catch {
    return 'unavailable';
  }
  return await opener.open(url) ? 'opened' : 'unavailable';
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
 * The port this server listens on (`rememberServerAddress`), or null before the first request. It
 * tells this install's agent keys from those of another Soldeck of this user (agent-keys.ts).
 */
export function ownPort(): number | null {
  return linkHolder.__soldeckServerAddress?.port ?? null;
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
 * the "link this browser" page for a page view, the JSON error for an API address, plain text
 * otherwise.
 */
export function localRefusalResponse(request: Request, refusal: LocalRefusal, pathname: string = pathnameOf(request)): Response {
  if (refusal.reason === 'access_link_required' && isDocumentNavigation(request)) {
    let url: URL | null = null;
    try {
      url = new URL(request.url);
    } catch {
      // No readable address: the page then leads to the start page.
    }
    if (BROWSER_RETURN_PATHS.includes(pathname) && url && !url.searchParams.has(RETURN_MARKER)) return returnPage(request);
    // A page view another page started gets no new link in the terminal and no answer of Soldeck's
    // own: one link to follow from here. A one-time link that came this way is used by following it.
    if (startedByAnotherPage(request)) {
      const link = oneTimeLinkPath(url);
      return link ? continuePage(link.path, link.next) : continuePage(localAddress(request));
    }
    printAccessLinkOnce();
    return notLinkedPage({ next: localAddress(request) });
  }
  const code = refusal.reason === 'access_link_required' ? ACCESS_LINK_REQUIRED_CODE
    : refusal.reason === 'access_key_unavailable' ? ACCESS_KEY_UNAVAILABLE_CODE
      : refusal.reason === 'agent_door' ? refusal.code : undefined;
  if (isApiPath(pathname) || code) {
    return Response.json({ error: refusal.message, ...(code ? { code } : {}) }, {
      status: refusal.status, headers: { 'Cache-Control': NO_STORE, ...(refusal.status === 405 ? { Allow: 'POST' } : {}) },
    });
  }
  return new Response(`${refusal.message}\n`, {
    status: refusal.status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': NO_STORE },
  });
}
