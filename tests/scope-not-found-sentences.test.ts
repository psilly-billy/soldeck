/**
 * A handler's own "not found" sentence reaches the caller as the handler wrote it.
 *
 * The account check (apps/web/src/project-scope.ts) answers the one uniform `404 Not found.` for an
 * id that addresses a stored row and names nothing or something out of reach, before the handler
 * runs. What a handler answers afterwards is about something that is not a row of a project (a
 * backup Google no longer has, a service account that is gone), so the route wrapper leaves the
 * sentence alone: it tells the person what is missing.
 */
import { describe, expect, test } from 'vitest';
import { apiRoute, respond } from '../apps/web/src/api-route';
import { accessCookie } from './access-cookie';

const request = () => new Request('http://127.0.0.1:3000/api/things', { headers: { host: '127.0.0.1:3000', cookie: accessCookie() } });

class BackupGone extends Error {
  readonly status = 404;
}

describe('a 404 a handler answers', () => {
  test.each([
    ['a sentence', { error: 'Cloud SQL has no such backup. It may have been deleted in Google Cloud.' }],
    ['a sentence with a code', { error: 'This service account no longer exists.', code: 'service_account_gone' }],
    ['the short sentence', { error: 'Environment not found.' }],
  ])('keeps %s, with the headers of every answer', async (_label, body) => {
    const response = await apiRoute(() => Response.json(body, { status: 404, headers: { 'X-From-Handler': 'yes' } }))(request());
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual(body);
    expect(response.headers.get('x-from-handler')).toBe('yes');
    expect(response.headers.get('x-request-id')).toBeTruthy();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
  });

  test('keeps the sentence of an error the handler maps itself', async () => {
    const route = apiRoute(() => respond(() => { throw new BackupGone('Cloud SQL has no such backup.'); }, {
      failure: 'Could not read the backup.',
      errors: error => error instanceof BackupGone ? Response.json({ error: error.message }, { status: error.status }) : null,
    }));
    const response = await route(request());
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Cloud SQL has no such backup.' });
  });
});
