/**
 * Request bodies: how much of one is read, and where the bytes of the request being handled are kept.
 *
 * `apiRoute` (api-route.ts) reads every request body once, up to a limit, and runs the handler
 * inside a request context that holds the bytes. The account-scope guard (project-scope.ts) reads
 * them from there, so it sees the body whatever its content type and whether or not the handler
 * has read it already.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';

/** The request header in which the proxy hands the request id it made to the route (it overwrites what a client sent). */
export const REQUEST_ID_HEADER = 'x-soldeck-request-id';
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,32}$/;

/** A short random id for one request: safe to show, and it says nothing about the request. */
export function newRequestId(): string {
  return randomBytes(6).toString('base64url');
}

/** The id the proxy made for this request, or a new one when there is none or it does not look like one. */
export function requestIdOf(request: Request): string {
  const sent = request.headers.get(REQUEST_ID_HEADER);
  return sent && REQUEST_ID_PATTERN.test(sent) ? sent : newRequestId();
}

/** The most a request body may be unless the route asks for more. */
export const DEFAULT_BODY_LIMIT_BYTES = 64 * 1024;
/** No route may ask for more than this. */
export const MAX_BODY_LIMIT_BYTES = 1024 * 1024;

/**
 * The body limit of the Secrets route. Secret Manager takes a value of up to 64 KiB, and JSON can
 * write one byte as six (`\u0001`), so the largest value is up to 384 KiB as sent, plus the name
 * and bindings. Over the limit the answer names the value limit, which is the one the user meets.
 */
export const SECRET_BODY_LIMIT_BYTES = 512 * 1024;
export const SECRET_BODY_TOO_LARGE = 'A Secret value can be at most 64 KiB.';

/**
 * The body limit of the routes that carry a Service's or Job's environment variables (Services, Jobs
 * and GitHub deploy). Soldeck takes up to 100 variables of up to 32 KiB each and 512 KiB together
 * (`WORKLOAD_ENV_LIMITS`), counted as JSON writes them, so the largest valid set fits with room for
 * the other settings. The most any route may take.
 */
export const WORKLOAD_BODY_LIMIT_BYTES = MAX_BODY_LIMIT_BYTES;
export const WORKLOAD_BODY_TOO_LARGE = 'These settings are larger than 1 MiB, the most Soldeck takes in one request. '
  + 'Make the environment variables shorter, or keep a large value in a Secret.';

function sizeText(bytes: number): string {
  return bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0 ? `${bytes / (1024 * 1024)} MiB` : `${bytes / 1024} KiB`;
}

/** The request body is larger than the limit (HTTP 413). */
export class RequestBodyTooLarge extends Error {
  readonly status = 413;
  readonly limit: number;

  constructor(limit: number, message = `The request body is larger than ${sizeText(limit)}, the most this address accepts.`) {
    super(message);
    this.name = 'RequestBodyTooLarge';
    this.limit = limit;
  }
}

export class JsonBodyTooLarge extends RequestBodyTooLarge {
  constructor(limit: number) {
    super(limit, `The JSON request body exceeds ${limit / 1024} KiB.`);
    this.name = 'JsonBodyTooLarge';
  }
}

/** The request body is missing or is not valid JSON (HTTP 400). */
export class InvalidJsonBody extends Error {
  readonly status = 400;

  constructor(message = 'Invalid JSON body.') {
    super(message);
    this.name = 'InvalidJsonBody';
  }
}

/** What `apiRoute` keeps about the request it is handling. */
export interface RequestContext {
  /** Short, random, safe to show: it names this request in the answer and in the server console. */
  requestId: string;
  method: string;
  /** The address as it arrived, with its query. */
  url: string;
  /** The whole request body as it arrived; empty when there was none. */
  body: Uint8Array;
  contentType: string | null;
}

// One store per process, also across the copies of this module a development server may load.
const holder = globalThis as typeof globalThis & { __soldeckRequestContext?: AsyncLocalStorage<RequestContext> };
const storage = holder.__soldeckRequestContext ??= new AsyncLocalStorage<RequestContext>();

/** Runs `run` as the handling of one request. */
export function runInRequestContext<T>(context: RequestContext, run: () => T): T {
  return storage.run(context, run);
}

/** The request being handled, or undefined outside `apiRoute` (a page render, a unit test calling a module function). */
export function currentRequestContext(): RequestContext | undefined {
  return storage.getStore();
}

/**
 * Reads a body stream to its end and returns the bytes, or throws `tooLarge()` as soon as more
 * than `limit` bytes arrived. `Content-Length` is not trusted: the bytes are counted.
 */
export async function readStreamWithLimit(
  body: ReadableStream<Uint8Array> | null, limit: number, tooLarge: () => Error = () => new RequestBodyTooLarge(limit),
): Promise<Uint8Array<ArrayBuffer>> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        void reader.cancel().catch(() => undefined);
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Refuses to read a body a second time. A body can be read once; a handler that reads it again
 * (`request.text()`, then JSON) has a mistake of its own, which must not be answered as if the
 * caller had sent bad JSON. A plain `Error`: it is answered as an unexpected error and logged.
 */
function assertBodyNotReadBefore(request: Request): void {
  if (request.bodyUsed || request.body?.locked) {
    throw new Error('The request body was already read. A handler can read the body only once.');
  }
}

/**
 * The JSON in `bytes`. Bytes that are not UTF-8, and text that is not JSON, are `InvalidJsonBody` (400).
 * The value has the type `JSON.parse` gives it; callers check its shape.
 */
function parseJsonBytes(bytes: Uint8Array) {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new InvalidJsonBody();
  }
}

/** The request's JSON body, at most `limit` bytes. Throws `JsonBodyTooLarge` (413) or `InvalidJsonBody` (400). */
export async function readJsonBody(request: Request, limit = DEFAULT_BODY_LIMIT_BYTES) {
  if (Number(request.headers.get('content-length')) > limit) throw new JsonBodyTooLarge(limit);
  if (!request.body) throw new InvalidJsonBody();
  assertBodyNotReadBefore(request);
  let bytes: Uint8Array;
  try {
    bytes = await readStreamWithLimit(request.body, limit, () => new JsonBodyTooLarge(limit));
  } catch (error) {
    if (error instanceof JsonBodyTooLarge) throw error;
    throw new InvalidJsonBody();
  }
  return parseJsonBytes(bytes);
}

/**
 * Reads and parses the request's JSON body. Throws `InvalidJsonBody` (400) when it is missing or
 * is not valid JSON in UTF-8: the same reading as `readJsonBody`, without a limit of its own
 * (inside `apiRoute` the body is already limited).
 */
export async function requestJson(request: Request): Promise<unknown> {
  if (!request.body) throw new InvalidJsonBody();
  assertBodyNotReadBefore(request);
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await request.arrayBuffer());
  } catch {
    // The body could not be received (the caller went away).
    throw new InvalidJsonBody();
  }
  return parseJsonBytes(bytes);
}
