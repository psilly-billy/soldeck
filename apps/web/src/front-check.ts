/**
 * The check in front of the whole web server.
 *
 * The Next.js development server answers some addresses of its own (`/__nextjs_…`, `/_next/mcp`,
 * the hot-reload websocket) before the proxy runs, so the proxy cannot protect them. One of them
 * starts the Node debugger. This check therefore runs on every request and every connection
 * upgrade before Next.js sees it: scripts/soldeck/front-check.mjs is loaded into the server
 * process before Next.js starts and calls `refuseBeforeTheServer` for each one.
 *
 * It asks the same question as the proxy, `apiRoute` and the pages, with the same function
 * (`checkThisComputerAndUser`): is the request for this computer, did Soldeck's own page (or no
 * page) start it, and does it carry the access key. A request that fails is answered here, with
 * the same answer the proxy would give. A request that passes goes on to Next.js unchanged, where
 * the proxy and the route check it again.
 *
 * Three things only this check can do, because it sees the request as it arrived:
 * - the one address that needs no key is recognised in its literal form, and only for a plain
 *   request (Next.js tidies the address before the proxy sees it);
 * - a request without a `Host` header is refused;
 * - it tells the app which address the server accepted the connection on, for the link the app
 *   prints, and answers `/api/access?proof=` so `pnpm start` and `pnpm doctor` can tell this
 *   server from another listener before they send the key (local-access-key.ts).
 *
 * Soldeck refuses to serve anything when this check is not in place (`frontCheckInPlace`,
 * local-access.ts), so a way of starting the server that leaves it out fails closed.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  ACCESS_LINK_PATH, ACCESS_PROOF_PARAM, AccessKeyError, accessProof, isAccessProofChallenge, readOrCreateAccessKey,
} from '../../../packages/core/src/local-access-key';
import { newRequestId } from './json-body';
import { ACCESS_KEY_UNAVAILABLE_MESSAGE, checkThisComputerAndUser, localRefusalResponse, rememberServerAddress } from './local-access';
import { applySecurityHeaders } from './security-headers';

/** Server events that hand over a request and a response. */
const RESPONSE_EVENTS = new Set(['request', 'checkContinue', 'checkExpectation']);
/** Server events that hand over a request and the bare connection. */
const SOCKET_EVENTS = new Set(['upgrade', 'connect']);

/** The events the check must see first. Everything else the server emits carries no request. */
export const CHECKED_SERVER_EVENTS: ReadonlySet<string> = new Set([...RESPONSE_EVENTS, ...SOCKET_EVENTS]);

/** `fetch` refuses to build a request with these; they are checked as a request that is not a page view. */
const METHODS_FETCH_REFUSES = new Set(['CONNECT', 'TRACE', 'TRACK']);

const STATUS_TEXT: Record<number, string> = {
  400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 500: 'Internal Server Error', 503: 'Service Unavailable',
};

function isApiAddress(pathname: string): boolean {
  return pathname === '/api' || pathname.startsWith('/api/');
}

function finish(answer: Response, kind: 'api' | 'page'): Response {
  applySecurityHeaders(answer.headers, kind);
  answer.headers.set('X-Request-Id', newRequestId());
  if (!answer.headers.has('Cache-Control')) answer.headers.set('Cache-Control', 'no-store');
  return answer;
}

/** Answers after which the connection stays open: the tool that asked for a proof sends its next request on it. */
const KEEPS_CONNECTION = new WeakSet<Response>();

function plainAnswer(status: number, text: string): Response {
  return finish(new Response(`${text}\n`, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }), 'api');
}

/**
 * The request as the checks read it: the method, the headers as Node.js parsed them (which is what
 * Next.js reads too) and the address. Null when the address is not a path on this server.
 */
function requestOf(message: IncomingMessage): Request | null {
  const target = message.url ?? '';
  // HTTP/1.0 allows a request without `Host`. Nothing on this computer sends one, and the check of the name needs it.
  if (typeof message.headers.host !== 'string') return null;
  // A path only. An address that names a server of its own (`GET http://other/…`) or `*` is nothing Soldeck serves.
  if (!target.startsWith('/')) return null;
  try {
    const headers = new Headers();
    for (const [name, value] of Object.entries(message.headers)) {
      if (value === undefined) continue;
      for (const one of Array.isArray(value) ? value : [value]) headers.append(name, one);
    }
    const method = (message.method ?? 'GET').toUpperCase();
    // The name in this address is never read: the checks look at the `Host` header.
    return new Request(`http://127.0.0.1${target}`, { method: METHODS_FETCH_REFUSES.has(method) ? 'POST' : method, headers });
  } catch {
    return null;
  }
}

/**
 * Null when the request may go on to Next.js, or the answer that refuses it.
 *
 * The one address that needs no key (where a browser gets it) is recognised in its literal form
 * only: `/api/access`, with or without a query, as a plain `GET` or `HEAD` request (`event` is
 * `request`: not a connection upgrade, not a request that asks to continue). Any other spelling
 * that a parser might read as the same address, and any other method, needs the key here.
 *
 * `GET /api/access?proof=<challenge>` is answered here and never reaches Next.js: see `proofAnswer`.
 */
export function frontCheck(message: IncomingMessage, env: NodeJS.ProcessEnv = process.env, event = 'request'): Response | null {
  const request = requestOf(message);
  if (!request) return plainAnswer(400, 'Soldeck did not understand this request.');
  const target = message.url ?? '';
  const isTheLink = event === 'request' && (target === ACCESS_LINK_PATH || target.startsWith(`${ACCESS_LINK_PATH}?`));
  const refusal = checkThisComputerAndUser(request, env, isTheLink ? ACCESS_LINK_PATH : '');
  if (refusal) return finish(localRefusalResponse(request, refusal), isApiAddress(new URL(request.url).pathname) ? 'api' : 'page');
  const prefix = `${ACCESS_LINK_PATH}?${ACCESS_PROOF_PARAM}=`;
  if (isTheLink && request.method === 'GET' && target.startsWith(prefix)) return proofAnswer(target.slice(prefix.length), message);
  return null;
}

/**
 * The answer to `GET /api/access?proof=<challenge>`: proof that this server holds the access key,
 * for a command-line tool that is about to send the key here (see `accessProof` in
 * packages/core/src/local-access-key.ts). Needs no key, like the link address: it gives nothing
 * away. The port in the proof is the one this connection was accepted on, as the operating system
 * reports it, so a program that only passes requests on to this server cannot use the answer.
 */
function proofAnswer(challenge: string, message: IncomingMessage): Response {
  const port = message.socket?.localPort;
  if (!isAccessProofChallenge(challenge) || !Number.isInteger(port)) return plainAnswer(400, 'Soldeck did not understand this request.');
  try {
    const answer = finish(Response.json({ proof: accessProof(readOrCreateAccessKey(), challenge, port as number) }), 'api');
    KEEPS_CONNECTION.add(answer);
    return answer;
  } catch (error) {
    if (!(error instanceof AccessKeyError)) throw error;
    return finish(Response.json({ error: ACCESS_KEY_UNAVAILABLE_MESSAGE }, { status: 503 }), 'api');
  }
}

async function sendOnResponse(answer: Response, message: IncomingMessage, response: ServerResponse): Promise<void> {
  const body = Buffer.from(await answer.arrayBuffer());
  response.statusCode = answer.status;
  answer.headers.forEach((value, name) => response.setHeader(name, value));
  response.setHeader('Content-Length', body.length);
  // Whatever the caller was still sending is not read into memory, and the connection is not used again.
  if (!KEEPS_CONNECTION.has(answer)) response.setHeader('Connection', 'close');
  response.end((message.method ?? '').toUpperCase() === 'HEAD' ? undefined : body);
  message.resume();
}

function sendOnSocket(answer: Response, socket: Duplex): void {
  const lines = [`HTTP/1.1 ${answer.status} ${STATUS_TEXT[answer.status] ?? 'Refused'}`];
  answer.headers.forEach((value, name) => {
    if (name !== 'content-type' && name !== 'content-length') lines.push(`${name}: ${value.replace(/[\r\n]+/g, ' ')}`);
  });
  lines.push('Connection: close', 'Content-Length: 0', '', '');
  socket.on('error', () => undefined);
  socket.end(lines.join('\r\n'), () => socket.destroy());
}

/**
 * Called for every event in `CHECKED_SERVER_EVENTS` before the server's own listeners. True when
 * the request was refused and answered here: Next.js must not see it. Never throws: when the check
 * itself fails, the request is refused.
 */
export function refuseBeforeTheServer(event: string, args: readonly unknown[]): boolean {
  const message = args[0] as IncomingMessage;
  let answer: Response | null;
  try {
    rememberServerAddress(message.socket?.localAddress, message.socket?.localPort);
    answer = frontCheck(message, process.env, event);
  } catch (error) {
    console.error('Soldeck could not check a request, so it was refused.', error);
    answer = plainAnswer(500, 'Soldeck could not check this request, so it was refused.');
  }
  if (!answer) return false;
  if (SOCKET_EVENTS.has(event)) {
    sendOnSocket(answer, args[1] as Duplex);
  } else {
    const response = args[1] as ServerResponse;
    sendOnResponse(answer, message, response).catch(() => response.destroy());
  }
  return true;
}
