/**
 * Cloud SQL offers no shared-core machine (db-f1-micro, db-g1-small) in asia-southeast4 or us-west8, two
 * regions of Soldeck's price table (seen live: `gcloud sql tiers list`). A micro database there failed only
 * when Google was asked to create it, after the user approved the change. It is now refused before anything
 * is created, on the server (database form and Blueprint launch) and in both forms, naming the tiers offered.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PRICED_REGIONS } from '../packages/core/src/gcp-prices';
import { NO_SHARED_CORE_REGIONS, databaseTierProblem, databaseTiersIn } from '../packages/core/src/cloud-sql-tiers';
import { DATABASE_MACHINES } from '../packages/core/src/cost-estimate';
import { applications } from '../packages/db/src/applications';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { managedExtras } from '../packages/db/src/managed-extras';
import { managedResources } from '../packages/db/src/managed-resources';
import { initialValues, validate } from '../apps/web/src/components/workspace/resource-form-model';
import { blueprintTierIn, defaultBlueprintParams } from '../apps/web/src/components/workspace/blueprints-model';
import { getBlueprintDefinition } from '../packages/core/src/blueprints';
import { createHarness } from './harness';

const REFUSAL = 'Cloud SQL does not offer the micro database tier in asia-southeast4: it has no shared-core machines there. Choose small, medium, large or xlarge.';

describe('the tiers Cloud SQL offers in a region', () => {
  it('has no micro in the two regions without shared-core machines, and every tier elsewhere', () => {
    expect(NO_SHARED_CORE_REGIONS.every(region => PRICED_REGIONS.includes(region))).toBe(true);
    expect(databaseTiersIn('asia-southeast4')).toEqual(['small', 'medium', 'large', 'xlarge']);
    expect(databaseTiersIn('us-west8')).toEqual(['small', 'medium', 'large', 'xlarge']);
    expect(databaseTiersIn('europe-west1')).toEqual(['micro', 'small', 'medium', 'large', 'xlarge']);
    expect(databaseTierProblem('micro', 'asia-southeast4')).toBe(REFUSAL);
    expect(databaseTierProblem('small', 'asia-southeast4')).toBeNull();
    // Only micro is shared-core: small and medium are dedicated-core custom machines, offered in every region.
    expect(DATABASE_MACHINES.micro.machineType).toBe('db-f1-micro');
    expect([DATABASE_MACHINES.small.machineType, DATABASE_MACHINES.medium.machineType].every(type => type.startsWith('db-custom-'))).toBe(true);
  });

  it('the database form refuses micro there, starts a new database on small, and keeps an applied tier', () => {
    const values = { ...initialValues(), name: 'main', tierPreset: 'micro' as const };
    expect(validate('database', values, { region: 'asia-southeast4' })).toBe(REFUSAL);
    expect(validate('database', { ...values, tierPreset: 'small' }, { region: 'asia-southeast4' })).toBeNull();
    expect(validate('database', values, { region: 'asia-southeast4', appliedTier: 'micro' })).toBeNull();
    expect(validate('database', values, { region: 'europe-west1' })).toBeNull();
  });

  it('the Blueprint form starts on the smallest tier offered in the project\'s region', () => {
    const n8n = getBlueprintDefinition('n8n-automation')!;
    expect(defaultBlueprintParams(n8n, 'us-west8').databaseTier).toBe('small');
    expect(defaultBlueprintParams(n8n, 'europe-west1').databaseTier).toBe('micro');
    expect(defaultBlueprintParams(n8n).databaseTier).toBe('micro');
    expect(blueprintTierIn('medium', 'us-west8')).toBe('medium');
  });
});

describe('the server', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  const actor = { actor: 'person@example.test', organizationId: DEFAULT_ORGANIZATION_ID } as const;
  let envId: string;
  /** Its own environment: the database above leaves an active change on the first one. */
  let blueprintEnvId: string;

  beforeAll(async () => {
    harness = await createHarness();
    const target = await harness.targets.register({ projectId: 'tier-region', displayName: 'tiers', defaultRegion: 'asia-southeast4' });
    const apps = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
    const app = await apps.createApplication({ name: `Tiers ${randomUUID().slice(0, 6)}` });
    envId = (await apps.createEnvironment(app.id, { name: 'tiers', protectionTier: 'standard', cloudTargetId: target.id })).id;
    blueprintEnvId = (await apps.createEnvironment(app.id, { name: 'blueprint', protectionTier: 'standard', cloudTargetId: target.id })).id;
  });
  afterAll(async () => { await harness?.close(); });

  it('refuses a micro database there before anything is created, and accepts small', async () => {
    const extras = managedExtras(harness.pool, harness.boss, actor);
    const database = { name: 'main', postgresVersion: 'POSTGRES_16', tierPreset: 'micro', storageGb: 10 };
    await expect(extras.upsertDatabase(envId, database)).rejects.toThrow(REFUSAL);
    expect((await harness.pool.query('SELECT 1 FROM managed_resources WHERE environment_id = $1', [envId])).rowCount).toBe(0);
    await expect(extras.upsertDatabase(envId, { ...database, tierPreset: 'small' })).resolves.toMatchObject({ resource: { name: 'main' } });
  });

  it('a Blueprint launch with a micro database there is blocked in the preview and refused, with small it can launch', async () => {
    const service = managedResources(harness.pool, harness.boss, actor);
    const micro = { blueprintId: 'web-app-postgres', params: { stackPrefix: 'tiers', databaseTier: 'micro' } };
    await expect(service.previewBlueprint(blueprintEnvId, micro)).resolves.toMatchObject({
      canLaunch: false, blockers: [{ code: 'database_tier_unavailable', error: REFUSAL }],
    });
    await expect(service.launchBlueprint(blueprintEnvId, { ...micro, requestId: randomUUID() }))
      .rejects.toMatchObject({ code: 'database_tier_unavailable', message: REFUSAL });
    expect((await harness.pool.query('SELECT 1 FROM blueprint_launches WHERE environment_id = $1', [blueprintEnvId])).rowCount).toBe(0);
    await expect(service.previewBlueprint(blueprintEnvId, { ...micro, params: { stackPrefix: 'tiers', databaseTier: 'small' } }))
      .resolves.toMatchObject({ blockers: [] });
  });
});
