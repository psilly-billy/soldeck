import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseDefaults, keptSafetySettings, parseDatabaseSpec, type DatabaseSpec,
} from '../packages/core/src/managed-extras';
import { expandBlueprint } from '../packages/core/src/blueprints';
import { estimateResourceCost, POINT_IN_TIME_RECOVERY_COST, type ResourceCost } from '../packages/core/src/cost-estimate';
import { type StructuralChange } from '../packages/core/src/managed-resources';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { buildOpenTofuVariables } from '../apps/worker/src/opentofu-variables';
import { initialValues } from '../apps/web/src/components/workspace/resource-form-model';
import type { WorkspaceResource } from '../apps/web/src/components/workspace/model';
import { applications } from '../packages/db/src/applications';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { managedExtras } from '../packages/db/src/managed-extras';
import { managedResources, runStructuralWorker } from '../packages/db/src/managed-resources';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

const base = { postgresVersion: 'POSTGRES_16', tierPreset: 'micro', storageGb: 10, privateNetworking: true, boundWorkloads: [] };
const target = { organizationId: 'org', environmentId: 'env', projectId: 'project', region: 'us-central1' };

describe('safety settings of a new database', () => {
  it('turns on deletion protection and point-in-time recovery when the request names neither', () => {
    expect(databaseDefaults).toMatchObject({ deletionProtection: true, pointInTimeRecovery: true });
    expect(parseDatabaseSpec({ ...base, name: 'fresh' })).toMatchObject({ deletionProtection: true, pointInTimeRecovery: true });
    // Without automated backups, point-in-time recovery cannot run: it stays off instead of failing.
    expect(parseDatabaseSpec({ ...base, name: 'fresh', backupEnabled: false })).toMatchObject({ pointInTimeRecovery: false });
    // Turning either off is the user's choice.
    expect(parseDatabaseSpec({ ...base, name: 'fresh', deletionProtection: false, pointInTimeRecovery: false }))
      .toMatchObject({ deletionProtection: false, pointInTimeRecovery: false });
    expect(() => parseDatabaseSpec({ ...base, name: 'fresh', deletionProtection: 'yes' })).toThrow('Deletion protection must be enabled or disabled.');
  });

  it('reaches OpenTofu as Cloud SQL deletion protection and point-in-time recovery', () => {
    const variables = buildOpenTofuVariables(target, [{ id: 'db', resourceType: 'database', spec: parseDatabaseSpec({ ...base, name: 'fresh' }) }]);
    expect(variables.databases).toMatchObject({ db: { deletion_protection: true, point_in_time_recovery: true } });
  });

  it('blueprints that create a database get the same defaults', () => {
    const database = expandBlueprint('web-app-postgres', { stackPrefix: 'shop' }, 'request-1').find(item => item.resourceType === 'database');
    expect(database?.spec).toMatchObject({ deletionProtection: true, pointInTimeRecovery: true });
  });

  it('the new-database form starts with both ticked; an existing database shows what it has', () => {
    expect(initialValues()).toMatchObject({ deletionProtection: true, pointInTimeRecovery: true });
    const legacy = { name: 'legacy', managed: { spec: { ...base, name: 'legacy', pointInTimeRecovery: false }, appliedSpec: {} } } as unknown as WorkspaceResource;
    expect(initialValues(legacy)).toMatchObject({ deletionProtection: false, pointInTimeRecovery: false });
  });

  it('names what point-in-time recovery costs: no fixed charge, with the source sentence', () => {
    expect(POINT_IN_TIME_RECOVERY_COST.monthlyUsd).toBe(0);
    const on = estimateResourceCost({ resourceType: 'database', spec: parseDatabaseSpec({ ...base, name: 'a' }) }, 'us-central1') as ResourceCost;
    const off = estimateResourceCost({ resourceType: 'database', spec: parseDatabaseSpec({ ...base, name: 'a', pointInTimeRecovery: false }) }, 'us-central1') as ResourceCost;
    expect(on.monthlyUsd).toBe(off.monthlyUsd);
    expect(on.byUse).toContain(`Point-in-time recovery: ${POINT_IN_TIME_RECOVERY_COST.note}`);
    expect(off.byUse).not.toContain('Point-in-time recovery');
  });
});

describe('safety settings of a stored database', () => {
  const legacy = { ...parseDatabaseSpec({ ...base, name: 'legacy', pointInTimeRecovery: false }) } as Partial<DatabaseSpec>;
  delete legacy.deletionProtection;

  it('an edit that names neither keeps what the database has', () => {
    const edit = { ...base, name: 'legacy', storageGb: 20 };
    const kept = keptSafetySettings(parseDatabaseSpec(edit), edit, legacy);
    expect(kept).not.toHaveProperty('deletionProtection');
    expect(kept.pointInTimeRecovery).toBe(false);
    expect(kept.storageGb).toBe(20);
    // A named value is the user's choice.
    const named = { ...edit, deletionProtection: true, pointInTimeRecovery: true };
    expect(keptSafetySettings(parseDatabaseSpec(named), named, legacy)).toMatchObject({ deletionProtection: true, pointInTimeRecovery: true });
    // Read replicas need point-in-time recovery: kept off, they are refused with the parser's sentence.
    const replicas = { ...edit, readReplicas: [{ name: 'legacy-r1', tierPreset: 'small', storageGb: 20 }] };
    expect(() => keptSafetySettings(parseDatabaseSpec(replicas), replicas, legacy))
      .toThrow('Read replicas require automated backups and point-in-time recovery.');
  });
});

describe('safety settings through the API', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  let cloudTargetId: string;
  const tofu = new FakeOpenTofuExecutionAdapter();
  const structural = () => managedResources(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);
  const extras = () => managedExtras(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);

  async function environment(name: string) {
    const app = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
    const application = await app.createApplication({ name: 'App ' + name });
    return app.createEnvironment(application.id, { reviewChanges: false, name, protectionTier: 'standard', cloudTargetId }, new Set(['review_changes_off']));
  }
  async function settled(id: string) {
    await expect.poll(async () => (await structural().getChange(id)).status, { timeout: WAIT_TIME_MS, interval: 100 }).toBe('succeeded');
  }
  async function stored(environmentId: string, name: string) {
    const { rows: [row] } = await harness.pool.query<{ spec: Record<string, unknown>; applied: Record<string, unknown> }>(
      `SELECT spec, applied_spec AS applied FROM managed_resources WHERE environment_id = $1 AND resource_type = 'database' AND name = $2`,
      [environmentId, name]);
    return row;
  }

  beforeAll(async () => {
    harness = await createHarness();
    await runStructuralWorker(harness.pool, harness.boss, tofu);
    cloudTargetId = (await harness.targets.register({ projectId: 'soldeck-safety', displayName: 'Safety', defaultRegion: 'us-central1' })).id;
  });
  afterAll(async () => { await harness?.close(); });

  it('a new database is stored with deletion protection and point-in-time recovery on', async () => {
    const env = await environment('new-db');
    const { change } = await extras().upsertDatabase(env.id, { ...base, name: 'fresh' }) as { change: StructuralChange };
    await settled(change.id);
    const row = await stored(env.id, 'fresh');
    expect(row.spec).toMatchObject({ deletionProtection: true, pointInTimeRecovery: true });
    // Protection does its job: deleting is refused, with what to do, until the delete itself confirms
    // turning it off (one trip), or it is turned off and applied first.
    const { rows: [resource] } = await harness.pool.query<{ id: string }>(
      `SELECT id FROM managed_resources WHERE environment_id = $1 AND name = 'fresh'`, [env.id]);
    const remove = (turnOffDeletionProtection?: boolean) => extras().removeManagedResource(env.id, resource.id, 'database',
      { databaseNameConfirmation: 'fresh', backup: { mode: 'final_backup', retentionDays: 30 },
        ...(turnOffDeletionProtection === undefined ? {} : { turnOffDeletionProtection }) });
    await expect(remove()).rejects.toThrow(expect.objectContaining({ code: 'deletion_protection_confirmation_required',
      message: 'Database fresh has deletion protection on. Nothing was deleted. Confirm that Soldeck turns deletion protection off '
        + 'and deletes it (the checkbox in the dialog, or "turnOffDeletionProtection" in an API request).' }));
    await expect(remove(false)).rejects.toThrow(/deletion protection on/);
    const removal = await remove(true) as { change: StructuralChange };
    expect(removal).toBeTruthy();
    const { rows: [choice] } = await harness.pool.query<{ deletionChoice: Record<string, unknown> }>(
      'SELECT deletion_choice AS "deletionChoice" FROM managed_resources WHERE id = $1', [resource.id]);
    expect(choice.deletionChoice).toMatchObject({ turnOffDeletionProtection: true });
  });

  it('a database stored before the defaults keeps them off on an edit that names neither, so its preview changes neither', async () => {
    const env = await environment('old-db');
    const { change } = await extras().upsertDatabase(env.id, { ...base, name: 'legacy', pointInTimeRecovery: false }) as { change: StructuralChange };
    await settled(change.id);
    // As a database created before the defaults was stored: no deletion protection field at all.
    await harness.pool.query(`UPDATE managed_resources SET spec = spec - 'deletionProtection', applied_spec = applied_spec - 'deletionProtection'
      WHERE environment_id = $1 AND name = 'legacy'`, [env.id]);

    const edit = await extras().upsertDatabase(env.id, { ...base, name: 'legacy', storageGb: 20 }) as { change: StructuralChange };
    await settled(edit.change.id);
    const row = await stored(env.id, 'legacy');
    expect(row.spec).not.toHaveProperty('deletionProtection');
    expect(row.spec).toMatchObject({ pointInTimeRecovery: false, storageGb: 20 });
    const variables = buildOpenTofuVariables(target, [{ id: 'db', resourceType: 'database', spec: row.spec as unknown as DatabaseSpec }]);
    expect(variables.databases).toMatchObject({ db: { deletion_protection: false, point_in_time_recovery: false } });
  });
});
