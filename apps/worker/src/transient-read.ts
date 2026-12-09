/**
 * Reads from Google Cloud that are safe to repeat. Google answers 429 when a per-minute quota is
 * used up and 5xx when a server is briefly unavailable; both pass within seconds. A read that
 * failed that way is tried again a few times after a short wait, instead of failing the step it
 * belongs to. Anything else (403, 404, 409, a credentials error) is answered at once.
 */

/** Waits before the second, third and fourth try: 2 s, 5 s, 10 s (17 s in all, plus Retry-After when Google asks for longer). */
export const TRANSIENT_READ_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000];
/** Longest wait a Retry-After header can ask for. */
const MAX_RETRY_AFTER_MS = 30_000;
const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

export interface TransientReadOptions {
  delaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
}

export const isTransientStatus = (status: number) => TRANSIENT_STATUSES.has(status);

/** A network failure or a timeout of the request itself (fetch rejects with TypeError, AbortError or TimeoutError). */
function transientFailure(error: unknown) {
  return error instanceof TypeError || (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'));
}

function retryAfterMs(response: Response): number | null {
  const header = response.headers.get('retry-after');
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  const date = Date.parse(header);
  return Number.isNaN(date) ? null : Math.min(Math.max(date - Date.now(), 0), MAX_RETRY_AFTER_MS);
}

/**
 * Sends a read and returns its answer, trying again after 429, 5xx, a network error or a timeout.
 * `send` must build a new request each time (a request body or signal cannot be reused). The last
 * answer is returned as it is, so the caller's own error message still names its HTTP status.
 */
export async function readWithRetry(send: () => Promise<Response>, options: TransientReadOptions = {}): Promise<Response> {
  const delays = options.delaysMs ?? TRANSIENT_READ_DELAYS_MS;
  const sleep = options.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt += 1) {
    let response: Response;
    try {
      response = await send();
    } catch (error) {
      if (attempt >= delays.length || !transientFailure(error)) throw error;
      await sleep(delays[attempt]);
      continue;
    }
    if (attempt >= delays.length || !isTransientStatus(response.status)) return response;
    const wait = Math.max(delays[attempt], retryAfterMs(response) ?? 0);
    await response.body?.cancel().catch(() => undefined);
    await sleep(wait);
  }
}
