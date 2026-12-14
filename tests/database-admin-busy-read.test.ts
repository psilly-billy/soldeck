/**
 * A database change waiting for recovery checks Google Cloud before it moves on. When that read is
 * still limited after the shared retries (Cloud SQL Admin's per-minute quota 429), the answer names
 * what could not be read (503), not a reason that sends the user the wrong way ("could not match
 * that Cloud SQL operation"). A password rotation that stops for the same reason before it changes
 * Cloud SQL is failed with recovery code GOOGLE_READ_BUSY and says which read and to try again,
 * not "Cloud SQL database administration failed. Check Cloud SQL operation history."
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { GcpDatabaseAdminAdapter } from '../packages/gcp/src/gcp-database-admin';
import { FakeDatabaseAdminAdapter } from '../packages/gcp/src/fakes/gcp-database-admin';
import { ADMIN_RECOVERY_CODES } from '../packages/core/src/database-admin';
import {
  applications, databaseAdministration, DEFAULT_ORGANIZATION_ID as org, reconcileDatabaseAdminMutations,
} from '../packages/db/src/index';
import { createHarness } from './harness';

let harness: Awaited<ReturnType<typeof createHarness>>;
const admin = { actor: 'test-admin', organizationId: org } as const;

beforeAll(async () => { harness = await createHarness(); }, 30_000);
afterAll(async () => { await harness?.close(); }, 20_000);

/** Cloud SQL Admin's answer when the per-minute read quota is used up. */
function quotaExceeded() {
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

test('attaching an operation while Cloud SQL Admin stays busy says what could not be read', async () => {
  const projectId = 'busy-read-attach';
  const target = await harness.targets.register({ projectId, displayName: 'busy', defaultRegion: 'europe-west1' });
  const apps = applications(harness.pool, org);
  const app = await apps.createApplication({ name: 'busy-read' });
  const env = await apps.createEnvironment(app.id, { name: 'dev', cloudTargetId: target.id, protectionTier: 'standard' });
  const id = randomUUID();
  await harness.pool.query(`INSERT INTO managed_resources (organization_id,environment_id,id,resource_type,name,spec,applied_spec,status)
    VALUES ($1,$2,$3,'database','main-db','{}','{}','healthy')`, [org, env.id, id]);

  // Leave a change whose submission is unknown: Google took it, Soldeck could not store the handle.
  const port = new FakeDatabaseAdminAdapter();
  const handle = { projectId, operationName: 'accepted-first' };
  vi.spyOn(port, 'submitMutation').mockResolvedValue(handle);
  const query = harness.pool.query.bind(harness.pool);
  // eslint-disable-next-line @typescript-eslint/no-misused-promises -- pg's query has a callback overload that returns void; this stand-in replaces the promise form only.
  const failure = vi.spyOn(harness.pool, 'query').mockImplementation(((sql: string, values: unknown[]) => {
    if (typeof sql === 'string' && sql.includes("SET stage='polling', provider_operation_project=")) {
      return Promise.reject(new Error('handle persistence unavailable'));
    }
    return query(sql, values);
  }) as typeof harness.pool.query);
  let record;
  try {
    record = (await databaseAdministration(harness.pool, admin, port).createDatabase(id, { name: 'accepted' })).mutation;
  } finally {
    failure.mockRestore();
  }
  await harness.pool.query('UPDATE database_admin_mutations SET reconcile_after=NULL WHERE id=$1', [record.id]);
  await reconcileDatabaseAdminMutations(harness.pool, port);

  const fetchImpl = vi.fn(async () => quotaExceeded()) as unknown as typeof fetch;
  const google = new GcpDatabaseAdminAdapter({ fetchImpl, accessToken: 'runtime' });
  const verifier = Object.assign(port, {
    verifyMutationOperation: google.verifyMutationOperation.bind(google),
  });
  const error = (await databaseAdministration(harness.pool, admin, verifier)
    .reconcileMutation(id, record.id, { action: 'attach_provider_operation', providerOperation: handle })
    .catch((failure: unknown) => failure)) as { status: number; message: string };
  expect(error.status).toBe(503);
  expect(error.message).toMatch(/^Soldeck could not read .*\(Cloud SQL\): Google Cloud is limiting requests/);
  expect(error.message).not.toContain('could not match that Cloud SQL operation');
  // Nothing moved on: the change still waits for recovery.
  expect(await databaseAdministration(harness.pool, admin, port).getMutation(id, record.id))
    .toMatchObject({ status: 'recovery_required', stage: 'submission_unknown' });
});

/** Secret Manager's answer when the per-minute read quota is used up. */
function secretManagerQuotaExceeded() {
  return Response.json({ error: {
    code: 429,
    message: "Quota exceeded for quota metric 'Access requests' and limit 'Access requests per minute per project' of service 'secretmanager.googleapis.com' for consumer 'project_number:123456789012'.",
    status: 'RESOURCE_EXHAUSTED',
    details: [{
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'RATE_LIMIT_EXCEEDED', domain: 'googleapis.com',
      metadata: { service: 'secretmanager.googleapis.com', consumer: 'projects/123456789012' },
    }],
  } }, { status: 429 });
}

test('a rotation stopped by a busy Secret Manager read before Cloud SQL changed says which read and to try again', async () => {
  const projectId = 'busy-read-rotate';
  const target = await harness.targets.register({ projectId, displayName: 'busy-rotate', defaultRegion: 'europe-west1' });
  const apps = applications(harness.pool, org);
  const app = await apps.createApplication({ name: 'busy-rotate' });
  const env = await apps.createEnvironment(app.id, { name: 'prod', cloudTargetId: target.id, protectionTier: 'protected' });
  const id = randomUUID();
  await harness.pool.query(`INSERT INTO managed_resources (organization_id,environment_id,id,resource_type,name,spec,applied_spec,status)
    VALUES ($1,$2,$3,'database','main-db','{}','{}','healthy'),
      ($1,$2,$4,'secret','db-password','{"name":"db-password","hasValue":true,"version":"1"}',
        '{"name":"db-password","hasValue":true,"version":"1"}','healthy')`, [org, env.id, id, randomUUID()]);
  const port = new FakeDatabaseAdminAdapter();
  port.seedSecret(projectId, 'db-password', { 'managed-by': 'soldeck', 'soldeck-org': org, 'soldeck-env': env.id }, 1);
  port.seedSecretVersion(projectId, 'db-password', '1', 'old-secret-version-1');
  const service = databaseAdministration(harness.pool, admin, port, harness.boss);
  await service.createUser(id, { name: 'app_user', password: 'old-secret-version-1', confirmation: 'prod' });

  // Publishing the new password first reads the destination secret; Secret Manager stays busy.
  const google = new GcpDatabaseAdminAdapter({ fetchImpl: vi.fn(async () => secretManagerQuotaExceeded()) as unknown as typeof fetch, accessToken: 'runtime' });
  vi.spyOn(port, 'publishDestinationPassword').mockImplementationOnce((t, secretId, password, confirmation) =>
    google.publishDestinationPassword(t, secretId, password, confirmation));
  const submit = vi.spyOn(port, 'submitMutation');

  const error = (await service.rotatePassword(id, {
    name: 'app_user', password: 'New-password-1', secretId: 'db-password', confirmation: 'prod',
    cutoverStrategy: 'manual_maintenance', maintenanceAcknowledged: true,
  }).catch((failure: unknown) => failure)) as { status: number; message: string };
  expect(error.status).toBe(503);
  expect(error.message).toMatch(/^Soldeck could not read .*\(Secret Manager\): Google Cloud is limiting requests from your account right now/);
  expect(error.message).toContain('Wait a minute, then try again.');
  expect(error.message).not.toContain('Check Cloud SQL operation history');
  expect(submit).not.toHaveBeenCalled();

  const [mutation] = await service.listMutations(id);
  expect(mutation).toMatchObject({ kind: 'rotate_password', status: 'failed', recoveryCode: ADMIN_RECOVERY_CODES.GOOGLE_READ_BUSY });
  expect(mutation!.busyRead).toBe(error.message);
  // Neither the password nor the token is kept with the reason.
  const { rows: [stored] } = await harness.pool.query('SELECT recovery_evidence::text AS evidence FROM database_admin_mutations WHERE id=$1', [mutation!.id]);
  expect(stored.evidence).not.toContain('New-password-1');
  expect(stored.evidence).not.toContain('runtime');
});
