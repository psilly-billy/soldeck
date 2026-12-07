import { describeLiveService } from '../apps/worker/src/gcp-adoption-reader';
import { describe, expect, it } from 'vitest';
import {
  adoptedServiceAddress,
  adoptedServiceProviderId,
  adoptedServiceStatePrefix,
  verifyAdoptionPlan,
} from '../apps/worker/src/adoption-plan';

const identity = { projectId: 'my-project', region: 'us-central1', nativeName: 'web' };
const resource = {
  address: adoptedServiceAddress,
  mode: 'managed',
  type: 'google_cloud_run_v2_service',
  provider_name: 'registry.opentofu.org/hashicorp/google',
  change: {
    actions: ['no-op'],
    importing: { id: adoptedServiceProviderId(identity) },
    after: { project: identity.projectId, location: identity.region, name: identity.nativeName },
  },
};
const plan = { format_version: '1.2', resource_changes: [resource] };

describe('isolated adoption plan validation', () => {
  it('accepts a single import of the exact native service', () => {
    expect(() => verifyAdoptionPlan(plan, identity)).not.toThrow();
    expect(adoptedServiceStatePrefix('org', 'environment', 'resource'))
      .toBe('soldeck/org/environment/adopted-services/resource');
  });

  it.each(['create', 'update', 'delete', 'delete,create', 'read', 'unknown'])(
    'rejects the %s action',
    (action) => {
      const actions = action.split(',');
      expect(() => verifyAdoptionPlan({
        ...plan, resource_changes: [{ ...resource, change: { ...resource.change, actions } }],
      }, identity)).toThrow();
    },
  );

  it('rejects native identity mismatches, additional imports and deferred changes', () => {
    expect(() => verifyAdoptionPlan(plan, { ...identity, nativeName: 'another-service' })).toThrow();
    expect(() => verifyAdoptionPlan({ ...plan, resource_changes: [resource, resource] }, identity)).toThrow();
    expect(() => verifyAdoptionPlan({ ...plan, deferred_changes: [{}] }, identity)).toThrow();
  });
});

it('projects authoritative Cloud Run settings without exposing environment values, images, or secret versions', () => {
  const config = {
    name: adoptedServiceProviderId(identity), uid: 'uid', etag: 'etag', ingress: 'INGRESS_TRAFFIC_ALL',
    template: {
      containers: [{
        image: 'private-image',
        resources: { limits: { cpu: '1', memory: '512Mi' } },
        ports: [{ containerPort: 8080 }],
        env: [
          { value: 'private-value' },
          { valueSource: { secretKeyRef: { secret: 'token', version: 'private-version' } } },
        ],
      }],
      volumes: [
        { secret: { secret: 'projects/other-project/secrets/api-secret' } },
        { cloudSqlInstance: { instances: ['my-project:us-central1:database'] } },
      ],
      scaling: { minInstanceCount: 0, maxInstanceCount: 10 },
      maxInstanceRequestConcurrency: 80, timeout: '300s',
    },
  };
  const projection = describeLiveService(identity, config);
  expect(projection.spec).toMatchObject({ port: 8080, cpuPreset: '1', memoryPreset: '512Mi', computeDriver: 'cloud_run' });
  expect(projection.spec).not.toHaveProperty('externalDatabaseIds');
  expect(projection.dependencies.map(dependency => dependency.nativeName))
    .toEqual(['projects/my-project/secrets/token', 'projects/other-project/secrets/api-secret', 'my-project:us-central1:database']);
  expect(JSON.stringify(projection)).not.toContain('private-');
  config.template.containers.push(config.template.containers[0]);
  expect(describeLiveService(identity, config).spec).toBeUndefined();
});

it('accepts Cloud Run\'s default service-level maximum but still blocks service-level scaling that changes behaviour', () => {
  const base = {
    name: adoptedServiceProviderId(identity), uid: 'uid', etag: 'etag', ingress: 'INGRESS_TRAFFIC_ALL',
    template: {
      containers: [{ image: 'image', resources: { limits: { cpu: '1', memory: '512Mi' } }, ports: [{ containerPort: 8080 }] }],
      scaling: { minInstanceCount: 0, maxInstanceCount: 10 },
      maxInstanceRequestConcurrency: 80, timeout: '300s',
    },
  };
  const blocking = (scaling: Record<string, unknown>) => describeLiveService(identity, { ...base, scaling })
    .limitations.filter(limitation => limitation.severity === 'blocking').map(limitation => limitation.field);
  // Every new service gets `scaling.maxInstanceCount: 20`: above the revision maximum, so harmless.
  const defaulted = describeLiveService(identity, { ...base, scaling: { maxInstanceCount: 20 } });
  expect(defaulted.spec).toMatchObject({ maxInstances: 10 });
  expect(defaulted.limitations).toContainEqual(expect.objectContaining({ field: 'scaling.maxInstanceCount', severity: 'preserved' }));
  expect(blocking({ maxInstanceCount: 20, minInstanceCount: 0 })).toEqual([]);
  // The API omits a revision minimum of 0; that still projects to minInstances 0.
  expect(describeLiveService(identity, { ...base, template: { ...base.template, scaling: { maxInstanceCount: 1 } }, scaling: { maxInstanceCount: 20 } }).spec)
    .toMatchObject({ minInstances: 0, maxInstances: 1 });
  // A cap below the revision maximum, a service-level minimum, or manual scaling cannot be represented.
  expect(blocking({ maxInstanceCount: 5 })).toEqual(['scaling']);
  expect(blocking({ maxInstanceCount: 20, minInstanceCount: 1 })).toEqual(['scaling']);
  expect(blocking({ scalingMode: 'MANUAL' })).toEqual(['scaling']);
});
