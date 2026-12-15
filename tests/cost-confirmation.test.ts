// "Are you sure?" before a change that costs a lot: Soldeck's own estimate decides, the amount is a
// setting of the install, and the question is asked in every environment, also one whose changes do
// not wait for review, on every path that records a change (form, Blueprint, database clone, API).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  cloneCostConfirmationWarning, costConfirmationWarning, DEFAULT_COST_CONFIRMATION_USD, parseCostConfirmationUsd,
} from '../packages/core/src/cost-confirmation';
import { OVERRIDE_CODES, OverrideRequiredError } from '../packages/core/src/overrides';
import { applications } from '../packages/db/src/applications';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { readInstallSettings, updateInstallSettings } from '../packages/db/src/install-settings';
import { managedExtras } from '../packages/db/src/managed-extras';
import { managedResources } from '../packages/db/src/managed-resources';
import { installSettingsRoute } from '../apps/web/src/install-settings-api';
import { createHarness } from './harness';

const REGION = 'us-central1';
const actor = { actor: 'person@example.test', organizationId: DEFAULT_ORGANIZATION_ID } as const;

/** The database of the evaluation: Soldeck's preview priced it at about $22,479 a month. */
const hugeDatabase = {
  name: 'huge-db', postgresVersion: 'POSTGRES_16', tierPreset: 'medium', storageGb: 65536,
  availabilityType: 'REGIONAL', diskAutoresizeLimitGb: 0,
};
/** The service of the evaluation: 1,000 warm instances, about $39,420 a month. */
const warmService = {
  name: 'warm', port: 8080, cpuPreset: '2', memoryPreset: '4Gi',
  minInstances: 1000, maxInstances: 1000, ingress: 'private', computeDriver: 'cloud_run',
} as const;

function warningOf(error: unknown) {
  expect(error).toBeInstanceOf(OverrideRequiredError);
  const [warning, ...rest] = (error as OverrideRequiredError).warnings;
  expect(rest).toEqual([]);
  return warning!;
}

async function refusal(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return warningOf(error);
  }
  throw new Error('The request was not asked about its cost.');
}

describe('the high_cost warning', () => {
  it('is a known warning code', () => {
    expect(OVERRIDE_CODES).toContain('high_cost');
    expect(DEFAULT_COST_CONFIRMATION_USD).toBe(100);
  });

  it('asks also where Soldeck has no price, saying it cannot estimate the cost, and always asks about unlimited growth', () => {
    const database = { resourceType: 'database' as const, spec: hugeDatabase };
    // A region missing from the price table (a new Google region), and a read replica in one.
    const unpricedRegion = costConfirmationWarning([{ before: null, after: database }], 'europe-west15', 100);
    expect(unpricedRegion?.code).toBe('high_cost');
    expect(unpricedRegion?.message).toContain('The database huge-db has a fixed monthly charge, but Soldeck has no price for this region (europe-west15), '
      + "so it can't estimate the cost.");
    expect(unpricedRegion?.message).toContain('The storage of the database huge-db increases on its own with no limit');
    const withReplica = { ...database, spec: { ...hugeDatabase, diskAutoresizeLimitGb: 100, readReplicas: [{ name: 'huge-r1', region: 'europe-west15', tierPreset: 'small' }] } };
    expect(costConfirmationWarning([{ before: null, after: withReplica }], REGION, 100)?.message)
      .toContain("Soldeck has no price for this region (europe-west15), so it can't estimate the cost.");
    // A small service with warm instances in an unpriced region asks too; one that scales to zero has no fixed charge.
    const warm = { resourceType: 'service' as const, spec: { ...warmService, minInstances: 1 } };
    expect(costConfirmationWarning([{ before: null, after: warm }], 'europe-west15', 100)?.message).toContain('The service warm has a fixed monthly charge');
    expect(costConfirmationWarning([{ before: null, after: { ...warm, spec: { ...warm.spec, minInstances: 0 } } }], 'europe-west15', 100)).toBeNull();
    // An edit that leaves what makes up the charge as it was is not asked again.
    expect(costConfirmationWarning([{ before: withReplica, after: { ...withReplica, spec: { ...withReplica.spec, deletionProtection: false } } }], REGION, 100))
      .toBeNull();
  });

  it('asks for the expensive database and service of the evaluation, with the estimate and the amount', () => {
    const database = costConfirmationWarning([{ before: null, after: { resourceType: 'database', spec: hugeDatabase } }], REGION, 100);
    expect(database?.code).toBe('high_cost');
    expect(database?.message).toContain('This change adds about $22,479 a month in fixed charges');
    expect(database?.message).toContain('the database huge-db: about $22,');
    expect(database?.message).toContain('(new)');
    expect(database?.message).toContain('more than $100 a month (you can change this amount in Settings)');
    expect(database?.message).toContain('increases on its own with no limit');

    const service = costConfirmationWarning([{ before: null, after: { resourceType: 'service', spec: warmService } }], REGION, 100);
    expect(service?.message).toContain('This change adds about $39,420 a month in fixed charges');
    expect(service?.message).toContain('the service warm');
  });

  it('stays quiet for small things, and compares an edit with what is in Google Cloud now', () => {
    const micro = { name: 'small-db', postgresVersion: 'POSTGRES_16', tierPreset: 'micro', storageGb: 10, diskAutoresizeLimitGb: 100 };
    expect(costConfirmationWarning([{ before: null, after: { resourceType: 'database', spec: micro } }], REGION, 100)).toBeNull();
    expect(costConfirmationWarning([{ before: null, after: { resourceType: 'job', spec: { name: 'nightly', schedule: '0 1 * * *' } } }], REGION, 100)).toBeNull();
    // micro to small: about $42 more, under $100.
    expect(costConfirmationWarning([{ before: { resourceType: 'database', spec: micro },
      after: { resourceType: 'database', spec: { ...micro, tierPreset: 'small' } } }], REGION, 100)).toBeNull();
    // small zonal to medium Regional: about $150 more.
    const raised = costConfirmationWarning([{ before: { resourceType: 'database', spec: { ...micro, tierPreset: 'small' } },
      after: { resourceType: 'database', spec: { ...micro, tierPreset: 'medium', availabilityType: 'REGIONAL' } } }], REGION, 100);
    expect(raised?.message).toContain('was about $51 a month');
    // Cheaper is never asked.
    expect(costConfirmationWarning([{ before: { resourceType: 'service', spec: warmService },
      after: { resourceType: 'service', spec: { ...warmService, minInstances: 10 } } }], REGION, 100)).toBeNull();
    // A lower amount asks sooner; 0 asks about any fixed charge added.
    expect(costConfirmationWarning([{ before: null, after: { resourceType: 'database', spec: micro } }], REGION, 5)?.message)
      .toContain('more than $5 a month');
    expect(costConfirmationWarning([{ before: null, after: { resourceType: 'database', spec: micro } }], REGION, 0)?.message)
      .toContain('any change that adds a fixed monthly charge');
  });

  it('asks when a change starts unlimited storage growth, not for a database that already had none', () => {
    const limited = { name: 'grow-db', postgresVersion: 'POSTGRES_16', tierPreset: 'micro', storageGb: 10, diskAutoresizeLimitGb: 100 };
    const unlimited = { ...limited, diskAutoresizeLimitGb: 0 };
    const removed = costConfirmationWarning([{ before: { resourceType: 'database', spec: limited }, after: { resourceType: 'database', spec: unlimited } }], REGION, 100);
    expect(removed?.message).toContain('The storage of the database grow-db increases on its own with no limit');
    expect(removed?.message).not.toContain('Settings');
    expect(costConfirmationWarning([{ before: null, after: { resourceType: 'database', spec: unlimited } }], REGION, 100)).not.toBeNull();
    expect(costConfirmationWarning([{ before: { resourceType: 'database', spec: unlimited },
      after: { resourceType: 'database', spec: { ...unlimited, maxConnections: 200 } } }], REGION, 100)).toBeNull();
  });

  it('names a clone charged like an expensive source, and a clone with no growth limit', () => {
    const source = { resourceType: 'database' as const, region: REGION, metadata: { tier: 'db-custom-8-30720', availabilityType: 'REGIONAL', diskSizeGb: 500 } };
    expect(cloneCostConfirmationWarning(source, 1000, 100, 'copy-db')?.message).toContain('The clone copy-db is a second database charged like its source');
    const cheap = { ...source, metadata: { tier: 'db-f1-micro', diskSizeGb: 10 } };
    expect(cloneCostConfirmationWarning(cheap, 100, 100, 'copy-db')).toBeNull();
    expect(cloneCostConfirmationWarning(cheap, 0, 100, 'copy-db')?.message).toContain('increases on its own with no limit');
  });

  it('takes only a whole number of dollars in range as the amount', () => {
    expect(parseCostConfirmationUsd(250)).toBe(250);
    expect(parseCostConfirmationUsd(0)).toBe(0);
    for (const bad of [-1, 1.5, '100', null, undefined, 100_001]) expect(() => parseCostConfirmationUsd(bad)).toThrow(/whole number/);
  });
});

describe('asking before an expensive change is recorded', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  const resources = () => managedResources(harness.pool, harness.boss, actor);
  const extras = () => managedExtras(harness.pool, harness.boss, actor);

  /** An environment whose changes apply as soon as their preview is ready: the question is the only stop. */
  async function unreviewed(name: string) {
    const target = await harness.targets.register({ projectId: `cost-${name}`, displayName: name, defaultRegion: REGION });
    return applications(harness.pool, DEFAULT_ORGANIZATION_ID).createProjectEnvironment(target.id,
      { name, protectionTier: 'standard', reviewChanges: false }, new Set(['review_changes_off']));
  }
  const changes = async (environmentId: string) => (await harness.pool.query(
    'SELECT id FROM structural_changes WHERE environment_id = $1', [environmentId])).rowCount;
  const audited = async (changeId: string) => (await harness.pool.query(
    `SELECT details FROM audit_log WHERE details->>'changeId' = $1 AND action = 'structural_plan_requested'`, [changeId])).rows[0]?.details;

  beforeAll(async () => {
    harness = await createHarness();
  });
  afterAll(async () => {
    await harness.pool.query('DELETE FROM soldeck_install_settings');
    await harness.close();
  });

  it('asks for the evaluation database before anything is recorded, then records it with the answer', async () => {
    const env = await unreviewed('database');
    const warning = await refusal(extras().upsertDatabase(env.id, hugeDatabase));
    expect(warning.code).toBe('high_cost');
    expect(warning.message).toContain('about $22,');
    expect(await changes(env.id)).toBe(0);
    expect((await harness.pool.query('SELECT 1 FROM managed_resources WHERE environment_id = $1', [env.id])).rowCount).toBe(0);

    const { change } = await extras().upsertDatabase(env.id, hugeDatabase, new Set(['high_cost']));
    expect((await audited(change.id))?.acceptedOverrides).toContain('high_cost');
  });

  it('asks for 1,000 warm service instances, and not for a service that scales to zero', async () => {
    const env = await unreviewed('service');
    expect((await refusal(resources().upsertService(env.id, warmService))).code).toBe('high_cost');
    expect(await changes(env.id)).toBe(0);
    const { change } = await resources().upsertService(env.id, { ...warmService, name: 'idle', minInstances: 0, maxInstances: 3 });
    expect(change.id).toBeTruthy();
  });

  it('asks for a Blueprint whose resources together cost more than the amount', async () => {
    const env = await unreviewed('blueprint');
    const input = { blueprintId: 'web-app-postgres', params: { stackPrefix: 'big', databaseTier: 'medium' }, requestId: randomUUID() };
    const warning = await refusal(resources().launchBlueprint(env.id, input));
    expect(warning.message).toContain('the database big-db');
    expect(await changes(env.id)).toBe(0);
    const launched = await resources().launchBlueprint(env.id, { ...input, confirmOverrides: ['high_cost'] });
    expect(launched.replayed).toBe(false);
    // A micro database stays under the default amount.
    const small = await resources().launchBlueprint((await unreviewed('blueprint-small')).id,
      { blueprintId: 'web-app-postgres', params: { stackPrefix: 'small' }, requestId: randomUUID() });
    expect(small.replayed).toBe(false);
  });

  it('uses the amount saved in Settings, and records the change in Activity', async () => {
    expect(await readInstallSettings(harness.pool)).toEqual({ costConfirmationUsd: 100 });
    const env = await unreviewed('setting');
    const small = { name: 'setting-db', postgresVersion: 'POSTGRES_16', tierPreset: 'small', storageGb: 10 };
    await updateInstallSettings(harness.pool, actor, { costConfirmationUsd: 20 });
    expect(await readInstallSettings(harness.pool)).toEqual({ costConfirmationUsd: 20 });
    expect((await refusal(extras().upsertDatabase(env.id, small))).message).toContain('more than $20 a month');
    await updateInstallSettings(harness.pool, actor, { costConfirmationUsd: 100 });
    await extras().upsertDatabase(env.id, small);
    const { rows } = await harness.pool.query(
      `SELECT actor, details FROM audit_log WHERE action = 'install_cost_confirmation_changed' ORDER BY id`);
    expect(rows.map(row => row.details)).toEqual([{ previousUsd: 100, costConfirmationUsd: 20 }, { previousUsd: 20, costConfirmationUsd: 100 }]);
    expect(rows[0].actor).toBe(actor.actor);
  });

  it('answers the setting over the API: read, refused when out of range, saved when valid', async () => {
    const route = installSettingsRoute(async () => ({
      read: () => readInstallSettings(harness.pool),
      update: input => updateInstallSettings(harness.pool, actor, input),
    }));
    const request = (method: string, body?: unknown) => new Request('http://localhost/api/install/settings', {
      method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const read = await route.detail(request('GET'));
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual({ costConfirmationUsd: 100 });
    const refused = await route.update(request('PATCH', { costConfirmationUsd: -5 }));
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ code: 'invalid_setting' });
    const saved = await route.update(request('PATCH', { costConfirmationUsd: 300 }));
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ costConfirmationUsd: 300 });
    await updateInstallSettings(harness.pool, actor, { costConfirmationUsd: 100 });
  });
});
