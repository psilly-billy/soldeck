import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import {
  StructuralApplyOutcomeUnknownError, gcpConsoleUrl,
  type OpenTofuEnvironment, type PlannedResource,
} from '../packages/core/src';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import {
  applications, DEFAULT_ORGANIZATION_ID, managedResources, reconcileStuckChangesEverywhere, runStructuralWorker,
} from '../packages/db/src';
import { createHarness } from './harness';
import { approvalOf } from './change-approval';
import { WAIT_TIME_MS } from './wait-time';

test('one structural plan includes every member and completes success, failures and inspected recovery for all', async () => {
  const { pool, boss, targets, close } = await createHarness();
  try {
    const projectId = 'blueprint-structural-test';
    const region = 'us-central1';
    const target = await targets.register({ projectId, displayName: 'Test', defaultRegion: region });
    const organizationId = DEFAULT_ORGANIZATION_ID;
    const apps = applications(pool, organizationId);
    const app = await apps.createApplication({ name: 'Test app' });
    const service = managedResources(pool, boss, { actor: 'Admin', organizationId });
    const launch = async (stackPrefix: string, protectionTier = 'standard') => {
      const env = await apps.createEnvironment(app.id, { reviewChanges: false, name: stackPrefix, cloudTargetId: target.id, protectionTier }, new Set(['review_changes_off']));
      return service.launchBlueprint(env.id, {
        blueprintId: 'scheduled-etl', params: { stackPrefix }, requestId: randomUUID(),
      });
    };
    const stuck = await launch('stuck');
    const pendingJob = await pool.query<{ id: string; name: string }>(
      "SELECT id, name FROM pgboss.job WHERE data->>'changeId' = $1", [stuck.change.id]);
    await boss.cancel(pendingJob.rows[0].name, pendingJob.rows[0].id);
    await expect(service.previewBlueprint(stuck.change.environmentId, {
      blueprintId: 'scheduled-etl', params: { stackPrefix: 'new-stack' },
    })).resolves.toMatchObject({ canLaunch: false, blockers: [{ code: 'environment_locked' }] });
    // The worker's sweep records the dead change; reads show changes as stored.
    await reconcileStuckChangesEverywhere(pool);
    await expect(service.getChange(stuck.change.id)).resolves.toMatchObject({ status: 'failed' });
    expect(await service.listChangesForEnvironment(stuck.change.environmentId)).toMatchObject([{ status: 'failed' }]);

    const planned = new Map<string, readonly PlannedResource[]>();
    const failPlan = new Set<string>();
    const interruptApply = new Set<string>();
    const tofu = new class extends FakeOpenTofuExecutionAdapter {
      override async planEnvironment(execution: OpenTofuEnvironment, resources: readonly PlannedResource[]) {
        planned.set(execution.changeId, resources);
        if (failPlan.has(execution.changeId)) throw new Error('Planning failed.');
        return super.planEnvironment(execution, resources);
      }
      override async applyEnvironment(execution: OpenTofuEnvironment, planRef: string) {
        if (interruptApply.has(execution.changeId)) throw new StructuralApplyOutcomeUnknownError('Outcome unknown.', planRef);
        return super.applyEnvironment(execution, planRef);
      }
    }();
    const success = await launch('success', 'protected');
    const failure = await launch('failure');
    const resumed = await launch('resumed');
    const abandoned = await launch('abandoned');
    failPlan.add(failure.change.id);
    interruptApply.add(resumed.change.id);
    interruptApply.add(abandoned.change.id);
    await runStructuralWorker(pool, boss, tofu);

    const wait = (changeId: string, status: string) => expect.poll(
      async () => (await service.getChange(changeId)).status, { timeout: WAIT_TIME_MS, interval: 100 }).toBe(status);
    await wait(success.change.id, 'awaiting_confirmation');
    await service.confirmChange(success.change.id, await approvalOf(service, success.change.id, 'success'));
    await wait(success.change.id, 'succeeded');
    await wait(failure.change.id, 'failed');
    const state = { lineage: 'verified-state', serial: 3, generation: '1' };
    for (const [result, resume] of [[resumed, true], [abandoned, false]] as const) {
      await wait(result.change.id, 'recovery_required');
      const pending = await service.listForEnvironment(result.change.environmentId);
      expect(pending.map(resource => resource.status)).toEqual(['pending', 'pending', 'pending']);
      const { rows: [{ plan_ref }] } = await pool.query<{ plan_ref: string }>(
        'SELECT plan_ref FROM structural_changes WHERE organization_id = $1 AND id = $2', [organizationId, result.change.id]);
      if (resume) {
        tofu.setRecoveryOutcome(plan_ref, { outcome: 'resumed', nativeName: 'resumed-etl', state });
        await service.reconcileChange(result.change.id, { action: 'reverify_and_resume' });
      } else {
        tofu.setRecoveryOutcome(plan_ref, { outcome: 'abandoned', state });
        await service.reconcileChange(result.change.id, {
          action: 'abandon_for_replan', evidenceRef: 'incident-39', explanation: 'Inspected backend and cloud resources.',
          backendLockConfirmedFree: true, acceptsReplanResponsibility: true,
        });
      }
      await wait(result.change.id, resume ? 'succeeded' : 'failed');
    }

    expect(planned.get(success.change.id)?.map(resource => resource.spec.name).sort())
      .toEqual(['success-config', expect.stringMatching(/^success-data-[0-9a-z]{5}$/), 'success-etl']);
    for (const [result, applied] of [[stuck, false], [failure, false], [abandoned, false], [success, true], [resumed, true]] as const) {
      const { rows } = await pool.query(`
        SELECT status, spec, applied_spec, name, resource_type, console_url FROM managed_resources
        WHERE organization_id = $1 AND environment_id = $2`, [organizationId, result.change.environmentId]);
      expect(rows).toHaveLength(3);
      for (const row of rows) {
        expect(row.status).toBe(applied ? 'healthy' : 'failed');
        expect(row.applied_spec).toEqual(applied ? row.spec : null);
        expect(row.console_url).toBe(applied ? gcpConsoleUrl(projectId, region, row.resource_type, row.name) : null);
      }
    }
  } finally {
    await close();
  }
});

