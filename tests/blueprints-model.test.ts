import { describe, expect, it } from 'vitest';
import { BLUEPRINT_CATALOG } from '../packages/core/src/blueprints';
import { ALL_CHECKED_PERMISSIONS } from '../packages/core/src/gcp-permissions';
import {
  blueprintPermissions,
  blueprintResourceSummary,
  defaultBlueprintParams,
} from '../apps/web/src/components/workspace/blueprints-model';

describe('blueprints-model', () => {
  it('names the GCP permissions a blueprint needs, each one a permission Soldeck checks', () => {
    const withAll = BLUEPRINT_CATALOG.find(blueprint => blueprint.id === 'ai-rag-service')!;
    expect(blueprintPermissions(withAll)).toEqual([
      'run.services.create', 'cloudsql.instances.create', 'storage.buckets.create', 'secretmanager.secrets.create',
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
    });

    const cron = BLUEPRINT_CATALOG.find(item => item.id === 'scheduled-etl')!;
    expect(defaultBlueprintParams(cron)).toEqual({
      stackPrefix: '',
      schedule: '0 * * * *',
    });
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
      detail: 'micro · bound to demo-web',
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
});
