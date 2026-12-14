import { expect, it, vi } from 'vitest';
import { checkStructuralServiceTraffic } from '../packages/gcp/src/structural-service-traffic';
import type { TofuPlanView } from '../packages/gcp/src/structural-apply-recovery';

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

// A change to a service's settings is no longer refused because its traffic follows the latest
// revision: what happens to its traffic is decided and said in the preview (service-settings-rollout.test.ts).
it('no longer refuses a settings change to a service whose traffic follows the latest revision, of any kind', async () => {
  const env = (...names: string[]) => [{ containers: [{ image: 'img', env: names.map(name => ({ name, value: 'x' })) }] }];
  const resources = (cpuIdle: boolean | null, cpu = '1') => [{ containers: [{ image: 'img', resources: [{ limits: { cpu, memory: '512Mi' }, cpu_idle: cpuIdle }] }] }];
  for (const [before, after, unknown] of [
    [env('MODE'), env('MODE', 'SOLDECK_SERVICE_URL_SHOP_WORKER')],
    [env('SOLDECK_SERVICE_URL_SHOP_WORKER'), env()],
    [env('MODE'), env('MODE', 'LEVEL')],
    [resources(true), resources(false)],
    [resources(false), resources(true, '2')],
    [resources(false), resources(true), { template: [{ service_account: true }] }],
  ] as const) {
    await expect(checkStructuralServiceTraffic(unpinnedUpdatePlan(before, after, unknown as Record<string, unknown> | undefined),
      'example-project', 'europe-west1')).resolves.toBeUndefined();
  }
});

it('still refuses to replace a Cloud Run Service', async () => {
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

it('stops the apply of a settings change when the traffic that follows the latest revision changed since the preview', async () => {
  const latest = [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST', percent: 100 }];
  const request = vi.fn(async () => Response.json({ reconciling: false, traffic: latest, trafficStatuses: latest }));
  const change = unpinnedUpdatePlan([{ timeout: '300s' }], [{ timeout: '60s' }]);
  await expect(checkStructuralServiceTraffic(change, 'example-project', 'europe-west1', 'token', request)).resolves.toBeUndefined();
  request.mockResolvedValueOnce(Response.json({ reconciling: false, traffic: [untagged], trafficStatuses: [untagged] }));
  await expect(checkStructuralServiceTraffic(change, 'example-project', 'europe-west1', 'token', request))
    .rejects.toThrow('Service traffic changed');
  request.mockResolvedValueOnce(Response.json({ reconciling: true, traffic: latest, trafficStatuses: latest }));
  await expect(checkStructuralServiceTraffic(change, 'example-project', 'europe-west1', 'token', request))
    .rejects.toThrow('Service traffic changed');
});
