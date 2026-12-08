/**
 * The worker's client for the Cloud SQL Admin API (apps/worker/src/cloud-sql-instance-deletion.ts)
 * carries the signed-in account's token, so it must never follow a redirect to another address.
 */
import { expect, test } from 'vitest';
import { CloudSqlHttpError, fetchCloudSqlHttp } from '../apps/worker/src/cloud-sql-instance-deletion';

const INSTANCES = 'https://sqladmin.googleapis.com/v1/projects/example-project/instances';

test('every call sends the token to the address asked for only: a redirect is an error', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const http = fetchCloudSqlHttp('token-for-test', (async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response('{"name":"operation-1"}');
  }) as typeof fetch);

  await http.json(INSTANCES);
  await http.json(`${INSTANCES}/main`, { method: 'DELETE' });
  await http.json(`${INSTANCES}/main/backupRuns`, { method: 'POST', body: { description: 'final' } });

  expect(calls.map(call => call.url)).toEqual([INSTANCES, `${INSTANCES}/main`, `${INSTANCES}/main/backupRuns`]);
  for (const call of calls) {
    expect(call.init.redirect, call.url).toBe('error');
    expect(call.init.headers).toMatchObject({ authorization: 'Bearer token-for-test' });
  }
});

test('a refusal carries what Google said, and a redirect that fetch refuses is not swallowed', async () => {
  const refused = fetchCloudSqlHttp('token-for-test', (async () =>
    new Response(JSON.stringify({ error: { message: 'The instance does not exist.' } }), { status: 404 })) as typeof fetch);
  await expect(refused.json(INSTANCES)).rejects.toMatchObject({ name: 'CloudSqlHttpError', status: 404, message: 'The instance does not exist.' });
  await expect(refused.json(INSTANCES)).rejects.toBeInstanceOf(CloudSqlHttpError);

  const redirected = fetchCloudSqlHttp('token-for-test', (async () => { throw new TypeError('fetch failed: unexpected redirect'); }) as typeof fetch);
  await expect(redirected.json(INSTANCES)).rejects.toThrow('unexpected redirect');
});
