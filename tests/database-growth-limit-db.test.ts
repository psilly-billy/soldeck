import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultDiskGrowthLimitGb, parseDatabaseSpec } from '../packages/core/src/managed-extras';
import { type StructuralChange } from '../packages/core/src/managed-resources';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { applications } from '../packages/db/src/applications';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { managedExtras } from '../packages/db/src/managed-extras';
import { managedResources, runStructuralWorker } from '../packages/db/src/managed-resources';
import { FakeDay2OperationsAdapter } from '../packages/core/src/fakes/operations';
import { day2Operations, runOperationsWorker } from '../packages/db/src/operations';
import { createOperationHandler } from '../apps/web/src/operations-api';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

const organizationId = DEFAULT_ORGANIZATION_ID;
const base = { postgresVersion: 'POSTGRES_16', tierPreset: 'micro', storageGb: 10, privateNetworking: true, boundWorkloads: [] };

describe('default storage growth limit', () => {
  it('is twice the size, at least 100 GB, for a new database that names none', () => {
    expect(defaultDiskGrowthLimitGb(10)).toBe(100);
    expect(defaultDiskGrowthLimitGb(80)).toBe(160);
    expect(defaultDiskGrowthLimitGb(40000)).toBe(65536);
    expect(parseDatabaseSpec({ ...base, name: 'a' }).diskAutoresizeLimitGb).toBe(100);
    expect(parseDatabaseSpec({ ...base, name: 'a', storageGb: 300 }).diskAutoresizeLimitGb).toBe(600);
    // Chosen explicitly: no limit, or a fixed size, stays what was chosen.
    expect(parseDatabaseSpec({ ...base, name: 'a', diskAutoresizeLimitGb: 0 }).diskAutoresizeLimitGb).toBe(0);
    expect(parseDatabaseSpec({ ...base, name: 'a', diskAutoresize: false }).diskAutoresizeLimitGb).toBe(0);
  });
});

describe('storage growth limit of stored databases', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  let cloudTargetId: string;
  const tofu = new FakeOpenTofuExecutionAdapter();
  const structural = () => managedResources(harness.pool, harness.boss, organizationId);
  const extras = () => managedExtras(harness.pool, harness.boss, organizationId);

  async function environment(name: string) {
    const app = applications(harness.pool, organizationId);
    const application = await app.createApplication({ name: 'App ' + name });
    return app.createEnvironment(application.id, { reviewChanges: false, name, protectionTier: 'standard', cloudTargetId }, new Set(['review_changes_off']));
  }

  async function settled(id: string) {
    await expect.poll(async () => (await structural().getChange(id)).status, { timeout: WAIT_TIME_MS, interval: 100 }).toBe('succeeded');
    return structural().getChange(id);
  }

  async function stored(environmentId: string, name: string) {
    const { rows: [row] } = await harness.pool.query<{ spec: Record<string, unknown> }>(
      `SELECT spec FROM managed_resources WHERE environment_id = $1 AND resource_type = 'database' AND name = $2`, [environmentId, name]);
    return row.spec;
  }

  const opsPort = new FakeDay2OperationsAdapter();
  const ops = () => day2Operations(harness.pool, harness.boss, { actor: 'test-operator', organizationId }, opsPort);

  beforeAll(async () => {
    harness = await createHarness();
    await runStructuralWorker(harness.pool, harness.boss, tofu);
    await runOperationsWorker(harness.pool, harness.boss, opsPort);
    cloudTargetId = (await harness.targets.register({ projectId: 'soldeck-growth', displayName: 'Growth', defaultRegion: 'us-central1' })).id;
  });

  afterAll(async () => {
    await harness?.close();
  });

  it('gives a new database the default limit and names its cost and ceiling in the preview', async () => {
    const env = await environment('new-db');
    const { change } = await extras().upsertDatabase(env.id, { ...base, name: 'fresh' }) as { change: StructuralChange };
    const done = await settled(change.id);
    expect((await stored(env.id, 'fresh')).diskAutoresizeLimitGb).toBe(100);
    expect(done.planOutput).toContain('Database fresh (new): about $9 a month. Storage increases on its own up to 100 GB');
  });

  it('keeps no limit on a database stored before the default, on every edit that names none, and says so', async () => {
    const env = await environment('old-db');
    const { change } = await extras().upsertDatabase(env.id, { ...base, name: 'legacy', diskAutoresizeLimitGb: 0 }) as { change: StructuralChange };
    await settled(change.id);
    // As a database created before the limit existed was stored: no limit field at all.
    await harness.pool.query(`UPDATE managed_resources SET spec = spec - 'diskAutoresizeLimitGb', applied_spec = applied_spec - 'diskAutoresizeLimitGb'
      WHERE environment_id = $1 AND name = 'legacy'`, [env.id]);

    const edit = await extras().upsertDatabase(env.id, { ...base, name: 'legacy', storageGb: 20 }) as { change: StructuralChange };
    const done = await settled(edit.change.id);
    expect((await stored(env.id, 'legacy')).diskAutoresizeLimitGb).toBe(0);
    expect(done.planOutput).toContain('Database legacy: about $11 a month, was about $9 a month. Storage increases on its own with no limit, as before. Set a storage growth limit in its settings to cap it.');

    // Setting one is the user's choice, and it is kept by the next edit that names none.
    const limited = await extras().upsertDatabase(env.id, { ...base, name: 'legacy', storageGb: 20, diskAutoresizeLimitGb: 50 }) as { change: StructuralChange };
    expect((await settled(limited.change.id)).planOutput).toContain('Database legacy: about $11 a month, as before. Storage increases on its own up to 50 GB');
    await settled((await extras().upsertDatabase(env.id, { ...base, name: 'legacy', storageGb: 30 }) as { change: StructuralChange }).change.id);
    expect((await stored(env.id, 'legacy')).diskAutoresizeLimitGb).toBe(50);
  });

  it('refuses an edit that grows the disk past the kept limit instead of changing the limit silently', async () => {
    const env = await environment('limit-db');
    await settled((await extras().upsertDatabase(env.id, { ...base, name: 'capped', diskAutoresizeLimitGb: 40 }) as { change: StructuralChange }).change.id);
    await expect(extras().upsertDatabase(env.id, { ...base, name: 'capped', storageGb: 60 }))
      .rejects.toThrow('The storage growth limit of capped is 40 GB, less than the new size of 60 GB. Raise the limit too, or set it to 0 for no limit.');
    expect((await stored(env.id, 'capped')).diskAutoresizeLimitGb).toBe(40);
  });

  it("a clone gets the default limit or the one chosen, not the source's no-limit setting, and the preview names it", async () => {
    const env = await environment('clone-db');
    const { change } = await extras().upsertDatabase(env.id, { ...base, name: 'unlimited', diskAutoresizeLimitGb: 0 }) as { change: StructuralChange };
    await settled(change.id);
    const { rows: [source] } = await harness.pool.query<{ id: string }>(
      `SELECT id FROM managed_resources WHERE environment_id = $1 AND name = 'unlimited'`, [env.id]);
    // The fake records a clone when it is submitted; the next clone of the same source waits until the
    // operation has finished, or it meets "already has an active operation".
    const finished = (id: string) => expect.poll(async () => (await ops().getOperation(id)).status,
      { timeout: WAIT_TIME_MS, interval: 100 }).toBe('succeeded');

    const byDefault = await ops().requestDatabaseClone('managed', source.id, env.id, 'unlimited-copy');
    expect(byDefault.previewSummary).toContain('Storage growth limit of the clone: twice its disk size, at least 100 GB.');
    // A clone is a second instance of the source's machine and disk: the preview names what it costs.
    expect(byDefault.previewSummary).toContain('Approximate cost of the clone: about $9 a month (db-f1-micro, 10 GB disk), like the source. '
      + 'With its disk grown to the limit: about $25 a month.');
    await finished(byDefault.id);
    expect(opsPort.databaseClones).toHaveLength(1);
    expect(opsPort.databaseClones[0]).not.toHaveProperty('storageGrowthLimitGb');

    // Through the API route, as the clone form sends it.
    const response = await createOperationHandler(new Request('http://localhost/api/operations', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        operationType: 'db_clone', sourceOwnership: 'managed', sourceDatabaseId: source.id,
        targetEnvironmentId: env.id, targetInstanceName: 'unlimited-copy-2', storageGrowthLimitGb: 250,
      }),
    }), async () => ops(), () => opsPort);
    expect(response.status).toBe(202);
    const chosen = await response.json() as { id: string; previewSummary: string };
    expect(chosen.previewSummary).toContain('Storage growth limit of the clone: 250 GB');
    expect(chosen.previewSummary).toContain('Approximate cost of the clone: about $9 a month (db-f1-micro, 10 GB disk), like the source. '
      + 'With its disk grown to the limit: about $50 a month.');
    await finished(chosen.id);
    expect(opsPort.databaseClones).toHaveLength(2);
    expect(opsPort.databaseClones[1]).toMatchObject({ storageGrowthLimitGb: 250 });

    // Entering 0 keeps no limit: it is asked first (storage that can only grow), then the preview says so,
    // and 0 reaches the worker (which sets 0 on the clone).
    await expect(ops().requestDatabaseClone('managed', source.id, env.id, 'unlimited-copy-3', undefined, 0)).rejects.toMatchObject({
      code: 'confirmation_required',
      warnings: [expect.objectContaining({ code: 'high_cost', message: expect.stringContaining('The storage of unlimited-copy-3 increases on its own with no limit') })],
    });
    const unlimited = await day2Operations(harness.pool, harness.boss, { actor: 'test-operator', organizationId }, opsPort, new Set(['high_cost']))
      .requestDatabaseClone('managed', source.id, env.id, 'unlimited-copy-3', undefined, 0);
    expect(unlimited.previewSummary).toContain('Storage growth limit of the clone: no limit.');
    expect(unlimited.previewSummary).toContain('Its disk can grow with no limit.');
    await finished(unlimited.id);
    expect(opsPort.databaseClones).toHaveLength(3);
    expect(opsPort.databaseClones[2]).toMatchObject({ storageGrowthLimitGb: 0 });

    await expect(ops().requestDatabaseClone('managed', source.id, env.id, 'bad-copy', undefined, -1))
      .rejects.toThrow('Storage growth limit must be a whole number of GB from 0 (no limit) to 65536.');
  }, 90000);
});
