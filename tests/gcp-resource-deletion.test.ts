/**
 * "Delete this discovered resource in Google as the user" against a fake Google.
 * One call sends exactly one DELETE for exactly the named resource, follows the long-running
 * operation, and turns Google's refusals into plain reasons. No real GCP.
 */
import { describe, expect, test } from 'vitest';
import { GcpResourceDeletionAdapter } from '../apps/worker/src/gcp-resource-deletion';
import { GcpApiError } from '../packages/gcp/src/gcp-api-error';
import { GcpCredentialsError } from '../packages/gcp/src/gcp-user-credentials';
import { GoogleResourceDeletionError, type GoogleResourceTarget } from '../packages/core/src/external-resources';

type Call = { method: string; url: string; projectId: string | null };
type Handler = (call: Call) => unknown;

function google(handler: Handler) {
  const calls: Call[] = [];
  const adapter = new GcpResourceDeletionAdapter({
    requestJson: async <T>(projectId: string | null, url: string, init: RequestInit = {}) => {
      const call = { method: init.method ?? 'GET', url, projectId };
      calls.push(call);
      return await handler(call) as T;
    },
  }, { pollIntervalMs: 1, sleep: async () => undefined });
  return { adapter, calls, mutations: () => calls.filter(call => call.method !== 'GET') };
}

const target = (resourceType: GoogleResourceTarget['resourceType'], nativeName: string, region = 'us-central1'): GoogleResourceTarget =>
  ({ projectId: 'acme-prod', resourceType, nativeName, region });
const denied = (permission: string) =>
  new GcpApiError(`Your Google account doesn't have ${permission} on acme-prod.`, 403, 'googleapis.com', 'IAM_PERMISSION_DENIED');

describe('Cloud Run', () => {
  test.each([['service', 'services'], ['job', 'jobs']] as const)('a %s: one DELETE, then the operation is followed to the end', async (type, collection) => {
    let polls = 0;
    const { adapter, calls, mutations } = google(call => call.method === 'DELETE'
      ? { name: 'projects/acme-prod/locations/us-central1/operations/op-1', done: false }
      : { name: 'projects/acme-prod/locations/us-central1/operations/op-1', done: ++polls >= 2 });
    const result = await adapter.deleteResourceInGoogleAsUser(target(type, 'legacy-api'));
    expect(result.alreadyGone).toBe(false);
    expect(mutations()).toEqual([{
      method: 'DELETE', projectId: 'acme-prod',
      url: `https://run.googleapis.com/v2/projects/acme-prod/locations/us-central1/${collection}/legacy-api`,
    }]);
    expect(calls.slice(1).map(call => call.url)).toEqual(Array(2).fill(
      'https://run.googleapis.com/v2/projects/acme-prod/locations/us-central1/operations/op-1'));
  });

  test('already gone counts as deleted; a failed operation and a 403 are plain refusals', async () => {
    const gone = google(() => { throw new GcpApiError('not found', 404, 'run.googleapis.com'); });
    expect(await gone.adapter.deleteResourceInGoogleAsUser(target('service', 'old'))).toMatchObject({ alreadyGone: true });

    const failed = google(() => ({ name: 'operations/op', done: true, error: { message: 'Service is locked by policy.' } }));
    await expect(failed.adapter.deleteResourceInGoogleAsUser(target('service', 'api'))).rejects.toMatchObject({
      code: 'refused', message: 'Google Cloud did not delete the Cloud Run service api. Google said: Service is locked by policy.',
    });

    const forbidden = google(() => { throw denied('run.services.delete'); });
    const error = await forbidden.adapter.deleteResourceInGoogleAsUser(target('service', 'api')).catch(caught => caught);
    expect(error).toBeInstanceOf(GoogleResourceDeletionError);
    expect(error).toMatchObject({ code: 'permission_denied', message: "Your Google account doesn't have run.services.delete on acme-prod." });
    expect(forbidden.mutations()).toHaveLength(1);
  });
});

test('a secret: one DELETE on the secret itself; signed out and outages read as such', async () => {
  const ok = google(() => ({}));
  expect(await ok.adapter.deleteResourceInGoogleAsUser(target('secret', 'stripe-key', 'global'))).toMatchObject({ alreadyGone: false });
  expect(ok.calls).toEqual([{
    method: 'DELETE', projectId: 'acme-prod', url: 'https://secretmanager.googleapis.com/v1/projects/acme-prod/secrets/stripe-key',
  }]);

  const signedOut = google(() => { throw new GcpCredentialsError('Sign in with Google to continue.'); });
  await expect(signedOut.adapter.deleteResourceInGoogleAsUser(target('secret', 'k', 'global')))
    .rejects.toMatchObject({ code: 'sign_in_required' });
  const down = google(() => { throw new GcpApiError('backend error', 503, 'secretmanager.googleapis.com'); });
  await expect(down.adapter.deleteResourceInGoogleAsUser(target('secret', 'k', 'global'))).rejects.toMatchObject({
    code: 'unavailable', message: 'Google Cloud could not be reached to delete k. Check it in Google Cloud, then delete it again.',
  });
});

describe('Cloud SQL', () => {
  const instance = 'https://sqladmin.googleapis.com/v1/projects/acme-prod/instances/orders-db';
  const running = (call: Call) => call.method === 'GET' && call.url === instance
    ? { name: 'orders-db', state: 'RUNNABLE', settings: {} }
    : { name: 'op-1', status: 'DONE' };

  test('keeping a final backup: one DELETE that asks Cloud SQL for it', async () => {
    const { adapter, mutations } = google(running);
    await adapter.deleteResourceInGoogleAsUser(target('database', 'orders-db'),
      { backup: { mode: 'final_backup', retentionDays: 30, keepExistingBackups: false } });
    expect(mutations()).toHaveLength(1);
    const url = new URL(mutations()[0].url);
    expect(mutations()[0].method).toBe('DELETE');
    expect(url.origin + url.pathname).toBe(instance);
    expect(url.searchParams.get('enableFinalBackup')).toBe('true');
    expect(url.searchParams.get('finalBackupTtlDays')).toBe('30');
  });

  test('skipping the backup tells Cloud SQL to take none; no choice at all is refused before any request', async () => {
    const { adapter, mutations } = google(running);
    await adapter.deleteResourceInGoogleAsUser(target('database', 'orders-db'), { backup: { mode: 'none' } });
    expect(mutations()).toHaveLength(1);
    expect(new URL(mutations()[0].url).searchParams.get('enableFinalBackup')).toBe('false');

    const none = google(running);
    await expect(none.adapter.deleteResourceInGoogleAsUser(target('database', 'orders-db'))).rejects.toMatchObject({ code: 'refused' });
    expect(none.calls).toEqual([]);
  });

  test('deletion protection is reported, never switched off: no request changes the instance', async () => {
    const { adapter, mutations } = google(() => ({ name: 'orders-db', settings: { deletionProtectionEnabled: true } }));
    await expect(adapter.deleteResourceInGoogleAsUser(target('database', 'orders-db'), { backup: { mode: 'none' } })).rejects.toMatchObject({
      code: 'refused', message: expect.stringContaining('Deletion protection is on for orders-db in Google Cloud'),
    });
    expect(mutations()).toEqual([]);
  });

  test('a read replica is deleted on its own; a 403 on the delete is a missing permission', async () => {
    const replica = google(() => ({ name: 'op-1', status: 'DONE', settings: {} }));
    await replica.adapter.deleteResourceInGoogleAsUser(target('database', 'orders-r1'), { replicaOf: 'orders-db' });
    expect(replica.mutations()).toEqual([{
      method: 'DELETE', projectId: 'acme-prod', url: 'https://sqladmin.googleapis.com/v1/projects/acme-prod/instances/orders-r1',
    }]);

    const forbidden = google(call => {
      if (call.method === 'DELETE') throw denied('cloudsql.instances.delete');
      return { name: 'orders-db', state: 'RUNNABLE', settings: {} };
    });
    await expect(forbidden.adapter.deleteResourceInGoogleAsUser(target('database', 'orders-db'), { backup: { mode: 'none' } }))
      .rejects.toMatchObject({ code: 'permission_denied', message: "Your Google account doesn't have cloudsql.instances.delete on acme-prod." });
  });
});
