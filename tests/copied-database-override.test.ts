import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { FakeJobsAdapter } from '../packages/gcp/src/fakes/gcp-jobs';
import { FakeDay2OperationsAdapter } from '../packages/core/src/fakes/operations';
import { applications, DEFAULT_ORGANIZATION_ID, jobs } from '../packages/db/src';
import { recordInstallConflict } from '../packages/db/src/install-identity';
import { DAY2_OPERATION_QUEUE, day2Operations, runOperationsWorker } from '../packages/db/src/operations';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

/**
 * An environment from a copy of another install's database (or one another install was
 * seen working on) asks "Are you sure?" (`copied_database`) instead of refusing. The accepted answer
 * is kept with the record, so the worker started later honours it.
 */
type Harness = Awaited<ReturnType<typeof createHarness>>;
const org = DEFAULT_ORGANIZATION_ID;
const actor = { organizationId: org, actor: 'someone@example.test' };
const OTHER = '0b1d2c3e-4f50-4a6b-8c7d-9e0f1a2b3c4d';
const COPIED = new Set(['copied_database']);
const asked = { status: 409, code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'copied_database' })] };

let harness: Harness;
let targetId: string;
const ops = new FakeDay2OperationsAdapter();

beforeAll(async () => {
  harness = await createHarness();
  targetId = (await harness.targets.register({ projectId: `cdo-${randomUUID().slice(0, 6)}`, displayName: 'Copied', defaultRegion: 'us-central1' })).id;
  await runOperationsWorker(harness.pool, harness.boss, ops);
});
afterAll(async () => { await harness?.close(); });

async function environmentInConflict(name: string) {
  const store = applications(harness.pool, org);
  const app = await store.createApplication({ name: `App ${name} ${randomUUID().slice(0, 6)}` });
  const environment = await store.createEnvironment(app.id, { name, cloudTargetId: targetId, protectionTier: 'standard' });
  return {
    environment,
    conflict: () => recordInstallConflict(harness.pool, { organizationId: org, environmentId: environment.id, kind: 'state_marker', otherInstallId: OTHER }),
  };
}

async function managedDatabase(environmentId: string, name: string) {
  const { rows: [row] } = await harness.pool.query<{ id: string }>(`INSERT INTO managed_resources
      (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
    VALUES ($1, $2, 'database', $3, $4, $4, 'healthy') RETURNING id`,
  [org, environmentId, name, { name, postgresVersion: 'POSTGRES_16', tierPreset: 'micro', storageGb: 20, privateNetworking: true, boundWorkloads: [] }]);
  return row.id;
}

const operationRow = async (id: string) => (await harness.pool.query<{ status: string; confirmed_overrides: string[]; error_message: string | null }>(
  'SELECT status, confirmed_overrides, error_message FROM operations WHERE id = $1', [id])).rows[0];

describe('day-2 operations', () => {
  test('a database backup asks first, proceeds when confirmed, records the answer, and the worker runs it', async () => {
    const { environment, conflict } = await environmentInConflict('ops');
    const databaseId = await managedDatabase(environment.id, 'orders-ops');
    await conflict();
    await expect(day2Operations(harness.pool, harness.boss, actor).triggerDatabaseBackup('managed', databaseId)).rejects.toMatchObject(asked);
    expect((await harness.pool.query('SELECT 1 FROM operations WHERE environment_id = $1', [environment.id])).rowCount).toBe(0);

    const operation = await day2Operations(harness.pool, harness.boss, actor, undefined, COPIED).triggerDatabaseBackup('managed', databaseId);
    expect((await operationRow(operation.id)).confirmed_overrides).toEqual(['copied_database']);
    await expect.poll(async () => (await operationRow(operation.id)).status, { timeout: WAIT_TIME_MS, interval: 200 }).toBe('succeeded');
  });

  test('the worker refuses an admitted operation nobody confirmed', async () => {
    const { environment, conflict } = await environmentInConflict('ops-late');
    const databaseId = await managedDatabase(environment.id, 'orders-late');
    await harness.boss.offWork(DAY2_OPERATION_QUEUE, { wait: true });
    const operation = await day2Operations(harness.pool, harness.boss, actor).triggerDatabaseBackup('managed', databaseId);
    expect((await operationRow(operation.id)).confirmed_overrides).toEqual([]);
    await conflict();
    await runOperationsWorker(harness.pool, harness.boss, ops);
    await expect.poll(async () => (await operationRow(operation.id)).status, { timeout: WAIT_TIME_MS, interval: 200 }).toBe('failed');
    expect((await operationRow(operation.id)).error_message).toContain('made by another Soldeck install');
  });
});

describe('jobs', () => {
  test('running a managed Job asks first, runs when confirmed, and the audit records the accepted warning', async () => {
    const { environment, conflict } = await environmentInConflict('jobs');
    const { rows: [{ id }] } = await harness.pool.query<{ id: string }>(`INSERT INTO managed_resources
        (organization_id, environment_id, resource_type, name, spec, applied_spec, status, compute_driver)
      VALUES ($1, $2, 'job', 'nightly', '{}', '{}', 'healthy', 'cloud_run') RETURNING id`, [org, environment.id]);
    await conflict();
    const port = new FakeJobsAdapter();
    const service = jobs(harness.pool, actor, port);
    await expect(service.run('managed', id, {})).rejects.toMatchObject(asked);
    expect(port.calls).toHaveLength(0);
    await expect(service.run('managed', id, { confirmOverrides: ['copied_database'] }))
      .resolves.toMatchObject({ submission: { operationName: expect.any(String) } });
    const { rows } = await harness.pool.query<{ outcome: string; details: Record<string, unknown> }>(
      `SELECT outcome, details FROM audit_log WHERE environment_id = $1 AND action = 'job_run_override' ORDER BY id`, [environment.id]);
    expect(rows.at(-1)).toMatchObject({ outcome: 'accepted', details: { acceptedOverrides: ['copied_database'] } });
  });
});
