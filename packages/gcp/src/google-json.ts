/**
 * The one reader of Google's answers. Every Google client in this package reads an answer's body
 * here, so the same body means the same thing in every module:
 *
 * - An empty body: `{}` for 204/205 (Cloud Storage answers a delete so); for any other success an
 *   invalid answer, because Google sends `{}` when it has nothing to say, and an empty 200 (a body
 *   cut off by a proxy) read as "nothing there" could show a wrong state; for a failure no error
 *   envelope (the HTTP status speaks).
 * - A body that is not a JSON object (a company proxy's or captive portal's own HTML page, with
 *   status 200 or 502; plain text; a JSON array or `null`) is "not JSON": for a success the
 *   caller's "invalid answer" error, for a failure no envelope (the HTTP status speaks).
 * - Google's error envelope (`{"error": {"code", "message", "status", "details", "errors"}}`) is
 *   returned as it is, for `explainGoogleRefusal`, `isTransientAnswer` and the module's own reasons.
 *
 * The body of a page that is not JSON is never kept or shown: it is not Google's, and it may hold
 * anything. tests/google-json-answers.test.ts holds every module to this; a guard there fails when
 * a module reads a Google answer's body itself.
 */
import type { GoogleErrorPayload } from './gcp-denied';

export type GoogleBody =
  | { kind: 'empty' }
  | { kind: 'json'; value: Record<string, unknown> }
  | { kind: 'not-json' };

/** A successful Google answer whose body is not a JSON object (for example a proxy's web page). */
export class GoogleInvalidAnswerError extends Error {
  constructor(readonly status: number, readonly empty = false) {
    super(`Google Cloud answered HTTP ${status} ${empty ? 'with an empty answer' : 'with something that is not JSON'}. `
      + 'A proxy or network sign-in page between this computer and Google Cloud may have answered instead. Try again; '
      + 'if it keeps happening, check the network this computer uses.');
    this.name = 'GoogleInvalidAnswerError';
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * Reads an answer's body once. A body that cannot be read (the connection dropped, the caller's
 * deadline passed) throws as `response.text()` does, so callers keep their own timeout handling.
 */
export async function readGoogleBody(response: Response): Promise<GoogleBody> {
  if (response.status === 204 || response.status === 205 || response.status === 304) {
    await response.body?.cancel().catch(() => {});
    return { kind: 'empty' };
  }
  const text = await response.text();
  if (!text.trim()) return { kind: 'empty' };
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? { kind: 'json', value } : { kind: 'not-json' };
  } catch {
    return { kind: 'not-json' };
  }
}

/**
 * The JSON object of a successful answer. `{}` for 204/205 (no content, as Cloud Storage answers a
 * delete). `GoogleInvalidAnswerError` for any other empty body and for a body that is not a JSON
 * object: Google sends `{}` for an empty answer, so an empty 200 was cut off or not sent by Google,
 * and reading it as "nothing there" could show a wrong state (billing off, no services).
 * A body that cannot be read throws as `response.text()` does.
 */
export async function readGoogleJson<T = Record<string, unknown>>(response: Response): Promise<T> {
  const body = await readGoogleBody(response);
  if (body.kind === 'json') return body.value as T;
  if (body.kind === 'empty' && (response.status === 204 || response.status === 205)) return {} as T;
  throw new GoogleInvalidAnswerError(response.status, body.kind === 'empty');
}

/**
 * Google's error envelope of a failed answer, or undefined: for an empty body, a body that is not
 * JSON, JSON without an `error` object, or a body that cannot be read. Never throws.
 */
export async function readGoogleError(response: Response): Promise<GoogleErrorPayload | undefined> {
  const body = await readGoogleBody(response).catch(() => ({ kind: 'empty' as const }));
  return body.kind === 'json' && isObject(body.value.error) ? body.value as GoogleErrorPayload : undefined;
}

/** The same, for a body already read as text (`settled` in transient-read.ts reads it once for all tries). */
export function parseGoogleError(text: string): GoogleErrorPayload | undefined {
  try {
    const value: unknown = text.trim() ? JSON.parse(text) : undefined;
    return isObject(value) && isObject(value.error) ? value as GoogleErrorPayload : undefined;
  } catch {
    return undefined;
  }
}
