import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  BLUEPRINT_CATALOG, BLUEPRINT_SETUP_MAX_TRIES, blueprintSetup, expandBlueprint, NODE_POSTGRES_URL_NOTE,
} from '../packages/core/src/blueprints';
import { ALL_CHECKED_PERMISSIONS } from '../packages/core/src/gcp-permissions';
import { POINT_IN_TIME_RECOVERY_COST } from '../packages/core/src/gcp-prices';
import {
  BLUEPRINT_DESCRIPTIONS,
  blueprintPermissions,
  blueprintResourceSummary,
  defaultBlueprintParams,
} from '../apps/web/src/components/workspace/blueprints-model';

describe('blueprints-model', () => {
  it('names the GCP permissions a blueprint needs, each one a permission Soldeck checks', () => {
    const webApp = BLUEPRINT_CATALOG.find(blueprint => blueprint.id === 'web-app-postgres')!;
    expect(blueprintPermissions(webApp)).toEqual([
      'run.services.create', 'cloudsql.instances.create', 'secretmanager.secrets.create',
      'cloudsql.users.update', 'secretmanager.versions.add',
    ]);
    const etl = BLUEPRINT_CATALOG.find(blueprint => blueprint.id === 'scheduled-etl')!;
    expect(blueprintPermissions(etl)).toEqual(['run.jobs.create', 'storage.buckets.create', 'secretmanager.secrets.create']);
    expect(blueprintPermissions({ requiredPermissions: ['run.services.create', 'run.services.create'] })).toEqual(['run.services.create']);
    for (const blueprint of BLUEPRINT_CATALOG) {
      for (const permission of blueprintPermissions(blueprint)) expect(ALL_CHECKED_PERMISSIONS).toContain(permission);
    }
  });

  it('defaults who can reach the service to Authenticated, as for a Deploy, and populates parameter defaults', () => {
    const webApp = BLUEPRINT_CATALOG.find(item => item.id === 'web-app-postgres')!;
    expect(defaultBlueprintParams(webApp)).toEqual({
      stackPrefix: '',
      exposure: 'authenticated',
      databaseTier: 'micro',
      pointInTimeRecovery: true,
    });

    const cron = BLUEPRINT_CATALOG.find(item => item.id === 'scheduled-etl')!;
    expect(defaultBlueprintParams(cron)).toEqual({
      stackPrefix: '',
      schedule: '0 * * * *',
    });

    const n8n = BLUEPRINT_CATALOG.find(item => item.id === 'n8n-automation')!;
    expect(defaultBlueprintParams(n8n)).toEqual({
      stackPrefix: '',
      exposure: 'authenticated',
      keepRunning: true,
      databaseTier: 'micro',
      pointInTimeRecovery: true,
    });

    expect(BLUEPRINT_DESCRIPTIONS['web-app-postgres']).toMatch(/placeholder image.*deploy your own/i);
    expect(BLUEPRINT_DESCRIPTIONS['scheduled-etl']).toMatch(/placeholder image.*deploy your own/i);
  });

  it('summarizes all five managed resource kinds', () => {
    expect(
      blueprintResourceSummary({
        key: 'web',
        resourceType: 'service',
        spec: {
          name: 'demo-web',
          port: 8080,
          ingress: 'private',
          cpuPreset: '1',
          memoryPreset: '512Mi',
          minInstances: 0,
          maxInstances: 3,
          computeDriver: 'cloud_run',
        },
      }),
    ).toEqual({
      name: 'demo-web',
      kindLabel: 'Cloud Run Service',
      detail: 'Internal · 1 vCPU · 512Mi',
    });

    expect(
      blueprintResourceSummary({
        key: 'etl',
        resourceType: 'job',
        spec: {
          name: 'demo-etl',
          cpuPreset: '1',
          memoryPreset: '512Mi',
          schedule: '0 2 * * *',
          computeDriver: 'cloud_run',
          command: [],
          args: [],
        },
      }),
    ).toEqual({
      name: 'demo-etl',
      kindLabel: 'Cloud Run Job',
      detail: 'Schedule: 0 2 * * * (UTC)',
    });

    expect(
      blueprintResourceSummary({
        key: 'db',
        resourceType: 'database',
        spec: {
          name: 'demo-db',
          postgresVersion: 'POSTGRES_15',
          tierPreset: 'micro',
          storageGb: 10,
          privateNetworking: true,
          boundWorkloads: ['demo-web'],
        },
      }),
    ).toEqual({
      name: 'demo-db',
      kindLabel: 'Cloud SQL Postgres',
      detail: 'micro · point-in-time recovery off · bound to demo-web',
    });

    expect(
      blueprintResourceSummary({
        key: 'secret',
        resourceType: 'secret',
        spec: {
          name: 'demo-api-key',
          boundWorkloads: ['demo-web'],
          hasValue: false,
        },
      }),
    ).toEqual({
      name: 'demo-api-key',
      kindLabel: 'Secret Manager',
      detail: 'Empty initial secret · bound to demo-web',
    });

    expect(
      blueprintResourceSummary({
        key: 'bucket',
        resourceType: 'bucket',
        spec: {
          name: 'demo-assets',
          storageClass: 'STANDARD',
          boundWorkloads: ['demo-web'],
        },
      }),
    ).toEqual({
      name: 'demo-assets',
      kindLabel: 'Cloud Storage Bucket',
      detail: 'STANDARD · bound to demo-web',
    });
  });

  it('shows the point-in-time recovery choice and an always-allocated CPU in the launch lines', () => {
    const webApp = BLUEPRINT_CATALOG.find(item => item.id === 'web-app-postgres')!;
    const pitr = webApp.parameters.find(parameter => parameter.key === 'pointInTimeRecovery');
    expect(pitr).toMatchObject({ default: true, help: expect.stringContaining(POINT_IN_TIME_RECOVERY_COST.note) });

    const database = (pointInTimeRecovery?: boolean) => expandBlueprint('web-app-postgres',
      { stackPrefix: 'demo', ...(pointInTimeRecovery === undefined ? {} : { pointInTimeRecovery }) }, randomUUID())
      .find(resource => resource.resourceType === 'database')!;
    expect(blueprintResourceSummary(database()).detail).toBe('micro · point-in-time recovery on · bound to demo-web');
    expect(blueprintResourceSummary(database(false)).detail).toBe('micro · point-in-time recovery off · bound to demo-web');
    expect(() => expandBlueprint('web-app-postgres', { stackPrefix: 'demo', pointInTimeRecovery: 'yes' }, randomUUID()))
      .toThrow(/point-in-time/i);

    const service = expandBlueprint('n8n-automation', { stackPrefix: 'demo' }, randomUUID())
      .find(resource => resource.resourceType === 'service')!;
    expect(blueprintResourceSummary(service).detail).toContain('min 1 instance');
    expect(blueprintResourceSummary(service).detail).toContain('CPU always allocated');
    const idleService = expandBlueprint('n8n-automation', { stackPrefix: 'demo', keepRunning: false }, randomUUID())
      .find(resource => resource.resourceType === 'service')!;
    expect(blueprintResourceSummary(idleService).detail).not.toContain('min 1 instance');
    const web = expandBlueprint('web-app-postgres', { stackPrefix: 'demo' }, randomUUID())
      .find(resource => resource.resourceType === 'service')!;
    expect(blueprintResourceSummary(web).detail).not.toContain('CPU always allocated');
  });

  it("reads only a secret's own variable names, so a workload named \"constructor\" shows plainly", () => {
    expect(blueprintResourceSummary({
      key: 'secret', resourceType: 'secret',
      spec: { name: 'demo-key', boundWorkloads: ['constructor'], hasValue: false },
    }).detail).toBe('Empty initial secret · bound to constructor');
  });

  it('the setup notes tell a Node app what to add to DATABASE_URL, say failed tries leave no billed version, and name the limit', () => {
    const notes = (id: 'web-app-postgres' | 'self-hosted-analytics' | 'n8n-automation') =>
      blueprintSetup(id, expandBlueprint(id, { stackPrefix: 'demo' }, randomUUID()))!.notes.join(' ');
    expect(notes('web-app-postgres')).toContain(NODE_POSTGRES_URL_NOTE);
    // Umami's URL already carries the option; n8n has no URL.
    expect(notes('self-hosted-analytics')).not.toContain(NODE_POSTGRES_URL_NOTE);
    expect(notes('n8n-automation')).not.toContain(NODE_POSTGRES_URL_NOTE);
    expect(notes('web-app-postgres')).toContain('a try that fails destroys the versions it wrote');
    expect(notes('web-app-postgres')).toContain(`After ${BLUEPRINT_SETUP_MAX_TRIES} failed tries it stops; Try setup again`);
    expect(notes('web-app-postgres')).toContain('A value you set by hand in one of these secrets before the setup reaches it is kept');
  });
});

