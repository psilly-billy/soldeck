import { expect, it, vi } from 'vitest';
import { checkStructuralServiceTraffic } from '../apps/worker/src/structural-service-traffic';
import type { TofuPlanView } from '../apps/worker/src/structural-apply-recovery';

const revision = 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION';
const untagged = { type: revision, revision: 'service-old', percent: 100 };
const tagged = { ...untagged, percent: 0, tag: 'old' };
const desired = [untagged, tagged];

const plan: TofuPlanView = {
  format_version: '1.2', planned_values: {},
  resource_changes: [{
    mode: 'managed', type: 'google_cloud_run_v2_service', address: 'google_cloud_run_v2_service.services["test"]',
    change: {
      actions: ['update'],
      before: { name: 'service', traffic: desired, template: [{ timeout: '300s' }] },
      after: { name: 'service', traffic: desired, template: [{ timeout: '30s' }] },
    },
  }],
};

it('accepts coalesced effective traffic while guarding the exact desired map of a structural Service edit', async () => {
  const request = vi.fn(async () => Response.json({
    reconciling: false, traffic: desired, trafficStatuses: [{ ...tagged, percent: 100 }],
  }));
  await expect(checkStructuralServiceTraffic(plan, 'example-project', 'europe-west1', 'token', request)).resolves.toBeUndefined();
  request.mockResolvedValueOnce(Response.json({
    reconciling: false, traffic: [{ ...tagged, percent: 100 }], trafficStatuses: [{ ...tagged, percent: 100 }],
  }));
  await expect(checkStructuralServiceTraffic(plan, 'example-project', 'europe-west1', 'token', request))
    .rejects.toThrow('Service traffic changed');
});

function unpinnedUpdatePlan(
  beforeTemplate: unknown,
  afterTemplate: unknown,
  afterUnknown?: Record<string, unknown>,
): TofuPlanView {
  return {
    format_version: '1.2',
    planned_values: {},
    resource_changes: [{
      mode: 'managed',
      type: 'google_cloud_run_v2_service',
      address: 'google_cloud_run_v2_service.services["api"]',
      change: {
        actions: ['update'],
        before: {
          name: 'api',
          traffic: [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST', percent: 100 }],
          template: beforeTemplate,
        },
        after: {
          name: 'api',
          traffic: [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST', percent: 100 }],
          template: afterTemplate,
        },
        ...(afterUnknown ? { after_unknown: afterUnknown } : {}),
      },
    }],
  };
}

it('allows cpu_idle false->true and unset->true on an unpinned service when nothing else in template changes', async () => {
  const baseContainer = {
    image: 'us-central1-docker.pkg.dev/example-project/soldeck/api@sha256:abc',
    ports: [{ container_port: 8080 }],
  };
  const emptyUnknownTemplate = {
    template: [{
      containers: [{
        env: [],
        ports: [{}],
        resources: [{ limits: {} }],
      }],
      labels: {},
      scaling: [{}],
    }],
  };

  // false -> true (real provider list shape for resources + empty after_unknown markers)
  const falseToTrue = unpinnedUpdatePlan(
    [{
      timeout: '300s',
      containers: [{ ...baseContainer, resources: [{ limits: { cpu: '1', memory: '512Mi' }, cpu_idle: false, startup_cpu_boost: false }] }],
    }],
    [{
      timeout: '300s',
      containers: [{ ...baseContainer, resources: [{ limits: { cpu: '1', memory: '512Mi' }, cpu_idle: true, startup_cpu_boost: false }] }],
    }],
    emptyUnknownTemplate,
  );
  await expect(checkStructuralServiceTraffic(falseToTrue, 'example-project', 'europe-west1')).resolves.toBeUndefined();

  // absent -> true
  const absentToTrue = unpinnedUpdatePlan(
    [{
      timeout: '300s',
      containers: [{ ...baseContainer, resources: [{ limits: { cpu: '1', memory: '512Mi' } }] }],
    }],
    [{
      timeout: '300s',
      containers: [{ ...baseContainer, resources: [{ limits: { cpu: '1', memory: '512Mi' }, cpu_idle: true }] }],
    }],
  );
  await expect(checkStructuralServiceTraffic(absentToTrue, 'example-project', 'europe-west1')).resolves.toBeUndefined();

  // null -> true
  const nullToTrue = unpinnedUpdatePlan(
    [{
      timeout: '300s',
      containers: [{ ...baseContainer, resources: [{ limits: { cpu: '1', memory: '512Mi' }, cpu_idle: null }] }],
    }],
    [{
      timeout: '300s',
      containers: [{ ...baseContainer, resources: [{ limits: { cpu: '1', memory: '512Mi' }, cpu_idle: true }] }],
    }],
  );
  await expect(checkStructuralServiceTraffic(nullToTrue, 'example-project', 'europe-west1')).resolves.toBeUndefined();
});

it('still blocks cpu_idle true->false, cpu_idle plus another template change, unknown template fields, and replace', async () => {
  // true -> false is NOT exempt
  const trueToFalse = unpinnedUpdatePlan(
    [{ containers: [{ image: 'img', resources: [{ limits: { cpu: '1', memory: '512Mi' }, cpu_idle: true }] }] }],
    [{ containers: [{ image: 'img', resources: [{ limits: { cpu: '1', memory: '512Mi' }, cpu_idle: false }] }] }],
  );
  await expect(checkStructuralServiceTraffic(trueToFalse, 'example-project', 'europe-west1'))
    .rejects.toThrow('Pin Service traffic');

  // cpu_idle false -> true PLUS another template field change (timeout) is NOT exempt
  const cpuIdlePlusTimeout = unpinnedUpdatePlan(
    [{ timeout: '300s', containers: [{ image: 'img', resources: [{ limits: { cpu: '1', memory: '512Mi' }, cpu_idle: false }] }] }],
    [{ timeout: '60s', containers: [{ image: 'img', resources: [{ limits: { cpu: '1', memory: '512Mi' }, cpu_idle: true }] }] }],
  );
  await expect(checkStructuralServiceTraffic(cpuIdlePlusTimeout, 'example-project', 'europe-west1'))
    .rejects.toThrow('Pin Service traffic');

  // cpu_idle false -> true PLUS limits change is NOT exempt
  const cpuIdlePlusLimits = unpinnedUpdatePlan(
    [{ containers: [{ image: 'img', resources: [{ limits: { cpu: '1', memory: '512Mi' }, cpu_idle: false }] }] }],
    [{ containers: [{ image: 'img', resources: [{ limits: { cpu: '2', memory: '512Mi' }, cpu_idle: true }] }] }],
  );
  await expect(checkStructuralServiceTraffic(cpuIdlePlusLimits, 'example-project', 'europe-west1'))
    .rejects.toThrow('Pin Service traffic');

  // Unknown template field still blocks
  const unknownTemplate = unpinnedUpdatePlan(
    [{ containers: [{ image: 'img', resources: [{ limits: { cpu: '1', memory: '512Mi' }, cpu_idle: false }] }] }],
    [{ containers: [{ image: 'img', resources: [{ limits: { cpu: '1', memory: '512Mi' }, cpu_idle: true }] }] }],
    { template: [{ service_account: true }] },
  );
  await expect(checkStructuralServiceTraffic(unknownTemplate, 'example-project', 'europe-west1'))
    .rejects.toThrow('Pin Service traffic');

  // Replace (create + delete) still throws replace error
  const replacePlan: TofuPlanView = {
    format_version: '1.2',
    planned_values: {},
    resource_changes: [{
      mode: 'managed',
      type: 'google_cloud_run_v2_service',
      address: 'google_cloud_run_v2_service.services["api"]',
      change: {
        actions: ['delete', 'create'],
        before: { name: 'api', traffic: desired, template: [{ containers: [{ resources: [{ cpu_idle: false }] }] }] },
        after: { name: 'api', traffic: desired, template: [{ containers: [{ resources: [{ cpu_idle: true }] }] }] },
      },
    }],
  };
  await expect(checkStructuralServiceTraffic(replacePlan, 'example-project', 'europe-west1'))
    .rejects.toThrow('Replacing this Cloud Run Service');
});

it('preserves existing behaviour for identical templates and non-template updates', async () => {
  const identicalTemplate = unpinnedUpdatePlan(
    [{ timeout: '300s', containers: [{ image: 'img', resources: [{ limits: { cpu: '1', memory: '512Mi' }, cpu_idle: false }] }] }],
    [{ timeout: '300s', containers: [{ image: 'img', resources: [{ limits: { cpu: '1', memory: '512Mi' }, cpu_idle: false }] }] }],
  );
  await expect(checkStructuralServiceTraffic(identicalTemplate, 'example-project', 'europe-west1')).resolves.toBeUndefined();

  // An identical template with any after_unknown.template entry is still blocked, exactly as before the exemption.
  const identicalWithMarkers = unpinnedUpdatePlan(
    [{ timeout: '300s', containers: [{ image: 'img', resources: [{ cpu_idle: true }] }] }],
    [{ timeout: '300s', containers: [{ image: 'img', resources: [{ cpu_idle: true }] }] }],
    { template: [{ containers: [{ resources: [{}] }] }] },
  );
  await expect(checkStructuralServiceTraffic(identicalWithMarkers, 'example-project', 'europe-west1'))
    .rejects.toThrow('Pin Service traffic');
});
