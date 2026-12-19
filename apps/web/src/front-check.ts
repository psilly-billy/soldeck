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
 * Five things only this check can do, because it sees the request as it arrived:
 * - the development server's own addresses are let through only for the scripts of Soldeck's own
 *   pages, never for a page view, and its debugger and editor helpers not at all unless
 *   `SOLDECK_DEV_TOOLS` asks (`devServerRequestRefusal`, local-access.ts). So a link from anywhere,
 *   which is a page view, cannot start anything on this computer;
 * - the one address that needs no key (`/api/access`, where a browser gets it) is recognised in
 *   its literal form, and only for a plain `GET` or `POST` request. It is answered here
 *   (access-address.ts) and never handed to Next.js, so nothing behind this check has an exemption
 *   from the key;
 * - the agent address (`/api/agent/mcp`, local-access.ts) is recognised in its literal form only,
 *   and only there does an agent key take the place of the access key. Every other address
 *   refuses a request that carries an `Authorization` header, so no other spelling of the agent
 *   address reaches Next.js with an agent key;
 * - a request without a `Host` header is refused;
 * - it tells the app which address the server accepted the connection on, for the link the app
 *   prints, and answers `/api/access?proof=` so `pnpm start` and `pnpm doctor` can tell this
 *   server from another listener (local-access-key.ts);
 * - a request a command-line tool signed instead of sending the key is accepted only on the
 *   connection the signature names;
 * - a connection that is proven to come from a program of another operating-system user is
 *   refused, whatever it carries (loopback-peer.ts). The lookup runs once per connection, before
 *   anything else is checked.
 *
 * Soldeck refuses to serve anything when this check is not in place (`frontCheckInPlace`,
 * local-access.ts), so a way of starting the server that leaves it out fails closed.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  ACCESS_LINK_PATH, ACCESS_PROOF_PARAM, ACCESS_SIGNATURE_HEADER, accessConnectionName, AccessKeyError, accessProof, cookieCarriesKey,
  isAccessProofChallenge, noteBrowserLinked, readOrCreateAccessKey,
} from '../../../packages/core/src/local-access-key';
import { ACCESS_FORM_LIMIT_BYTES, answerAccessGet, answerAccessPost } from './access-address';
import { newRequestId } from './json-body';
import {
  ACCESS_KEY_UNAVAILABLE_MESSAGE, ACCESS_LINK_REQUIRED_MESSAGE, AGENT_DOOR_PATH, checkThisComputerAndUser, devServerRequestRefusal, isDocumentNavigation,
  localRefusalResponse, rememberServerAddress, signedRequestConnection,
} from './local-access';
import { type PeerLookup, type PeerVerdict, lookUpLoopbackPeer, peerOfConnection } from './loopback-peer';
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
  400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 413: 'Content Too Large', 500: 'Internal Server Error',
  503: 'Service Unavailable',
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

/** The connection `message` arrived on, as the text both ends make of it. Null when the system does not say. */
function connectionOf(message: IncomingMessage): string | null {
  const socket = message.socket;
  return accessConnectionName({
    serverAddress: socket?.localAddress, serverPort: socket?.localPort,
    clientAddress: socket?.remoteAddress, clientPort: socket?.remotePort,
  });
}

class FormTooLarge extends Error {}

/** The posted form of a request to the access address: at most `ACCESS_FORM_LIMIT_BYTES`, read as `name=value` pairs. */
function readForm(message: IncomingMessage): Promise<URLSearchParams> {
  return new Promise((resolve, reject) => {
    if (Number(message.headers['content-length']) > ACCESS_FORM_LIMIT_BYTES) {
      reject(new FormTooLarge());
      return;
    }
    const chunks: Buffer[] = [];
    let length = 0;
    message.on('data', (chunk: Buffer) => {
      length += chunk.length;
      if (length > ACCESS_FORM_LIMIT_BYTES) {
        message.removeAllListeners('data');
        reject(new FormTooLarge());
      } else {
        chunks.push(chunk);
      }
    });
    message.once('error', reject);
    message.once('aborted', () => reject(new Error('The request was cut off.')));
    message.once('end', () => resolve(new URLSearchParams(Buffer.concat(chunks).toString('utf8'))));
  });
}

/**
 * Null when the request may go on to Next.js, or the answer given here instead.
 *
 * The one address that needs no key (where a browser gets it) is recognised in its literal form
 * only: `/api/access`, with or without a query, as a plain `GET` or `POST` request (`event` is
 * `request`: not a connection upgrade, not a request that asks to continue). Any other spelling
 * that a parser might read as the same address, and any other method, needs the key here. The
 * address is answered here and is never handed to Next.js.
 */
export function frontCheck(message: IncomingMessage, env: NodeJS.ProcessEnv = process.env, event = 'request'): Response | Promise<Response> | null {
  const request = requestOf(message);
  if (!request) return plainAnswer(400, 'Soldeck did not understand this request.');
  const target = message.url ?? '';
  const method = (message.method ?? '').toUpperCase();
  const isTheAccessAddress = event === 'request' && (method === 'GET' || method === 'POST')
    && (target === ACCESS_LINK_PATH || target.startsWith(`${ACCESS_LINK_PATH}?`));
  // The agent address, as exactly this text: no query, no other spelling, a plain request. Any
  // other address refuses a request that carries an `Authorization` header (local-access.ts).
  const isTheAgentDoor = event === 'request' && target === AGENT_DOOR_PATH;
  // `requestOf` checks TRACE and TRACK as POST; the agent address accepts POST only, so it must see a method that is not.
  const checked = isTheAgentDoor && METHODS_FETCH_REFUSES.has(method) ? new Request(request, { method: 'PUT' }) : request;
  const refusal = checkThisComputerAndUser(checked, env, { needsNoKey: isTheAccessAddress, agentDoor: isTheAgentDoor });
  const kind = isApiAddress(new URL(request.url).pathname) ? 'api' : 'page';
  // Before a request is asked for the key: a page view of such an address gets no "Continue" page
  // and no "link this browser" page that would lead back to it. (When Soldeck cannot work at all,
  // or the request is not for this computer, it is told that instead.)
  if (!refusal || refusal.reason === 'cross_site' || refusal.reason === 'access_link_required') {
    const notForThis = devServerRequestRefusal(request, target, env);
    if (notForThis) return plainAnswer(403, notForThis);
  }
  if (refusal) return finish(localRefusalResponse(request, refusal), kind);
  if (isTheAccessAddress) {
    const prefix = `${ACCESS_LINK_PATH}?${ACCESS_PROOF_PARAM}=`;
    if (method === 'GET' && target.startsWith(prefix)) return proofAnswer(target.slice(prefix.length), message);
    if (method === 'GET') return finish(answerAccessGet(request), 'api');
    return readForm(message).then(form => answerAccessPost(request, form)).then(
      answer => finish(answer, 'api'),
      error => {
        if (error instanceof FormTooLarge) return plainAnswer(413, 'The request body is larger than this address accepts.');
        if (error instanceof AccessKeyError) return finish(Response.json({ error: ACCESS_KEY_UNAVAILABLE_MESSAGE }, { status: 503 }), 'api');
        return plainAnswer(400, 'Soldeck did not understand this request.');
      },
    );
  }
  return afterTheKey(request, message, kind);
}

/**
 * Two things for a request that carries the key or a signature, both of which need the key the
 * check has just read.
 *
 * A request that a command-line tool signed (it sends no key) is this user's only on the
 * connection the signature names: signed for another connection, it was passed on by something in
 * between, and is refused. And a page view with the key is remembered as "a browser is linked", so
 * `pnpm start` does not open another tab on its next start.
 */
function afterTheKey(request: Request, message: IncomingMessage, kind: 'api' | 'page'): Response | null {
  const signed = request.headers.has(ACCESS_SIGNATURE_HEADER);
  const pageView = isDocumentNavigation(request);
  if (!signed && !pageView) return null;
  const key = readOrCreateAccessKey();
  const byCookie = cookieCarriesKey(request.headers.get('cookie'), key);
  if (signed && !byCookie) {
    const named = signedRequestConnection(request);
    if (named === null || named !== connectionOf(message)) {
      return finish(localRefusalResponse(request, { reason: 'access_link_required', status: 401, message: ACCESS_LINK_REQUIRED_MESSAGE }), kind);
    }
  }
  if (byCookie && pageView) noteBrowserLinked(key);
  return null;
}

/**
 * The answer to `GET /api/access?proof=<challenge>`: proof that this server holds the access key,
 * for a command-line tool that asks whether this is the user's Soldeck (see `accessProof` in
 * packages/core/src/local-access-key.ts). Needs no key, like the rest of the address: it gives
 * nothing away. What is signed names the connection the question arrived on, both ends, as the
 * operating system reports them. A program that passes the question on to this server does so
 * over a connection of its own, so the answer it gets is no good to the tool that asked it.
 */
function proofAnswer(challenge: string, message: IncomingMessage): Response {
  const connection = connectionOf(message);
  if (!isAccessProofChallenge(challenge) || !connection) return plainAnswer(400, 'Soldeck did not understand this request.');
  try {
    const answer = finish(Response.json({ proof: accessProof(readOrCreateAccessKey(), challenge, connection) }), 'api');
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
  answer.headers.forEach((value, name) => {
    if (name !== 'set-cookie') response.setHeader(name, value);
  });
  const cookies = answer.headers.getSetCookie();
  if (cookies.length) response.setHeader('Set-Cookie', cookies);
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

/** The answer to a request from a program of another operating-system user. It names no user: that is for the terminal. */
export const OTHER_USER_MESSAGE = 'Soldeck serves only the user of this computer who runs it, so this request was refused.';

let peerLookup: PeerLookup = lookUpLoopbackPeer;

/** Tests: who the other end of a connection belongs to, instead of asking the system. Null puts the real lookup back. */
export function setPeerLookupForTests(lookup: PeerLookup | null): void {
  peerLookup = lookup ?? lookUpLoopbackPeer;
}

const peerNotes = globalThis as typeof globalThis & { __soldeckPeerRefusedAt?: number; __soldeckPeerUnavailableSaid?: boolean };

/** Tests: forget what was written to the terminal about the other end of connections. */
export function forgetReportedPeers(): void {
  peerNotes.__soldeckPeerRefusedAt = undefined;
  peerNotes.__soldeckPeerUnavailableSaid = undefined;
}

/**
 * Writes to the terminal what the caller is not told: that a program of another user was refused,
 * and which user (at most once a minute); or, once per process, that the lookup does not work
 * here, so Soldeck relies on the access key alone.
 */
function notePeer(verdict: PeerVerdict): void {
  if (verdict.status === 'other_user') {
    const last = peerNotes.__soldeckPeerRefusedAt;
    if (last !== undefined && Date.now() - last < 60_000) return;
    peerNotes.__soldeckPeerRefusedAt = Date.now();
    console.error(`Soldeck refused a connection from a program that runs as another user of this computer (${verdict.detail}), `
      + 'whatever it carried. Somebody else on this computer may hold your access key: run pnpm access-link --reset.');
  } else if (verdict.status === 'unavailable' && verdict.kind === 'failed' && !peerNotes.__soldeckPeerUnavailableSaid) {
    peerNotes.__soldeckPeerUnavailableSaid = true;
    console.error(`Soldeck cannot tell which user of this computer its connections come from: ${verdict.reason} `
      + 'It relies on the access key alone.');
  }
}

function send(answer: Response | Promise<Response>, event: string, args: readonly unknown[], failed: (error: unknown) => Response): void {
  const message = args[0] as IncomingMessage;
  if (SOCKET_EVENTS.has(event)) {
    // Only a plain request is ever answered later, so this one is at hand.
    sendOnSocket(answer as Response, args[1] as Duplex);
  } else {
    const response = args[1] as ServerResponse;
    Promise.resolve(answer).catch(failed).then(ready => sendOnResponse(ready, message, response)).catch(() => response.destroy());
  }
}

function failedCheck(error: unknown): Response {
  // Only what the error says and where it arose, never its other fields: Node puts the whole
  // address on an "Invalid URL" error, and an address can hold a one-time link.
  console.error('Soldeck could not check a request, so it was refused.', error instanceof Error ? error.stack ?? error.message : String(error));
  return plainAnswer(500, 'Soldeck could not check this request, so it was refused.');
}

/** The check once it is known who holds the other end of the connection. */
function checkWithPeer(verdict: PeerVerdict, event: string, args: readonly unknown[]): boolean {
  const message = args[0] as IncomingMessage;
  notePeer(verdict);
  let answer: Response | Promise<Response> | null;
  try {
    // Before everything else, the access address included: a program of another user gets nothing
    // here, not even a proof or a tab opened on the owner's desktop. A reset/closed socket or a
    // resource-exhausted lookup is also refused so it can never bypass the check and reach Next.js.
    if (verdict.status === 'other_user') {
      answer = plainAnswer(403, OTHER_USER_MESSAGE);
    } else if (verdict.status === 'refused') {
      answer = plainAnswer(verdict.statusCode, verdict.statusCode === 503
        ? 'Soldeck could not check who opened this connection, so it was refused.'
        : 'The connection closed before Soldeck could check who opened it.');
    } else if (message.socket && (message.socket.destroyed || (!message.socket.remoteAddress && verdict.status !== 'same_user'))) {
      try {
        (args[1] as { destroy?: () => void } | undefined)?.destroy?.();
      } catch {
        // The connection is gone already.
      }
      return true;
    } else {
      rememberServerAddress(message.socket?.localAddress, message.socket?.localPort);
      answer = frontCheck(message, process.env, event);
    }
  } catch (error) {
    answer = failedCheck(error);
  }
  if (!answer) return false;
  send(answer, event, args, failedCheck);
  return true;
}

/**
 * Called for every event in `CHECKED_SERVER_EVENTS` before the server's own listeners. True when
 * the request was refused and answered here: Next.js must not see it. Never throws, and a promise
 * it gives never rejects: when the check itself fails, the request is refused.
 *
 * A promise when the connection is new and the system takes a moment to say who holds its other
 * end (loopback-peer.ts); every later request over the same connection is answered at once. The
 * caller hands the request on to Next.js only when the promise gives false.
 */
export function refuseBeforeTheServer(event: string, args: readonly unknown[]): boolean | Promise<boolean> {
  let peer: PeerVerdict | Promise<PeerVerdict>;
  try {
    peer = peerOfConnection((args[0] as IncomingMessage | undefined)?.socket, peerLookup);
  } catch (error) {
    peer = { status: 'unavailable', reason: `The lookup failed (${error instanceof Error ? error.message : String(error)}).`, kind: 'failed' };
  }
  if (!(peer instanceof Promise)) return checkWithPeer(peer, event, args);
  return peer.then(verdict => checkWithPeer(verdict, event, args)).catch(() => {
    try {
      (args[1] as { destroy?: () => void } | undefined)?.destroy?.();
    } catch {
      // The connection is gone already.
    }
    return true;
  });
}
