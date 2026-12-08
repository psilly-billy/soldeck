/**
 * Browser side of "Waiting for <change> to finish in <project>." (round 20). No React here.
 *
 * `fetchWhenFree` is `fetch` for requests that change something. When the server answers HTTP 409
 * `waiting_for_change` (another change is running in the same project; nothing was changed), it
 * tells the one waiting notice mounted in the root layout (`ChangeWaitHost`) what the request is
 * waiting for, and sends the same request again after `retryAfterSeconds`, until it gets any other
 * answer. That answer is returned as usual, so an "Are you sure?" (`confirmation_required`) that
 * comes after the wait is still asked. The user can stop waiting: the request is then not sent
 * again and the call rejects with `WaitingStoppedError`.
 *
 * `fetchJson`, `sendJson` and `sendWithOverrides` (lib/api.ts) go through it, so most pages need
 * nothing. A page with its own `fetch` call uses `fetchWhenFree` in its place.
 *
 * It is also where an open page learns that the browser is no longer linked to Soldeck (HTTP 401
 * `access_link_required`): the page is loaded again, and the server shows what to do.
 */
import {
  parseWaitingForChangeBody, WAITING_FOR_CHANGE_STATUS, type WaitingForChangeBody,
} from '../../../../packages/core/src/waiting-for-change';

/** The user chose to stop waiting. Nothing was changed. Callers may ignore it silently. */
export class WaitingStoppedError extends Error {
  readonly cancelled = true;

  constructor() {
    super('Stopped waiting. Nothing was changed.');
    this.name = 'WaitingStoppedError';
  }
}

export function isWaitingStopped(error: unknown): error is WaitingStoppedError {
  return error instanceof WaitingStoppedError;
}

/** One request that is waiting, as the notice sees it. */
export interface ChangeWaitSession {
  /** Shows (or updates) what the request waits for. */
  show(waiting: WaitingForChangeBody): void;
  /** Resolves when the user stops waiting. */
  readonly stopped: Promise<void>;
  /** The request got through, failed or was stopped: remove it from the notice. */
  close(): void;
}

export type ChangeWaitHost = () => ChangeWaitSession;

let host: ChangeWaitHost | null = null;

/** Registers the notice. Returns the function that unregisters it. */
export function setChangeWaitHost(next: ChangeWaitHost): () => void {
  host = next;
  return () => {
    if (host === next) host = null;
  };
}

/** The `waiting_for_change` answer in a response, or null. The response stays readable. */
export async function waitingForChangeIn(response: Response): Promise<WaitingForChangeBody | null> {
  if (response.status !== WAITING_FOR_CHANGE_STATUS) return null;
  try {
    return parseWaitingForChangeBody(await response.clone().json());
  } catch {
    return null;
  }
}

/** `code` of the 401 a request without the access key gets (apps/web/src/local-access.ts). */
export const ACCESS_LINK_REQUIRED_CODE = 'access_link_required';

/**
 * True when the server answered that this browser is not linked to Soldeck (its cookies were
 * cleared, or the key was replaced with `pnpm access-link --reset`). The response stays readable.
 */
export async function accessLinkRequiredIn(response: Response): Promise<boolean> {
  if (response.status !== 401) return false;
  try {
    return (await response.clone().json() as { code?: unknown } | null)?.code === ACCESS_LINK_REQUIRED_CODE;
  } catch {
    return false;
  }
}

let reloadPage = () => window.location.reload();
let reloadAsked = false;

/** Tests: what "load the page again" does. Returns the function that restores the default. */
export function setPageReload(reload: () => void): () => void {
  const before = reloadPage;
  reloadPage = reload;
  reloadAsked = false;
  return () => {
    reloadPage = before;
    reloadAsked = false;
  };
}

/**
 * Loads the page again, once: the server then answers with the "not linked" page, which says what
 * to do. An open page cannot go on without the key, and it cannot get the key by itself.
 */
export function reloadForAccessLink(): void {
  if (reloadAsked || typeof window === 'undefined') return;
  reloadAsked = true;
  reloadPage();
}

function abortError() {
  return new DOMException('The request was aborted.', 'AbortError');
}

/** Waits `ms`, or rejects as soon as the user stops waiting or the caller's signal aborts. */
function pause(ms: number, stopped: Promise<void>, signal?: AbortSignal | null): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => finish(() => reject(abortError()));
    const timer = setTimeout(() => finish(resolve), ms);
    function finish(settle: () => void) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      settle();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    void stopped.then(() => finish(() => reject(new WaitingStoppedError())));
  });
}

/**
 * `fetch`, repeated while the server answers `waiting_for_change`. Without a mounted notice the
 * 409 is returned as is (its `error` is the full sentence). The body must be re-sendable (a string).
 */
export async function fetchWhenFree(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  let session: ChangeWaitSession | null = null;
  try {
    for (;;) {
      const response = await fetch(input, init);
      if (await accessLinkRequiredIn(response)) {
        reloadForAccessLink();
        return response;
      }
      const waiting = await waitingForChangeIn(response);
      if (!waiting || !host) return response;
      session ??= host();
      session.show(waiting);
      await pause(waiting.retryAfterSeconds * 1000, session.stopped, init?.signal);
    }
  } finally {
    session?.close();
  }
}
