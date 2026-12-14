/**
 * The read of a database's live disk size before a plan: when Google still answers with a quota
 * error after the retries, the user gets the plain "could not read, wait a minute" message, the same
 * as the read of an outside database, not a bare HTTP status.
 *
 * The 429 below is Cloud SQL Admin's own shape when the per-minute read quota is used up:
 * `RESOURCE_EXHAUSTED` with an ErrorInfo reason `RATE_LIMIT_EXCEEDED`.
 */
import { afterEach, expect, test, vi } from 'vitest';
import { readDatabaseDiskSize } from '../apps/worker/src/opentofu-google-apis';
import { transientReadMessage } from '../packages/gcp/src/transient-read';

afterEach(() => { vi.unstubAllGlobals(); });

function sqlAdminQuotaExceeded() {
  return Response.json({ error: {
    code: 429,
    message: "Quota exceeded for quota metric 'Queries' and limit 'Queries per minute per user' of service 'sqladmin.googleapis.com' for consumer 'project_number:123456789012'.",
    status: 'RESOURCE_EXHAUSTED',
    details: [{
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'RATE_LIMIT_EXCEEDED', domain: 'googleapis.com',
      metadata: { service: 'sqladmin.googleapis.com', consumer: 'projects/123456789012' },
    }],
  } }, { status: 429 });
}

test('a disk-size read that is still throttled after the retries gives the plain message', async () => {
  const fetchMock = vi.fn<typeof fetch>(async () => sqlAdminQuotaExceeded());
  vi.stubGlobal('fetch', fetchMock);
  const url = 'https://sqladmin.googleapis.com/v1/projects/example-project/instances/db';
  await expect(readDatabaseDiskSize('example-project', 'db', 'token')).rejects.toThrow(transientReadMessage(url, 429));
  expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
});

test('a refusal that is not a quota error still names the HTTP status', async () => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'denied' } }, { status: 403 })));
  await expect(readDatabaseDiskSize('example-project', 'db', 'token')).rejects.toThrow('Could not read the current Cloud SQL disk size (HTTP 403).');
});
