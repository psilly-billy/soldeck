/**
 * `/api/access`: the one address that needs no access key, because it is where a browser gets it.
 *
 * It is answered here, by the check in front of the server (front-check.ts), and never reaches
 * Next.js: nothing behind that check has an exemption from the key, and a caller without the key
 * cannot make the development server write a line per request to the terminal.
 *
 * What it answers, all of it only for this computer and never for a request another page started:
 *
 * - `GET ?link=<ticket>[&next=<path>]`: a one-time link. A good ticket gives the browser the key as
 *   a cookie and sends it to `next` (the start page when left out). A ticket works once. Every
 *   answer to a link is a redirect, so no page is ever shown at an address that holds a ticket.
 * - `GET` with anything else: the "link this browser" page, or `next` when the browser is linked.
 * - `POST do=open`: the button on that page. Soldeck opens a fresh one-time link in the default
 *   browser of the operating-system user who runs it. The answer says only that a tab was opened:
 *   whoever pressed the button is given nothing.
 * - `POST do=link`: the field on that page, for a link pasted from the terminal.
 * - `GET ?proof=<challenge>` is answered by front-check.ts itself, which sees the connection.
 *
 * Every answer leaves here without the common security headers: the caller adds them.
 */
import {
  ACCESS_LINK_PATH, ACCESS_NEXT_PARAM, AccessKeyError, accessSetCookie, cookieCarriesKey, noteBrowserLinked, readOrCreateAccessKey,
  safeLocalPath, ticketFromPastedLink, redeemAccessLinkTicket,
} from '../../../packages/core/src/local-access-key';
import {
  ACCESS_FORM, accessKeyUnavailable, browserPort, isDocumentNavigation, localRefusalResponse, NOT_LINKED_NOTICES, notLinkedPage,
  openLinkInBrowser, printAccessLinkOnce, type NotLinkedNotice,
} from './local-access';

/** The most a form posted to the access address may be. */
export const ACCESS_FORM_LIMIT_BYTES = 8 * 1024;

function goTo(location: string, headers: Record<string, string> = {}): Response {
  return new Response(null, {
    status: 303, headers: { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', ...headers },
  });
}

/** The address of the "link this browser" page with a notice on it. */
export function noticeAddress(notice: NotLinkedNotice, next: string): string {
  const after = safeLocalPath(next);
  return `${ACCESS_LINK_PATH}?${ACCESS_FORM.notice}=${notice}${after === '/' ? '' : `&${ACCESS_NEXT_PARAM}=${encodeURIComponent(after)}`}`;
}

/**
 * Uses `ticket` for this browser. Null when the browser has no key and the ticket is wrong, used
 * or run out.
 *
 * A browser that is linked already goes on to `next`. Its ticket is used up all the same, so it
 * does not stay good for somebody else, and that is all: nothing is written to the terminal and
 * nothing else changes. Using a link never touches the limit on the "Link this browser" button
 * (`openLinkInBrowser`): that limit counts tabs, whatever becomes of their links.
 */
function linkWith(request: Request, ticket: string, key: string, next: string, linked: boolean): Response | null {
  const good = redeemAccessLinkTicket(ticket);
  if (linked) return goTo(next);
  if (!good) return null;
  // The ticket itself is never written anywhere.
  console.log('A browser was linked to Soldeck.');
  noteBrowserLinked(key);
  // The cookie is named for this port, so a Soldeck on another port with another key keeps its own.
  return goTo(next, { 'Set-Cookie': accessSetCookie(key, browserPort(request)) });
}

function keyOr503(request: Request): string | Response {
  try {
    return readOrCreateAccessKey();
  } catch (error) {
    if (!(error instanceof AccessKeyError)) throw error;
    return localRefusalResponse(request, accessKeyUnavailable(error));
  }
}

/** `GET /api/access…`, after the request passed the checks for this computer and for another page. */
export function answerAccessGet(request: Request): Response {
  const key = keyOr503(request);
  if (key instanceof Response) return key;
  const params = new URL(request.url).searchParams;
  const next = safeLocalPath(params.get(ACCESS_NEXT_PARAM));
  const linked = cookieCarriesKey(request.headers.get('cookie'), key);
  if (params.has('link')) {
    const answer = linkWith(request, params.get('link') ?? '', key, next, linked);
    if (answer) return answer;
    if (isDocumentNavigation(request)) printAccessLinkOnce();
    // The page is shown at an address of its own: a link, even a used one, does not stay in the address bar.
    return goTo(noticeAddress('used', next));
  }
  if (linked) return goTo(next);
  const notice = params.get(ACCESS_FORM.notice) ?? '';
  // After the button opened a tab, the page looks once more a few seconds later: when the tab opened
  // in this same browser, it is linked by then and this tab goes on by itself.
  if (notice === 'opened') return notLinkedPage({ next, notice, lookAgainAt: noticeAddress('elsewhere', next) });
  if (Object.hasOwn(NOT_LINKED_NOTICES, notice)) return notLinkedPage({ next, notice: notice as NotLinkedNotice });
  if (isDocumentNavigation(request)) printAccessLinkOnce();
  return notLinkedPage({ next });
}

/** `POST /api/access` with the fields of one of the two forms on the "link this browser" page. */
export async function answerAccessPost(request: Request, form: URLSearchParams): Promise<Response> {
  const key = keyOr503(request);
  if (key instanceof Response) return key;
  const next = safeLocalPath(form.get(ACCESS_FORM.next));
  const action = form.get(ACCESS_FORM.action);
  if (action === ACCESS_FORM.paste) {
    return linkWith(request, ticketFromPastedLink(form.get(ACCESS_FORM.link) ?? ''), key, next, cookieCarriesKey(request.headers.get('cookie'), key))
      ?? goTo(noticeAddress('used', next));
  }
  if (action === ACCESS_FORM.open) {
    if (cookieCarriesKey(request.headers.get('cookie'), key)) return goTo(next);
    // The answer names no link and no ticket: only what happened.
    return goTo(noticeAddress(await openLinkInBrowser(next), next));
  }
  return new Response('Soldeck did not understand this request.\n', {
    status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}
