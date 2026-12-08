/**
 * The access key for tests: every request to a route export must carry it (apps/web/src/local-access.ts).
 * The key lives in the folder vitest.config.ts sets (`SOLDECK_ACCESS_DIR`), never in the developer's own.
 */
import { accessCookieHeader, readOrCreateAccessKey } from '../packages/core/src/local-access-key';

/** The `Cookie` header value that makes a request one from "this user". */
export function accessCookie(): string {
  return accessCookieHeader(readOrCreateAccessKey());
}

/** `init` with the access cookie added to its headers (a `Cookie` already there is kept, with the key appended). */
export function withAccess(init: RequestInit = {}): RequestInit {
  const headers = new Headers(init.headers);
  const own = headers.get('cookie');
  headers.set('cookie', own ? `${own}; ${accessCookie()}` : accessCookie());
  return { ...init, headers };
}

/**
 * Marks this process the way scripts/soldeck/front-check.mjs marks the web server it was loaded into
 * (`pnpm start`), for a test that runs app code as the development server. Returns the undo.
 */
export function pretendFrontCheck(): () => void {
  const holder = globalThis as unknown as Record<symbol, unknown>;
  const marker = Symbol.for('soldeck.front-check');
  holder[marker] = true;
  return () => { delete holder[marker]; };
}

/** A request as a linked browser on this computer sends it. */
export function linkedRequest(url: string, init: RequestInit = {}): Request {
  return new Request(url, withAccess(init));
}
