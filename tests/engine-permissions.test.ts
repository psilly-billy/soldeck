/**
 * What saving a resource needs from the signed-in account (packages/core/src/engine-permissions.ts):
 * the change runs as that account, so a form is disabled by the first permission it lacks instead of
 * Google refusing the change part way through.
 */
import { describe, expect, it } from 'vitest';
import { savePermissions } from '../packages/core/src/engine-permissions';
import { ALL_CHECKED_PERMISSIONS, EXTRA_CHECKED_PERMISSIONS } from '../packages/core/src/gcp-permissions';

const internalWithCaller = { ingress: 'private', invokers: ['web'] };

describe('savePermissions', () => {
  it('asks for a new service its own create permission and its runtime service account; an edit only its update', () => {
    expect(savePermissions({ kind: 'service', spec: {}, environment: [] })).toEqual(['run.services.create', 'iam.serviceAccounts.create']);
    expect(savePermissions({ kind: 'service', spec: {}, applied: {}, environment: [] })).toEqual(['run.services.update']);
  });

  it('asks for a job that gains a schedule what makes the scheduler and the account that starts it', () => {
    expect(savePermissions({ kind: 'job', spec: { schedule: '0 3 * * *' }, applied: {}, environment: [] })).toEqual([
      'run.jobs.update', 'cloudscheduler.jobs.create', 'run.jobs.setIamPolicy', 'iam.serviceAccounts.create',
    ]);
    // A schedule that already exists needs nothing new.
    expect(savePermissions({ kind: 'job', spec: { schedule: '0 4 * * *' }, applied: { schedule: '0 3 * * *' }, environment: [] }))
      .toEqual(['run.jobs.update']);
  });

  it("asks an Internal service's first caller for the private DNS zone and, without one, the network", () => {
    expect(savePermissions({ kind: 'service', spec: internalWithCaller, applied: {}, environment: [] }))
      .toEqual(['run.services.update', 'dns.managedZones.create', 'compute.networks.create']);
    // A database already made the network.
    expect(savePermissions({ kind: 'service', spec: internalWithCaller, applied: {}, environment: [{ resourceType: 'database', spec: {} }] }))
      .toEqual(['run.services.update', 'dns.managedZones.create']);
    // Calls already go privately: the zone exists.
    expect(savePermissions({
      kind: 'service', spec: internalWithCaller, applied: internalWithCaller,
      environment: [{ resourceType: 'service', spec: { name: 'api', ...internalWithCaller } }, { resourceType: 'service', spec: { name: 'web' } }],
    })).toEqual(['run.services.update']);
  });

  it('asks the first database for the network and the private connection, and a new bound workload for the project policy', () => {
    expect(savePermissions({ kind: 'database', spec: {}, environment: [] }))
      .toEqual(['cloudsql.instances.create', 'compute.networks.create', 'servicenetworking.services.addPeering']);
    expect(savePermissions({ kind: 'database', spec: {}, environment: [{ resourceType: 'database', spec: {} }] }))
      .toEqual(['cloudsql.instances.create']);
    expect(savePermissions({ kind: 'database', spec: { boundWorkloads: ['api'] }, applied: { boundWorkloads: [] }, environment: [] }))
      .toEqual(['cloudsql.instances.update', 'resourcemanager.projects.setIamPolicy']);
    expect(savePermissions({ kind: 'database', spec: { boundWorkloads: [] }, applied: { boundWorkloads: ['api'] }, environment: [] }))
      .toEqual(['cloudsql.instances.update']);
  });

  it('only ever names permissions Soldeck checks, so none reads as missing by mistake', () => {
    const answers = [
      savePermissions({ kind: 'job', spec: { schedule: '* * * * *' }, environment: [] }),
      savePermissions({ kind: 'service', spec: internalWithCaller, environment: [] }),
      savePermissions({ kind: 'database', spec: { boundWorkloads: ['api'] }, environment: [] }),
      ...(['secret', 'bucket', 'topic', 'alert'] as const).flatMap(kind => [
        savePermissions({ kind, spec: {}, environment: [] }), savePermissions({ kind, spec: {}, applied: {}, environment: [] }),
      ]),
    ].flat();
    expect(answers.filter(permission => !ALL_CHECKED_PERMISSIONS.includes(permission))).toEqual([]);
    for (const permission of ['compute.networks.create', 'servicenetworking.services.addPeering', 'cloudscheduler.jobs.create',
      'run.jobs.setIamPolicy', 'pubsub.topics.delete', 'monitoring.alertPolicies.delete']) {
      expect(EXTRA_CHECKED_PERMISSIONS).toContain(permission);
    }
  });
});
