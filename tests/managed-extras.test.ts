import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { managedExtrasRoute } from '../apps/web/src/managed-extras-api';
import { confirmStructuralChange } from '../apps/web/src/managed-resources-api';
import { type ManagedExtraType } from '../packages/core/src/managed-extras';
import { FakeSecretValueAdapter } from '../packages/core/src/fakes/managed-extras';
import {
  type ManagedResource, type StructuralChange,
} from '../packages/core/src/managed-resources';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { applications } from '../packages/db/src/applications';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { managedExtras } from '../packages/db/src/managed-extras';
import { managedResources, runStructuralWorker } from '../packages/db/src/managed-resources';
import { createHarness } from './harness';
import { approvalBody } from './change-approval';
import { FakeBucketsAdapter } from '../packages/gcp/src/fakes/gcp-buckets';
import { BucketError, RETENTION_LOCKED_DELETE_MESSAGE } from '../packages/core/src/buckets';
import { bucketMetadata } from './bucket-fixtures';
import { WAIT_TIME_MS } from './wait-time';

const secret = 'plaintext-' + randomUUID();
const organizationId = DEFAULT_ORGANIZATION_ID;
const otherOrg = randomUUID();
const cases = [
  { type: 'job', input: { name: 'migrate', command: ['node'], args: ['migrate.js', '--all'],
    schedule: '0 2 * * *', cpuPreset: '1', memoryPreset: '512Mi' }, consolePath: '/run/jobs/details/us-central1/migrate/executions' },
  { type: 'database', input: { name: 'primary', postgresVersion: 'POSTGRES_16', tierPreset: 'micro',
    storageGb: 10, privateNetworking: true, boundWorkloads: ['checkout', 'migrate'],
    // These tests are about the Protected gate and removal, so the database is made without deletion protection.
    deletionProtection: false }, consolePath: '/sql/instances/primary/overview' },
  { type: 'secret', input: { name: 'api-token', boundWorkloads: ['checkout', 'migrate'] },
    consolePath: '/security/secret-manager/secret/api-token/versions' },
  { type: 'bucket', input: { name: 'build-artifacts', storageClass: 'NEARLINE', boundWorkloads: ['checkout', 'migrate'] },
    consolePath: '/storage/browser/build-artifacts' },
] as const;

function json(body: unknown) {
  return new Request('http://localhost', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

function context(id: string) {
  return { params: Promise.resolve({ id }) };
}

function removeRequest(id: string, confirmation?: string, body?: object) {
  return new Request('http://localhost?resourceId=' + id, {
    method: 'DELETE', ...(confirmation === undefined && body === undefined ? {} : {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? { bucketNameConfirmation: confirmation }),
    }),
  });
}

/** A database is only removed with its typed name and an explicit backup choice. */
function databaseRemoval(name: string) {
  return { databaseNameConfirmation: name, backup: { mode: 'final_backup', retentionDays: 30 } };
}

describe('Managed Database, Secret, Bucket and Job provisioning', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  let cloudTargetId: string;
  const tofu = new FakeOpenTofuExecutionAdapter();
  const valuePort = new FakeSecretValueAdapter();
  // Cloud Storage as the web app reads it before a bucket removal: a bucket it was not seeded
  // with answers 404, as Google does for a bucket that no longer exists.
  const bucketsPort = new FakeBucketsAdapter();

  const structural = async () => managedResources(harness.pool, harness.boss, organizationId);
  const get = async () => managedExtras(harness.pool, harness.boss, organizationId, valuePort, bucketsPort);
  const other = async () => managedExtras(harness.pool, harness.boss, otherOrg, valuePort, bucketsPort);

  async function environment(name: string, protectionTier = 'standard') {
    const app = applications(harness.pool, organizationId);
    const application = await app.createApplication({ name: 'App ' + name });
    return app.createEnvironment(application.id, { name, protectionTier, cloudTargetId, reviewChanges: false }, new Set(['review_changes_off']));
  }

  async function waitForChange(id: string, status: StructuralChange['status']) {
    await expect.poll(async () => {
      const change = await (await structural()).getChange(id);
      return change.status === 'failed' ? change.errorMessage : change.status;
    }, { timeout: WAIT_TIME_MS, interval: 100 }).toBe(status);
    return (await structural()).getChange(id);
  }

  async function submit(id: string, type: ManagedExtraType, input: unknown) {
    const response = await managedExtrasRoute(type, get).POST(json(input), context(id));
    expect(response.status).toBe(202);
    return await response.json() as { resource: ManagedResource; change: StructuralChange };
  }

  beforeAll(async () => {
    harness = await createHarness();
    await runStructuralWorker(harness.pool, harness.boss, tofu);
    const target = await harness.targets.register({
      projectId: 'soldeck-extras', displayName: 'Managed extras', defaultRegion: 'us-central1',
    });
    cloudTargetId = target.id;
    await harness.pool.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [otherOrg, 'Other Organization']);
  });

  afterAll(async () => {
    await harness?.close();
  });

  it('rejects a Job binding to a missing external database', async () => {
    const env = await environment('external-binding-job');
    const extras = managedExtras(harness.pool, harness.boss, organizationId);
    await expect(extras.upsertJob(env.id, { ...cases[0].input, externalDatabaseIds: [randomUUID()] }))
      .rejects.toThrow('Some external databases are unavailable');
  });

  it('auto-applies all four resources on Standard, exposes their Console links, and persists only Secret metadata', async () => {
    const env = await environment('standard');
    const { change: serviceChange } = await (await structural()).upsertService(env.id, {
      name: 'checkout', port: 8080, cpuPreset: '1', memoryPreset: '512Mi',
      minInstances: 0, maxInstances: 3, ingress: 'private',
    });
    await waitForChange(serviceChange.id, 'succeeded');

    for (const entry of cases) {
      const { resource, change } = await submit(env.id, entry.type, entry.input);
      expect(resource).toMatchObject({ resourceType: entry.type, status: 'pending' });
      expect(await waitForChange(change.id, 'succeeded')).toMatchObject({
        confirmedAt: null, diffSummary: { toAdd: 1, toChange: 0, toDestroy: 0 },
      });
      const list = await managedExtrasRoute(entry.type, get).GET(new Request('http://localhost'), context(env.id));
      expect(await list.json()).toMatchObject([{
        id: resource.id, status: 'healthy',
        consoleUrl: 'https://console.cloud.google.com' + entry.consolePath + '?project=soldeck-extras',
        spec: entry.type === 'secret'
          ? { name: 'api-token', boundWorkloads: ['checkout', 'migrate'], hasValue: false }
          : { ...entry.input, ...(entry.type === 'job' ? { computeDriver: 'cloud_run' } : {}) },
      }]);
      expect(tofu.applies).toContain(change.id);
    }

    const secretResource = (await (await get()).listForEnvironment(env.id, 'secret'))[0];
    const { change: update } = await submit(env.id, 'secret', { name: 'api-token', boundWorkloads: ['migrate'], value: secret });
    const version = valuePort.versions.find(item => item.target.environmentId === env.id);
    expect(version).toMatchObject({ value: secret, target: { name: 'api-token', organizationId } });
    expect(await waitForChange(update.id, 'succeeded')).toMatchObject({
      diffSummary: { toAdd: 0, toChange: 1, toDestroy: 0 },
    });
    const { rows: [stored] } = await harness.pool.query(
      'SELECT spec, applied_spec FROM managed_resources WHERE environment_id = $1 AND id = $2', [env.id, secretResource.id],
    );
    const metadata = { name: 'api-token', boundWorkloads: ['migrate'], hasValue: true, version: version?.version };
    expect(stored).toEqual({ spec: metadata, applied_spec: metadata });
    const { rows: [audit] } = await harness.pool.query(
      "SELECT details FROM audit_log WHERE environment_id = $1 AND details->>'changeId' = $2 AND action = 'structural_plan_requested'",
      [env.id, update.id],
    );
    expect(audit.details.spec).toEqual(metadata);
    for (const table of ['managed_resources', 'structural_changes', 'audit_log']) {
      const { rows } = await harness.pool.query(`SELECT * FROM ${table} WHERE environment_id = $1`, [env.id]);
      expect(JSON.stringify(rows)).not.toContain(secret);
    }
    const { rows: jobs } = await harness.pool.query("SELECT data FROM pgboss.job WHERE name = 'structural-change'");
    expect(JSON.stringify(jobs)).not.toContain(secret);
  });

  it.each(cases)('gates $type provisioning and removal behind exact Protected confirmation', async entry => {
    const env = await environment('protected-' + entry.type, 'protected');
    const route = managedExtrasRoute(entry.type, get);
    const input = { ...entry.input, name: `protected-${entry.input.name}` };
    const { resource, change } = await submit(env.id, entry.type, input);
    await waitForChange(change.id, 'awaiting_confirmation');
    expect(tofu.applies).not.toContain(change.id);
    expect((await route.POST(json(input), context(env.id))).status).toBe(409);
    expect((await confirmStructuralChange(change.id, json(await approvalBody(harness.pool, change.id, 'wrong')), structural)).status).toBe(400);
    expect((await confirmStructuralChange(change.id, json(await approvalBody(harness.pool, change.id, env.name)), structural)).status).toBe(202);
    await waitForChange(change.id, 'succeeded');

    if (entry.type === 'secret') {
      const versions = valuePort.versions.length;
      // Writing a value through the edit request asks first (it used to be refused), and writes nothing until confirmed.
      const asked = await route.POST(json({ ...input, value: secret }), context(env.id));
      expect(asked.status).toBe(409);
      expect(await asked.json()).toMatchObject({
        code: 'confirmation_required',
        // No service or job of this environment uses the secret, so no change follows the value.
        warnings: [{ code: 'protected_environment', message: `${env.name} is a protected environment. This writes a new value for the secret ${input.name} to Google Cloud right away. No service or job uses the secret yet, so no change follows it.` }],
      });
      expect(valuePort.versions).toHaveLength(versions);
      const written = await route.POST(json({ ...input, value: secret, confirmOverrides: ['protected_environment'] }), context(env.id));
      expect(written.status).toBe(202);
      expect(valuePort.versions).toHaveLength(versions + 1);
      const { change: valueChange } = await written.json() as { change: StructuralChange | null };
      expect(valueChange).toBeNull();
      const { rows: [requested] } = await harness.pool.query<{ details: Record<string, unknown> }>(
        `SELECT details FROM audit_log WHERE environment_id = $1 AND action = 'secret_value_set' ORDER BY id DESC LIMIT 1`, [env.id]);
      expect(requested.details).toMatchObject({ acceptedOverrides: ['protected_environment'] });
      expect(JSON.stringify(requested.details)).not.toContain(secret);
    }

    if (entry.type === 'bucket') {
      for (const confirmation of [undefined, resource.name.toUpperCase()]) {
        const response = await route.DELETE(removeRequest(resource.id, confirmation), context(env.id));
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ code: 'bucket_name_confirmation_required' });
      }
    }
    if (entry.type === 'secret' || entry.type === 'job') {
      // No typed name to confirm with: a bare delete is asked first, and nothing is queued.
      const bare = await route.DELETE(removeRequest(resource.id), context(env.id));
      expect(bare.status).toBe(409);
      expect(await bare.json()).toMatchObject({
        code: 'confirmation_required',
        warnings: [{ code: 'permanent_delete', message: expect.stringContaining(`${resource.name} `) }],
      });
    }
    const removed = await route.DELETE(removeRequest(resource.id, entry.type === 'bucket' ? resource.name : undefined,
      entry.type === 'database' ? databaseRemoval(resource.name)
        : entry.type === 'bucket' ? undefined : { confirmOverrides: ['permanent_delete'] }), context(env.id));
    expect(removed.status).toBe(202);
    const { change: removal } = await removed.json() as { change: StructuralChange };
    expect(await waitForChange(removal.id, 'awaiting_confirmation')).toMatchObject({
      action: 'destroy', diffSummary: { toAdd: 0, toChange: 0, toDestroy: 1 },
    });
    expect(await (await get()).listForEnvironment(env.id, entry.type)).toHaveLength(1);
    expect(tofu.applies).not.toContain(removal.id);
    expect((await confirmStructuralChange(removal.id, json(await approvalBody(harness.pool, removal.id, env.name)), structural)).status).toBe(202);
    await waitForChange(removal.id, 'succeeded');
    expect(await (await get()).listForEnvironment(env.id, entry.type)).toEqual([]);
    expect((await route.DELETE(removeRequest(resource.id), context(env.id))).status).toBe(404);
  }, 25000);

  it('rejects invalid requests and scopes listing, writes and removals to the Organization and Environment', async () => {
    const env = await environment('scope');
    const sibling = await environment('sibling');
    const route = managedExtrasRoute('bucket', get);
    expect((await route.POST(new Request('http://localhost', { method: 'POST' }), context(env.id))).status).toBe(415);
    expect((await route.POST(json({ name: 'bad', storageClass: 'invalid' }), context(env.id))).status).toBe(400);

    const { resource, change } = await submit(env.id, 'bucket', { name: 'scoped-bucket', storageClass: 'STANDARD' });
    await waitForChange(change.id, 'succeeded');
    const otherRoute = managedExtrasRoute('bucket', other);
    expect((await otherRoute.GET(new Request('http://localhost'), context(env.id))).status).toBe(404);
    expect((await otherRoute.POST(json(resource.spec), context(env.id))).status).toBe(404);
    expect((await otherRoute.DELETE(removeRequest(resource.id), context(env.id))).status).toBe(404);
    expect((await route.DELETE(removeRequest(resource.id), context(sibling.id))).status).toBe(404);
    expect((await managedExtrasRoute('job', get).DELETE(removeRequest(resource.id), context(env.id))).status).toBe(404);

    const versions = valuePort.versions.length;
    expect((await managedExtrasRoute('secret', other).POST(json({ name: 'denied', value: secret }), context(env.id))).status).toBe(404);
    expect(valuePort.versions).toHaveLength(versions);
  });

  it('refuses on the server to remove a provisioned bucket with a locked retention policy, before anything is queued', async () => {
    const env = await environment('retention-lock');
    const route = managedExtrasRoute('bucket', get);
    const { resource, change } = await submit(env.id, 'bucket', { name: 'locked-archive', storageClass: 'STANDARD' });
    await waitForChange(change.id, 'succeeded');
    const changes = async () => (await (await structural()).listChangesForEnvironment(env.id)).length;
    const before = await changes();
    // The bucket as Google answers it: retentionPolicy.isLocked is true once the policy is locked.
    bucketsPort.seedBucket({ ...bucketMetadata('locked-archive'), identity: { ...bucketMetadata('locked-archive').identity, projectId: 'soldeck-extras' },
      retentionPolicy: { retentionPeriod: '2592000', isLocked: true, effectiveTime: '2026-01-01T00:00:00Z' } });

    // A wrong typed name is refused first and never reaches Google.
    const reads = bucketsPort.calls.filter(call => call.method === 'readBucket').length;
    expect((await route.DELETE(removeRequest(resource.id, 'wrong'), context(env.id))).status).toBe(400);
    expect(bucketsPort.calls.filter(call => call.method === 'readBucket')).toHaveLength(reads);

    const locked = await route.DELETE(removeRequest(resource.id, resource.name), context(env.id));
    expect(locked.status).toBe(409);
    expect(await locked.json()).toEqual({ code: 'retention_locked', error: RETENTION_LOCKED_DELETE_MESSAGE });
    expect(await changes()).toBe(before);

    // A read that fails is a refusal too: a deletion that cannot be checked is not started.
    bucketsPort.failures.set('readBucket', [new BucketError('provider_unavailable', 'Cloud Storage could not be reached.', 503)]);
    const unread = await route.DELETE(removeRequest(resource.id, resource.name), context(env.id));
    expect(unread.status).toBe(503);
    expect(await unread.json()).toMatchObject({ code: 'provider_unavailable', error: expect.stringContaining('nothing was deleted') });
    expect(await changes()).toBe(before);

    // Without the lock the removal is admitted as before.
    bucketsPort.seedBucket({ ...bucketMetadata('locked-archive'), identity: { ...bucketMetadata('locked-archive').identity, projectId: 'soldeck-extras' } });
    const removed = await route.DELETE(removeRequest(resource.id, resource.name), context(env.id));
    expect(removed.status).toBe(202);
    expect(await changes()).toBe(before + 1);
  });

  it('redacts adapter errors and rolls back the failed Secret request', async () => {
    const env = await environment('secret-error');
    const route = managedExtrasRoute('secret', async () => managedExtras(harness.pool, harness.boss, organizationId, {
      async writeVersion(_target, value) {
        throw new Error('Adapter error for ' + value);
      },
    }));
    const initial = await route.POST(json({ name: 'failed', initialValue: secret }), context(env.id));
    expect(initial.status).toBe(400);
    expect(await initial.json()).toEqual({ error: expect.stringContaining('then use Set value on it') });
    expect(await (await get()).listForEnvironment(env.id, 'secret')).toEqual([]);
    expect(await (await structural()).listChangesForEnvironment(env.id)).toEqual([]);

    const { change } = await submit(env.id, 'secret', { name: 'failed' });
    await waitForChange(change.id, 'succeeded');
    const response = await route.POST(json({ name: 'failed', value: secret }), context(env.id));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'The Secret version could not be written.' });
    expect(await (await get()).listForEnvironment(env.id, 'secret')).toMatchObject([{ status: 'healthy', spec: { hasValue: false } }]);
    expect(await (await structural()).listChangesForEnvironment(env.id)).toHaveLength(1);
  });
});
