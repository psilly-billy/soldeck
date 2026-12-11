/**
 * Answers for lists a page polls: JSON with an ETag, and `304 Not Modified` with no body when the
 * request's `If-None-Match` already names it. The ETag is a hash of the answer, which is read fresh
 * from the database every time, so a 304 is never stale; it only saves sending the same bytes again.
 * Every answer stays `Cache-Control: no-store`: the page keeps its own copy and sends `If-None-Match`
 * itself, and nothing is kept by the browser's cache.
 */
import { createHash } from 'node:crypto';
import { jsonNoStore } from './auth';

/** A short, stable hash of a section's JSON. */
export function sectionDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value) ?? 'undefined').digest('base64url').slice(0, 22);
}

/** True when `If-None-Match` names this ETag (or `*`). */
export function etagMatches(request: Request, etag: string): boolean {
  const header = request.headers.get('if-none-match');
  if (!header) return false;
  const bare = (tag: string) => tag.trim().replace(/^W\//, '');
  return header.split(',').some(tag => tag.trim() === '*' || bare(tag) === bare(etag));
}

/**
 * Answers `value` as JSON with an ETag, or `304 Not Modified` with no body when the request's
 * `If-None-Match` already names it. Used by the lists a page polls.
 */
export function jsonWithEtag(request: Request, value: unknown, etag = `W/"${sectionDigest(value)}"`): Response {
  if (etagMatches(request, etag)) {
    return new Response(null, { status: 304, headers: { ETag: etag, 'Cache-Control': 'no-store' } });
  }
  return jsonNoStore(value, { headers: { ETag: etag } });
}
