import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { deleteService } from '../apps/web/src/managed-services-api';
import {
  confirmStructuralChange, listServices, listStructuralChanges, upsertService, viewStructuralChange,
} from '../apps/web/src/managed-resources-api';
import {
  parseServiceSpec, StructuralApplyOutcomeUnknownError, StructuralRecoveryConflictError,
  type OpenTofuEnvironment, type StructuralRecoveryRequest,
} from '../packages/core/src/managed-resources';
import { WaitingForChangeError } from '../packages/core/src/waiting-for-change';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { FakeDatabaseAdminAdapter } from '../packages/gcp/src/fakes/gcp-database-admin';
import { databaseAdministration } from '../packages/db/src/database-admin';
import { hasActiveSecretVersionReference, reconcileDatabaseAdminMutations } from '../packages/db/src/database-admin-worker';
import { managedExtras } from '../packages/db/src/managed-extras';
import { applications } from '../packages/db/src/applications';
import { createDatabase, DEFAULT_ORGANIZATION_ID, reconcileStuckChangesEverywhere } from '../packages/db/src/index';
import { ensureStructuralQueue, managedResources, runStructuralWorker } from '../packages/db/src/managed-resources';
import { createHarness } from './harness';
import { approvalBody, approvalOf } from './change-approval';
import { WAIT_TIME_MS } from './wait-time';

const serviceSpec = {
  name: 'checkout', port: 8080, cpuPreset: '1', memoryPreset: '512Mi',
  minInstances: 0, maxInstances: 3, ingress: 'private',
};

function json(body: unknown) {
  return new Request('http://localhost', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

it('validates opt-in request concurrency and timeout without adding defaults to legacy Service specs', () => {
  expect(parseServiceSpec(serviceSpec)).not.toHaveProperty('maxConcurrency');
  expect(parseServiceSpec(serviceSpec)).not.toHaveProperty('requestTimeoutSeconds');
  expect(parseServiceSpec({ ...serviceSpec, maxConcurrency: 1000, requestTimeoutSeconds: 3600 })).toMatchObject({
    maxConcurrency: 1000, requestTimeoutSeconds: 3600,
  });
  expect(() => parseServiceSpec({ ...serviceSpec, maxConcurrency: 1001 })).toThrow('maximum concurrency');
  expect(() => parseServiceSpec({ ...serviceSpec, requestTimeoutSeconds: 1.5 })).toThrow('request timeout');
});

describe('Managed Service provisioning', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  let cloudTargetId: string;
  const interruptedEnvironments = new Set<string>();
  const failingEnvironments = new Set<string>();
  const admin = { actor: 'recovery-admin@example.test', organizationId: DEFAULT_ORGANIZATION_ID } as const;
  const resume = { action: 'reverify_and_resume' } as const;
  const abandon: StructuralRecoveryRequest = {
    action: 'abandon_for_replan', evidenceRef: 'incident-19', explanation: 'Inspected partial rollout in the backend.',
    backendLockConfirmedFree: true, acceptsReplanResponsibility: true,
  };
  const state = { lineage: 'verified-state', serial: 3, generation: '123' };
  let holdApply: { started: () => void; wait: Promise<void> } | undefined;
  let lastPlanned: OpenTofuEnvironment | undefined;
  const tofu = new class extends FakeOpenTofuExecutionAdapter {
    override async planEnvironment(execution: OpenTofuEnvironment, resources: Parameters<FakeOpenTofuExecutionAdapter['planEnvironment']>[1]) {
      lastPlanned = structuredClone(execution);
      return super.planEnvironment(execution, resources);
    }
    override async applyEnvironment(execution: OpenTofuEnvironment, planRef: string) {
      if (holdApply) {
        holdApply.started();
        await holdApply.wait;
        throw new Error('Simulated OpenTofu apply failure.');
      }
      if (failingEnvironments.has(execution.environmentId)) throw new Error('Simulated OpenTofu apply failure after some updates.');
      if (interruptedEnvironments.has(execution.environmentId)) {
        throw new StructuralApplyOutcomeUnknownError('Interrupted rollout.', planRef, 'interrupted');
      }
      return super.applyEnvironment(execution, planRef);
    }
  }();
  const otherOrg = randomUUID();
  const get = async () => managedResources(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);
  const other = async () => managedResources(harness.pool, harness.boss, otherOrg);

  async function environment(name: string, protectionTier = 'standard') {
    const app = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
    const application = await app.createApplication({ name: 'App ' + name });
    const targetId = name === 'dev' || name.endsWith('-cutover') ? cloudTargetId : (await harness.targets.register({
      projectId: `test-${name}`, displayName: name, defaultRegion: 'us-central1',
    })).id;
    return app.createEnvironment(application.id, { reviewChanges: false, name, protectionTier, cloudTargetId: targetId }, new Set(['review_changes_off']));
  }

  async function submit(environmentId: string, body = serviceSpec) {
    const response = await upsertService(environmentId, json(body), get);
    expect(response.status).toBe(202);
    const queued: Awaited<ReturnType<Awaited<ReturnType<typeof get>>['upsertService']>> = await response.json();
    expect(queued.change.status).toBe('planning');
    return queued;
  }

  async function waitForChange(environmentId: string, changeId: string, status: string) {
    await expect.poll(async () => {
      const response = await viewStructuralChange(environmentId, changeId, get);
      const change = await response.json();
      return change.status === 'failed' && status !== 'failed' ? change : change.status;
    }, { timeout: WAIT_TIME_MS, interval: 100 }).toBe(status);
  }

  function recoveryService() {
    return managedResources(harness.pool, harness.boss, admin);
  }

  async function readPlanRef(changeId: string) {
    const { rows: [row] } = await harness.pool.query<{ plan_ref: string }>(
      'SELECT plan_ref FROM structural_changes WHERE organization_id = $1 AND id = $2',
      [admin.organizationId, changeId],
    );
    return row.plan_ref;
  }

  async function interruptedService(name: string, protectionTier = 'standard') {
    const env = await environment(name, protectionTier);
    interruptedEnvironments.add(env.id);
    try {
      const { change } = await submit(env.id);
      if (protectionTier === 'protected') {
        await waitForChange(env.id, change.id, 'awaiting_confirmation');
        await recoveryService().confirmChange(change.id, await approvalOf(recoveryService(), change.id, env.name));
      }
      await waitForChange(env.id, change.id, 'recovery_required');
      return { env, change, planRef: await readPlanRef(change.id) };
    } finally {
      interruptedEnvironments.delete(env.id);
    }
  }

  async function interruptedCutover(name: string) {
    const env = await environment(name);
    const service = recoveryService();
    const original = await service.upsertResource(env.id, 'secret', name, null,
      () => ({ name, hasValue: true, version: '1' }));
    await waitForChange(env.id, original.change.id, 'succeeded');
    interruptedEnvironments.add(env.id);
    const rollout = await service.upsertResource(env.id, 'secret', name, null,
      () => ({ name, hasValue: true, version: '2' }));
    try {
      await waitForChange(env.id, rollout.change.id, 'recovery_required');
    } finally {
      interruptedEnvironments.delete(env.id);
    }
    const mutationId = randomUUID();
    const databaseId = randomUUID();
    await harness.pool.query(`INSERT INTO database_admin_mutations (
      organization_id,id,database_id,cloud_target_id,application_id,environment_id,project_id,instance_name,region,
      kind,object_name,requested_by,requested_role,status,stage,recovery_code,rollout_change_id,cutover_plan_change_id,
      destination_secret_id,destination_secret_version,cutover_strategy,secret_rollout)
      VALUES ($1,$2,$3,$4,$5,$6,'soldeck-managed',$7,'us-central1','rotate_password','app_user',$8,'admin',
      'recovery_required','rolling_out','CUTOVER_ROLLOUT_FAILED',$9,$9,$7,'2','managed_maintenance','queued')`,
    [admin.organizationId, mutationId, databaseId, cloudTargetId, env.applicationId, env.id, name, admin.actor, rollout.change.id]);
    await harness.pool.query('UPDATE structural_changes SET held_for_admin_mutation_id = $1 WHERE id = $2',
      [mutationId, rollout.change.id]);
    return { env, rollout, mutationId, databaseId, planRef: await readPlanRef(rollout.change.id) };
  }

  async function mutationState(mutationId: string) {
    const { rows: [row] } = await harness.pool.query(`SELECT status, stage, recovery_code, reconcile_after, rollout_applied_at, cleanup_state
      FROM database_admin_mutations WHERE id = $1`, [mutationId]);
    return row;
  }

  async function recoveryAudit(changeId: string) {
    return (await harness.pool.query(`SELECT actor, action, outcome, details FROM audit_log
      WHERE details->>'changeId' = $1 AND action IN ('structural_change_recovery_requested', 'structural_change_reconciled')
      ORDER BY action DESC`, [changeId])).rows;
  }

  beforeAll(async () => {
    harness = await createHarness();
    await ensureStructuralQueue(harness.boss);
    await runStructuralWorker(harness.pool, harness.boss, tofu);
    const target = await harness.targets.register({
      projectId: 'soldeck-managed', displayName: 'Managed', defaultRegion: 'us-central1',
    });
    cloudTargetId = target.id;
    await harness.pool.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [otherOrg, 'Other Organization']);
  });

  afterAll(async () => {
    await harness?.close();
  });

  it('enforces a signed-in scope, strict input, exact Protected confirmation, and one recovery job', async () => {
    const { env, change, planRef } = await interruptedService('protected-recovery', 'protected');
    tofu.setRecoveryOutcome(planRef, { outcome: 'resumed', nativeName: serviceSpec.name, state });
    await expect((await get()).reconcileChange(change.id, resume)).rejects.toMatchObject({ status: 401 });
    const unrelatedAdmin = managedResources(harness.pool, harness.boss, { ...admin, organizationId: otherOrg });
    await expect(unrelatedAdmin.reconcileChange(change.id, resume)).rejects.toThrow('not found');
    for (const invalid of [
      { ...resume, actor: 'spoofed' }, { ...resume, evidenceRef: 'extra' }, { ...resume, confirmationText: 12 },
      { ...abandon, evidenceRef: '' }, { ...abandon, evidenceRef: 'x'.repeat(257) },
      { ...abandon, explanation: 'too short' }, { ...abandon, explanation: 'x'.repeat(1001) },
      { ...abandon, backendLockConfirmedFree: false }, { ...abandon, acceptsReplanResponsibility: 'true' },
    ]) {
      await expect(recoveryService().reconcileChange(change.id, invalid)).rejects.toThrow();
    }
    await expect(recoveryService().reconcileChange(change.id, resume)).rejects.toThrow('exact Environment name');
    await expect(recoveryService().reconcileChange(change.id, { ...abandon, confirmationText: env.name.toUpperCase() }))
      .rejects.toThrow('exact Environment name');
    const requests = await Promise.allSettled([1, 2].map(() =>
      recoveryService().reconcileChange(change.id, { ...resume, confirmationText: env.name })));
    expect(requests).toEqual(expect.arrayContaining([
      { status: 'fulfilled', value: { change: expect.objectContaining({ id: change.id }), recoveryAction: resume.action } },
      expect.objectContaining({ status: 'rejected' }),
    ]));
    // The second request loses either to the first request or to the recovery it already started.
    const refused = requests.find(request => request.status === 'rejected')!.reason as Error;
    expect(refused instanceof StructuralRecoveryConflictError || refused instanceof WaitingForChangeError).toBe(true);
    await waitForChange(env.id, change.id, 'succeeded');
    await expect(recoveryService().reconcileChange(change.id, { ...resume, confirmationText: env.name }))
      .rejects.toThrow('not awaiting recovery');
    expect(await recoveryAudit(change.id)).toEqual([
      expect.objectContaining({ actor: admin.actor, outcome: 'queued', details: expect.objectContaining({ recoveryAction: resume.action }) }),
      expect.objectContaining({ actor: admin.actor, outcome: 'resumed', details: expect.objectContaining({ state }) }),
    ]);
  });

  it('recovers a stale applying change after pg-boss prunes its job', async () => {
    const { env, change, planRef } = await interruptedService('pruned-job');
    await harness.pool.query("DELETE FROM pgboss.job WHERE data->>'changeId' = $1", [change.id]);
    await harness.pool.query(`UPDATE structural_changes SET status = 'applying',
      created_at = clock_timestamp() - interval '6 minutes', confirmed_at = NULL
      WHERE id = $1`, [change.id]);

    // The worker's sweep records it; reads show changes as stored.
    await reconcileStuckChangesEverywhere(harness.pool);
    await expect(recoveryService().getChange(change.id)).resolves.toMatchObject({ status: 'recovery_required' });
    await expect(recoveryService().upsertService(env.id, serviceSpec)).rejects.toThrow(/locked|active|recovery/i);
    tofu.setRecoveryOutcome(planRef, { outcome: 'resumed', nativeName: serviceSpec.name, state });
    await recoveryService().reconcileChange(change.id, resume);
    await waitForChange(env.id, change.id, 'succeeded');
  });

  it('audits unsuccessful reconciliation and preserves the recovery lock', async () => {
    const { env, change, planRef } = await interruptedService('recovery-conflict');
    tofu.setRecoveryOutcome(planRef, new StructuralRecoveryConflictError('Backend state changed.'));
    await recoveryService().reconcileChange(change.id, resume);
    await expect.poll(() => recoveryService().getChange(change.id), { timeout: WAIT_TIME_MS, interval: 100 }).toMatchObject({
      status: 'recovery_required', errorMessage: 'Backend state changed.', completedAt: null,
    });
    expect(await recoveryAudit(change.id)).toContainEqual(expect.objectContaining({
      actor: admin.actor, outcome: 'recovery_required',
      details: expect.objectContaining({ recoveryAction: resume.action, errorMessage: 'Backend state changed.' }),
    }));
    await expect(recoveryService().upsertService(env.id, serviceSpec)).rejects.toThrow('active structural change');
  });

  it('ends a change whose fresh plan proved part of it is not done, saying what is left, and frees the environment', async () => {
    const { env, change, planRef } = await interruptedService('recovery-unfinished');
    const message = 'The change is not complete in Google Cloud. Not done yet: update Service checkout.';
    tofu.setRecoveryOutcome(planRef, { outcome: 'unfinished', message, state });
    // The lock ID the user saw is passed on; one that is not digits is refused.
    await expect(recoveryService().reconcileChange(change.id, { ...resume, releaseLockId: 'gs://x' })).rejects.toThrow('lock ID');
    await recoveryService().reconcileChange(change.id, { ...resume, releaseLockId: '1797311077271413' });
    await waitForChange(env.id, change.id, 'failed');
    await expect(recoveryService().getChange(change.id)).resolves.toMatchObject({ status: 'failed', errorMessage: message });
    expect(tofu.recoveries.at(-1)?.command.request).toEqual({ ...resume, releaseLockId: '1797311077271413' });
    expect(await recoveryAudit(change.id)).toContainEqual(expect.objectContaining({
      outcome: 'unfinished', details: expect.objectContaining({ recoveryAction: resume.action, releasedLockId: '1797311077271413' }),
    }));
    // Nothing waits any more: the next change of the environment can start.
    await expect(recoveryService().upsertService(env.id, { ...serviceSpec, maxInstances: 4 })).resolves.toBeDefined();
  });

  it.each(['missing plan', 'missing recovery adapter'])('fails closed with a %s', async missing => {
    const { change, planRef } = await interruptedService(missing.replaceAll(' ', '-'));
    const reconcileEnvironment = tofu.reconcileEnvironment;
    if (missing === 'missing plan') {
      await harness.pool.query('UPDATE structural_changes SET plan_ref = NULL WHERE id = $1', [change.id]);
    } else {
      Object.defineProperty(tofu, 'reconcileEnvironment', { value: undefined, configurable: true });
    }
    try {
      tofu.setRecoveryOutcome(planRef, { outcome: 'resumed', nativeName: serviceSpec.name, state });
      await recoveryService().reconcileChange(change.id, resume);
      await expect.poll(() => recoveryService().getChange(change.id), { timeout: WAIT_TIME_MS, interval: 100 }).toMatchObject({
        status: 'recovery_required', errorMessage: 'Recovery requires a saved plan and an OpenTofu recovery adapter.',
      });
      expect(await recoveryAudit(change.id)).toContainEqual(expect.objectContaining({
        actor: admin.actor, outcome: 'recovery_required',
      }));
    } finally {
      Object.defineProperty(tofu, 'reconcileEnvironment', { value: reconcileEnvironment, configurable: true });
    }
  }, 25000);

  it('wakes a linked CUTOVER_ROLLOUT_FAILED mutation and commits the verified spec', async () => {
    const { env, rollout, mutationId, databaseId, planRef } = await interruptedCutover('resume-cutover');
    const before = tofu.applies.length;
    const port = new FakeDatabaseAdminAdapter();
    const database = {
      id: databaseId, organizationId: admin.organizationId, projectId: 'soldeck-managed',
      cloudTargetId, name: 'resume-cutover', region: 'us-central1', applicationId: env.applicationId,
      environmentId: env.id, environmentName: env.name, protectionTier: env.protectionTier,
    };
    const staging = await port.stagePassword(database, mutationId, 'test-password');
    await harness.pool.query(`UPDATE database_admin_mutations
      SET worker_lease_token = $2, worker_lease_expires_at = clock_timestamp() + interval '2 minutes',
          staging_secret_id = $3, staging_secret_version = $4, cleanup_state = 'pending'
      WHERE id = $1`, [mutationId, randomUUID(), staging.secretId, staging.secretVersion]);
    tofu.setRecoveryOutcome(planRef, { outcome: 'resumed', nativeName: 'resume-cutover', state });
    expect((await recoveryService().getChange(rollout.change.id)).heldForDatabaseCutover).toBe(true);
    await recoveryService().reconcileChange(rollout.change.id, resume);
    await waitForChange(env.id, rollout.change.id, 'succeeded');
    expect(await mutationState(mutationId)).toMatchObject({
      status: 'running', stage: 'rolling_out', recovery_code: null,
      reconcile_after: expect.any(Date), rollout_applied_at: expect.any(Date),
    });
    const { rows: [resource] } = await harness.pool.query('SELECT status, applied_spec, console_url FROM managed_resources WHERE id = $1',
      [rollout.change.resourceId]);
    expect(resource).toMatchObject({ status: 'healthy', applied_spec: { version: '2' }, console_url: expect.stringContaining('resume-cutover') });
    expect(tofu.applies).toHaveLength(before);
    await reconcileDatabaseAdminMutations(harness.pool, port, harness.boss);
    expect(await mutationState(mutationId)).toMatchObject({ status: 'succeeded', stage: 'complete', cleanup_state: 'complete' });
    expect(await port.inspectStagingSecret(database, mutationId)).toEqual({ versions: [] });
  });

  it('abandons a linked cutover, preserves the applied spec and permits retry_rollout without SQL', async () => {
    const { env, rollout, mutationId, databaseId, planRef } = await interruptedCutover('abandon-cutover');
    tofu.setRecoveryOutcome(planRef, { outcome: 'abandoned', state });
    tofu.invalidatePlanBundle(planRef);
    const port = new FakeDatabaseAdminAdapter();
    const target = {
      id: databaseId, organizationId: admin.organizationId, projectId: 'soldeck-managed',
      cloudTargetId, name: 'abandon-cutover', region: 'us-central1', applicationId: env.applicationId,
      environmentId: env.id, environmentName: env.name, protectionTier: env.protectionTier,
    };
    await port.publishDestinationPassword(target, target.name, 'previous-password');
    await port.publishDestinationPassword(target, target.name, 'candidate-password');
    const sqlSubmission = vi.spyOn(port, 'submitMutation');
    const adminService = databaseAdministration(harness.pool, admin, port, harness.boss);
    await expect(adminService.reconcileMutation(databaseId, mutationId, { action: 'retry_rollout' }))
      .rejects.toThrow('active structural change');
    await recoveryService().reconcileChange(rollout.change.id, abandon);
    await waitForChange(env.id, rollout.change.id, 'failed');
    expect(await mutationState(mutationId)).toMatchObject({
      status: 'recovery_required', recovery_code: 'CUTOVER_ROLLOUT_FAILED', reconcile_after: expect.any(Date),
    });
    const { rows: [resource] } = await harness.pool.query('SELECT status, spec, applied_spec FROM managed_resources WHERE id = $1',
      [rollout.change.resourceId]);
    expect(resource).toMatchObject({ status: 'failed', spec: { version: '2' }, applied_spec: { version: '1' } });
    expect(await recoveryAudit(rollout.change.id)).toContainEqual(expect.objectContaining({
      actor: admin.actor, outcome: 'abandoned',
      details: expect.objectContaining({ recoveryAction: abandon.action, evidenceRef: 'incident-19', state }),
    }));
    const retry = await adminService.reconcileMutation(databaseId, mutationId, { action: 'retry_rollout' });
    expect(retry.rolloutChangeId).toEqual(expect.any(String));
    expect(retry.rolloutChangeId).not.toBe(rollout.change.id);
    await waitForChange(env.id, retry.rolloutChangeId!, 'succeeded');
    expect(sqlSubmission).not.toHaveBeenCalled();
  });

  it('rejects a Service binding to an external database outside its Cloud Target', async () => {
    const env = await environment('external-binding-service');
    const resources = managedResources(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);
    await expect(resources.upsertService(env.id, { ...serviceSpec, externalDatabaseIds: [randomUUID()] }))
      .rejects.toThrow('Some external databases are unavailable');
  });

  it('creates and edits a Cloud Run Service, automatically applying the saved plan on a Standard Environment', async () => {
    const env = await environment('dev');
    expect((await upsertService(env.id, json({ ...serviceSpec, port: 0 }), get)).status).toBe(400);
    expect((await upsertService(env.id, json({ ...serviceSpec, computeDriver: 'gke' }), get)).status).toBe(400);
    const created = await submit(env.id);
    expect(created.resource).toMatchObject({ resourceType: 'service', computeDriver: 'cloud_run', status: 'pending' });
    await waitForChange(env.id, created.change.id, 'succeeded');
    expect(await (await listServices(env.id, get)).json()).toEqual([
      expect.objectContaining({
        id: created.resource.id, status: 'healthy',
        consoleUrl: 'https://console.cloud.google.com/run/detail/us-central1/checkout/metrics?project=soldeck-managed',
        spec: { ...serviceSpec, computeDriver: 'cloud_run' },
      }),
    ]);

    const editedSpec = { ...serviceSpec, port: 9090, cpuPreset: '2', memoryPreset: '1Gi', ingress: 'public' };
    const update = await submit(env.id, editedSpec);
    expect(update.resource.id).toBe(created.resource.id);
    await waitForChange(env.id, update.change.id, 'succeeded');
    const changes = await (await listStructuralChanges(env.id, get)).json();
    expect(changes).toMatchObject([
      { id: update.change.id, diffSummary: { toAdd: 0, toChange: 1, toDestroy: 0 }, planOutput: expect.stringContaining('  Port: 8080 → 9090') },
      { id: created.change.id, diffSummary: { toAdd: 1, toChange: 0, toDestroy: 0 }, planOutput: expect.stringContaining('+ Create Service checkout') },
    ]);
    expect(tofu.plans).toEqual(expect.arrayContaining([created.change.id, update.change.id]));
    expect(tofu.applies).toEqual(expect.arrayContaining([created.change.id, update.change.id]));
    expect(await (await listServices(env.id, get)).json()).toMatchObject([{ id: created.resource.id, status: 'healthy', spec: editedSpec }]);
  });

  it('does not create a change for a save that changes nothing', async () => {
    const env = await environment('noop-service');
    const created = await submit(env.id);
    await waitForChange(env.id, created.change.id, 'succeeded');
    const changesBefore = await (await listStructuralChanges(env.id, get)).json();
    // The same settings in another key order: nothing to preview, nothing to approve.
    const { name, ...rest } = serviceSpec;
    const again = await upsertService(env.id, json({ ...rest, name }), get);
    expect(again.status).toBe(202);
    expect(await again.json()).toMatchObject({ unchanged: true, change: null, resource: { id: created.resource.id, status: 'healthy' } });
    expect(await (await listStructuralChanges(env.id, get)).json()).toHaveLength(changesBefore.length);
    // The environment is not held: a real edit goes through straight after.
    const edited = await submit(env.id, { ...serviceSpec, port: 9191 });
    await waitForChange(env.id, edited.change.id, 'succeeded');
  });

  it('turns Public on only for an account that confirms it, and keeps or removes it without a new confirmation', async () => {
    const env = await environment('public-access');
    const operator = { actor: 'operator@example.test', organizationId: DEFAULT_ORGANIZATION_ID } as const;
    const as = (actor: typeof admin | typeof operator) => async () => managedResources(harness.pool, harness.boss, actor);
    const publicSpec = { ...serviceSpec, ingress: 'public', allowUnauthenticated: true };

    const unconfirmed = await upsertService(env.id, json(publicSpec), as(operator));
    expect(unconfirmed.status).toBe(400);
    expect((await unconfirmed.json()).error).toMatch(/Confirm that anyone on the internet can open this service/);
    expect((await upsertService(env.id, json({ ...publicSpec, ingress: 'private', confirmPublicAccess: true }), as(admin))).status).toBe(400);
    expect(await (await listServices(env.id, get)).json()).toEqual([]);

    // An Authenticated service exists; turning Public on later is the same guarded change.
    const created = await submit(env.id, { ...serviceSpec, ingress: 'public' });
    await waitForChange(env.id, created.change.id, 'succeeded');
    expect((await upsertService(env.id, json(publicSpec), as(operator))).status).toBe(400);
    // Any signed-in account may make it Public once it confirms.
    const opened = await upsertService(env.id, json({ ...publicSpec, confirmPublicAccess: true }), as(operator));
    expect(opened.status).toBe(202);
    const { change: openChange } = await opened.json();
    await waitForChange(env.id, openChange.id, 'succeeded');
    const [stored] = await (await listServices(env.id, get)).json();
    expect(stored.spec).toEqual({ ...serviceSpec, ingress: 'public', allowUnauthenticated: true, computeDriver: 'cloud_run' });
    expect(stored.spec).not.toHaveProperty('confirmPublicAccess');

    // A later unrelated edit by an operator keeps it Public without asking again.
    const edited = await upsertService(env.id, json({ ...publicSpec, maxInstances: 5 }), as(operator));
    expect(edited.status).toBe(202);
    await waitForChange(env.id, (await edited.json()).change.id, 'succeeded');
    // Turning Public off needs no confirmation.
    const closed = await upsertService(env.id, json({ ...serviceSpec, ingress: 'public' }), as(operator));
    expect(closed.status).toBe(202);
    await waitForChange(env.id, (await closed.json()).change.id, 'succeeded');
    const [after] = await (await listServices(env.id, get)).json();
    expect(after.spec).not.toHaveProperty('allowUnauthenticated');
    // Once it is not Public any more, turning it on again is guarded again.
    expect((await upsertService(env.id, json(publicSpec), as(operator))).status).toBe(400);
  });

  it('keeps the Protected Environment confirmation for a Public service on top of its own', async () => {
    const env = await environment('public-protected', 'protected');
    const operator = { actor: 'operator@example.test', organizationId: DEFAULT_ORGANIZATION_ID } as const;
    const publicSpec = { ...serviceSpec, ingress: 'public', allowUnauthenticated: true, confirmPublicAccess: true };
    const asAdmin = async () => managedResources(harness.pool, harness.boss, admin);
    const asOperator = async () => managedResources(harness.pool, harness.boss, operator);
    const queued = await upsertService(env.id, json(publicSpec), asOperator);
    expect(queued.status).toBe(202);
    const { change } = await queued.json();
    await waitForChange(env.id, change.id, 'awaiting_confirmation');
    expect((await confirmStructuralChange(change.id, json(await approvalBody(harness.pool, change.id, 'wrong')), asAdmin)).status).toBe(400);
    expect(tofu.applies).not.toContain(change.id);
    // Any signed-in account confirms by typing the Environment name.
    expect((await confirmStructuralChange(change.id, json(await approvalBody(harness.pool, change.id, env.name)), asOperator)).status).toBe(202);
    await waitForChange(env.id, change.id, 'succeeded');
  });

  it('asks before deploying a service under the GitHub webhook receiver name, and records the accepted warning', async () => {
    const env = await environment('webhook-name');
    // This project hosts the receiver (configured), and the name is free in Cloud Run as far as Soldeck knows.
    vi.stubEnv('SOLDECK_GITHUB_WEBHOOK_PROJECT', 'test-webhook-name');
    const spec = { ...serviceSpec, name: 'soldeck-github-webhook' };
    try {
      const warned = await upsertService(env.id, json(spec), get);
      expect(warned.status).toBe(409);
      expect(await warned.json()).toMatchObject({ code: 'confirmation_required',
        warnings: [expect.objectContaining({ code: 'system_resource' })] });
      expect(await (await listServices(env.id, get)).json()).toEqual([]);
      const accepted = await upsertService(env.id, json({ ...spec, confirmOverrides: ['system_resource'] }), get);
      expect(accepted.status).toBe(202);
      const { change } = await accepted.json();
      const { rows: [audit] } = await harness.pool.query(
        "SELECT details FROM audit_log WHERE details->>'changeId' = $1 AND action = 'structural_plan_requested'", [change.id]);
      expect(audit.details).toMatchObject({ acceptedOverrides: ['system_resource'] });
      await waitForChange(env.id, change.id, 'succeeded');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('queues removal of an applied Service and deletes failed unprovisioned Services locally', async () => {
    const env = await environment('delete-service');
    const { resource, change } = await submit(env.id);
    await waitForChange(env.id, change.id, 'succeeded');
    const remove = (body: object) => deleteService(env.id, new Request('http://localhost', {
      method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }), get);
    // Nothing is deleted from Google Cloud by a bare request: it is asked, and no change is queued.
    const bare = await remove({ serviceId: resource.id });
    expect(bare.status).toBe(409);
    expect(await bare.json()).toMatchObject({
      code: 'confirmation_required',
      warnings: [{ code: 'permanent_delete', message: `This deletes the service ${resource.name} from Google Cloud. It cannot be undone.` }],
    });
    const { rows: [{ count: destroys }] } = await harness.pool.query(
      "SELECT count(*)::int FROM structural_changes WHERE environment_id = $1 AND action = 'destroy'", [env.id]);
    expect(destroys).toBe(0);
    const removal = await remove({ serviceId: resource.id, confirmOverrides: ['permanent_delete'] });
    expect(removal.status).toBe(202);
    const queued = await removal.json();
    expect(queued.change.action).toBe('destroy');
    await waitForChange(env.id, queued.change.id, 'succeeded');

    const { rows: [failed] } = await harness.pool.query<{ id: string }>(`
      INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, status)
      VALUES ($1, $2, 'service', 'failed-service', $3, 'failed') RETURNING id`,
    [DEFAULT_ORGANIZATION_ID, env.id, { ...serviceSpec, name: 'failed-service' }]);
    await harness.pool.query(`INSERT INTO structural_changes (organization_id, environment_id, resource_id, action, status)
      VALUES ($1, $2, $3, 'plan_apply', 'failed')`, [DEFAULT_ORGANIZATION_ID, env.id, failed.id]);
    // A real server hands over a body stream even for a delete with no body: the id in the query is enough.
    const response = await deleteService(env.id,
      new Request('http://localhost?serviceId=' + failed.id, { method: 'DELETE', body: new Uint8Array(0) }), get);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deleted: true });
    expect(await (await listServices(env.id, get)).json()).toEqual([]);
    const { rows } = await harness.pool.query(
      "SELECT details FROM audit_log WHERE environment_id = $1 AND action = 'managed_service_deleted'", [env.id],
    );
    expect(rows).toEqual([{ details: { resourceId: failed.id, name: 'failed-service' } }]);
  });

  it('requires exact typed confirmation on Protected Environments and audits the reviewed diff and outcome', async () => {
    const env = await environment('production', 'protected');
    const { change } = await submit(env.id);
    await waitForChange(env.id, change.id, 'awaiting_confirmation');
    const preview = await (await viewStructuralChange(env.id, change.id, get)).json();
    expect(preview.planOutput).toContain('+ Create Service checkout');
    expect(preview).not.toHaveProperty('planRef');
    expect(preview).not.toHaveProperty('confirmationToken');

    for (const confirmationText of ['Production', 'production ', '']) {
      expect((await confirmStructuralChange(change.id, json(await approvalBody(harness.pool, change.id, confirmationText)), get)).status).toBe(400);
    }
    expect((await (await get()).getChange(change.id)).status).toBe('awaiting_confirmation');
    expect(tofu.applies).not.toContain(change.id);

    // Two tabs approve the same preview: one applies it, the other is told it no longer waits.
    const body = await approvalBody(harness.pool, change.id, env.name);
    const confirm = () => confirmStructuralChange(change.id, json(body), get);
    expect((await Promise.all([confirm(), confirm()])).map(response => response.status).sort()).toEqual([202, 409]);
    await waitForChange(env.id, change.id, 'succeeded');
    expect(tofu.applies.filter(id => id === change.id)).toEqual([change.id]);

    const { rows } = await harness.pool.query(`SELECT action, outcome, details FROM audit_log
      WHERE organization_id = $1 AND environment_id = $2 AND action LIKE 'structural_%' ORDER BY id`,
    [DEFAULT_ORGANIZATION_ID, env.id]);
    expect(rows).toMatchObject([
      { action: 'structural_plan_requested', outcome: 'queued', details: { changeId: change.id, spec: serviceSpec } },
      { action: 'structural_change_confirmed', outcome: 'queued', details: { changeId: change.id, planOutput: preview.planOutput } },
      { action: 'structural_change_applied', outcome: 'succeeded', details: {
        changeId: change.id, diffSummary: preview.diffSummary, planOutput: preview.planOutput,
      } },
    ]);
    await expect(harness.pool.query('UPDATE audit_log SET outcome = $1 WHERE environment_id = $2', ['changed', env.id]))
      .rejects.toThrow('Audit Log is append-only');
  });

  it('rejects overlapping changes in one Environment and scopes reads and writes by Organization', async () => {
    const locked = await environment('locked', 'protected');
    const independent = await environment('independent', 'protected');
    const send = (name: string) => upsertService(locked.id, json({ ...serviceSpec, name }), get);
    const submissions = await Promise.all([send('first'), send('second')]);
    expect(submissions.map(response => response.status).sort()).toEqual([202, 409]);

    const accepted = submissions.find(response => response.status === 202);
    const { resource, change } = await accepted!.json();
    await waitForChange(locked.id, change.id, 'awaiting_confirmation');
    expect((await send('third')).status).toBe(409);
    expect(await (await listServices(locked.id, get)).json()).toMatchObject([{ id: resource.id }]);

    const unrelated = await submit(independent.id);
    await waitForChange(independent.id, unrelated.change.id, 'awaiting_confirmation');
    expect((await viewStructuralChange(independent.id, change.id, get)).status).toBe(404);
    expect((await listServices(locked.id, other)).status).toBe(404);
    expect((await listStructuralChanges(locked.id, other)).status).toBe(404);
    expect((await viewStructuralChange(locked.id, change.id, other)).status).toBe(404);
    expect((await confirmStructuralChange(change.id, json(await approvalBody(harness.pool, change.id, locked.name)), other)).status).toBe(404);
    expect((await upsertService(locked.id, json(serviceSpec), other)).status).toBe(404);
    expect((await (await get()).getChange(change.id)).status).toBe('awaiting_confirmation');
  });

  it('keeps the Environment locked while applying and releases it after an audited failure', async () => {
    const env = await environment('apply-failure');
    let started!: () => void;
    let release!: () => void;
    const applying = new Promise<void>(resolve => { started = resolve; });
    holdApply = { started, wait: new Promise<void>(resolve => { release = resolve; }) };
    try {
      const { change } = await submit(env.id);
      await applying;
      expect((await (await get()).getChange(change.id)).status).toBe('applying');
      expect((await upsertService(env.id, json({ ...serviceSpec, name: 'competing' }), get)).status).toBe(409);
      release();
      await waitForChange(env.id, change.id, 'failed');
      expect(await (await listServices(env.id, get)).json()).toMatchObject([{ status: 'failed', consoleUrl: null }]);
      const { rows } = await harness.pool.query(`SELECT outcome, details FROM audit_log
        WHERE organization_id = $1 AND environment_id = $2 AND action = 'structural_change_failed'`,
      [DEFAULT_ORGANIZATION_ID, env.id]);
      expect(rows).toMatchObject([{ outcome: 'failed', details: {
        changeId: change.id, phase: 'apply', planOutput: expect.stringContaining('+ Create Service checkout'),
        errorMessage: 'Simulated OpenTofu apply failure.',
      } }]);
    } finally {
      release();
      holdApply = undefined;
    }
    const retry = await submit(env.id);
    await waitForChange(env.id, retry.change.id, 'succeeded');
  });

  it('stores plain environment variables, refuses one named like a bound Secret, and plans with the applied Secrets', async () => {
    const env = await environment('plain-env');
    const withEnv = { ...serviceSpec, env: [{ name: 'NODE_ENV', value: 'production' }] };
    const { change } = await submit(env.id, withEnv as typeof serviceSpec);
    await waitForChange(env.id, change.id, 'succeeded');
    expect(await (await listServices(env.id, get)).json()).toMatchObject([{ spec: { env: [{ name: 'NODE_ENV', value: 'production' }] } }]);
    expect((await (await get()).getChange(change.id)).planOutput).not.toContain('production');

    await harness.pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, 'secret', 'db-password', $3, $3, 'healthy')`,
    [DEFAULT_ORGANIZATION_ID, env.id, { name: 'db-password', hasValue: true, version: '1', boundWorkloads: ['checkout'] }]);
    const clash = await upsertService(env.id, json({ ...withEnv, env: [{ name: 'DB_PASSWORD', value: 'plain' }] }), get);
    expect(clash.status).toBe(400);
    expect((await clash.json()).error).toBe('DB_PASSWORD is already set from the bound Secret db-password. Rename the variable or unbind the Secret.');

    // An applied Bucket reaches the planner too: its lifecycle rules set in Soldeck are told from ones
    // added outside Soldeck, and the cost lines do not call it new.
    await harness.pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, 'bucket', 'uploads-plain-env', $3, $3, 'healthy')`,
    [DEFAULT_ORGANIZATION_ID, env.id, { name: 'uploads-plain-env', storageClass: 'STANDARD', boundWorkloads: [], lifecycle: { deleteAfterDays: 30 } }]);

    // The applied Secrets reach the planner, so a variable a Soldeck Secret is injected under is never taken for one set outside Soldeck.
    const removed = await submit(env.id);
    await waitForChange(env.id, removed.change.id, 'succeeded');
    expect(lastPlanned?.appliedDatabaseWorkloads?.map(resource => resource.resourceType).sort()).toEqual(['bucket', 'secret', 'service']);
    expect(await (await listServices(env.id, get)).json()).toMatchObject([{ spec: expect.not.objectContaining({ env: expect.anything() }) }]);
  });

  it('remembers what a failed or interrupted apply tried to set, plans with it, and forgets it after the next successful apply', async () => {
    const env = await environment('attempted-apply');
    const attempted = async () => (await harness.pool.query<{ attempted: { env?: { name: string }[] }[] }>(
      `SELECT attempted_specs AS attempted FROM managed_resources WHERE environment_id = $1 AND name = 'checkout'`, [env.id])).rows[0].attempted;
    const first = await submit(env.id, { ...serviceSpec, env: [{ name: 'NODE_ENV', value: 'production' }] } as typeof serviceSpec);
    await waitForChange(env.id, first.change.id, 'succeeded');
    expect(await attempted()).toEqual([]);

    // The apply fails part-way: it may have written DEBUG to Cloud Run before it stopped.
    failingEnvironments.add(env.id);
    const withDebug = { ...serviceSpec, env: [{ name: 'NODE_ENV', value: 'production' }, { name: 'DEBUG', value: '1' }] } as typeof serviceSpec;
    const failed = await submit(env.id, withDebug);
    await waitForChange(env.id, failed.change.id, 'failed');
    failingEnvironments.delete(env.id);
    expect((await attempted()).map(spec => spec.env?.map(variable => variable.name))).toEqual([['NODE_ENV', 'DEBUG']]);

    // An apply whose outcome is unknown is remembered too (once per distinct spec).
    interruptedEnvironments.add(env.id);
    const interrupted = await submit(env.id, { ...withDebug, env: [{ name: 'NODE_ENV', value: 'production' }, { name: 'TRACE', value: '1' }] } as typeof serviceSpec);
    await waitForChange(env.id, interrupted.change.id, 'recovery_required');
    interruptedEnvironments.delete(env.id);
    expect((await attempted()).map(spec => spec.env?.map(variable => variable.name))).toEqual([['NODE_ENV', 'DEBUG'], ['NODE_ENV', 'TRACE']]);
    tofu.setRecoveryOutcome(await readPlanRef(interrupted.change.id), { outcome: 'abandoned', state });
    await recoveryService().reconcileChange(interrupted.change.id, abandon);
    await waitForChange(env.id, interrupted.change.id, 'failed');

    // DEBUG and TRACE are taken out in Soldeck: the planner is told Soldeck may have set them, so they are removed, not kept.
    const removed = await submit(env.id, { ...serviceSpec, env: [{ name: 'NODE_ENV', value: 'production' }] } as typeof serviceSpec);
    await waitForChange(env.id, removed.change.id, 'succeeded');
    expect(lastPlanned?.attemptedSpecs?.map(resource => (resource.spec as { env?: { name: string }[] }).env?.map(variable => variable.name)))
      .toEqual([['NODE_ENV', 'DEBUG'], ['NODE_ENV', 'TRACE']]);
    // With when each of those applies ran (and how it ended): only something Google made then can be one they made.
    const times = (await harness.pool.query<{ id: string; started: Date; ended: Date }>(`SELECT id, drift_apply_started_at AS started,
      completed_at AS ended FROM structural_changes WHERE id = ANY($1) ORDER BY drift_apply_started_at`, [[failed.change.id, interrupted.change.id]])).rows;
    expect(lastPlanned?.attemptWindows).toEqual(times.map(row => ({
      resourceId: expect.any(String), startedAt: row.started.toISOString(), endedAt: row.ended.toISOString(), errorMessage: expect.any(String),
    })));
    expect(lastPlanned?.attemptWindows?.map(window => window.startedAt)).not.toContain(null);
    expect(await attempted()).toEqual([]);
  });

  it('refuses binding a Secret to a Service or Job that has a plain variable of that name, but not keeping a binding', async () => {
    const env = await environment('bind-clash');
    const { change } = await submit(env.id, { ...serviceSpec, env: [{ name: 'API_TOKEN', value: 'plain' }] } as typeof serviceSpec);
    await waitForChange(env.id, change.id, 'succeeded');
    await harness.pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, 'job', 'nightly', $3, $3, 'healthy')`,
    [DEFAULT_ORGANIZATION_ID, env.id, { name: 'nightly', computeDriver: 'cloud_run', command: [], args: [], cpuPreset: '1', memoryPreset: '512Mi',
      env: [{ name: 'REPORT_KEY', value: 'plain' }] }]);
    const extras = managedExtras(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);
    await expect(extras.upsertSecret(env.id, { name: 'api-token', boundWorkloads: ['checkout'] }))
      .rejects.toThrow('API_TOKEN is already a plain variable of the Service checkout. Rename the variable or unbind the Secret.');
    await expect(extras.upsertSecret(env.id, { name: 'report-key', boundWorkloads: ['nightly'] }))
      .rejects.toThrow('REPORT_KEY is already a plain variable of the Job nightly. Rename the variable or unbind the Secret.');
    // The same answer, as a 400, whichever of the two is saved second.
    const reverse = await upsertService(env.id, json({ ...serviceSpec, env: [{ name: 'OTHER', value: 'x' }] }), get);
    expect(reverse.status).toBe(202);
    // A binding that already existed is not refused when the Secret is saved again.
    await harness.pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, 'secret', 'report-key', $3, $3, 'healthy')`,
    [DEFAULT_ORGANIZATION_ID, env.id, { name: 'report-key', hasValue: false, boundWorkloads: ['nightly'] }]);
    await waitForChange(env.id, (await reverse.json()).change.id, 'succeeded');
    await expect(extras.upsertSecret(env.id, { name: 'report-key', boundWorkloads: ['nightly'] })).resolves.toMatchObject({ change: expect.anything() });
  });

  it("does not take a Secret's lock, or wait for its cleanup, for a plain variable named like it", async () => {
    const env = await environment('plain-lock');
    const projectId = 'test-plain-lock';
    // Another session holds the lock a Secret cleanup takes for the Secret "dbpass".
    const other = createDatabase(String(harness.pool.options.connectionString));
    const holder = await other.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`secret-cleanup/${projectId}/dbpass`]);
      const saved = upsertService(env.id, json({ ...serviceSpec, env: [{ name: 'dbpass', value: 'dbpass' }] }), get);
      const outcome = await Promise.race([saved.then(response => response.status),
        new Promise(resolve => setTimeout(() => resolve('blocked by the Secret lock'), 4000))]);
      expect(outcome).toBe(202);
    } finally {
      await holder.query('ROLLBACK').catch(() => {});
      holder.release();
      await other.end();
    }
    // The cleanup side reads plain variables as plain too: neither the name nor the value is a reference.
    expect(await hasActiveSecretVersionReference(harness.pool, projectId, 'dbpass', '2')).toBe(false);
  });
});
