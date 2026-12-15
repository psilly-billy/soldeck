import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { FakeDatabaseAdminAdapter } from '../packages/gcp/src/fakes/gcp-database-admin';
import {
  StructuralApplyOutcomeUnknownError,
} from '../packages/core/src/managed-resources';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import {
  applications,
  databaseAdministration,
  DEFAULT_ORGANIZATION_ID as org,
  managedExtras,
  reconcileDatabaseAdminMutations,
  reconcileStuckChangesEverywhere,
} from '../packages/db/src/index';
import {
  managedResources,
  runStructuralWorker,
  STRUCTURAL_CHANGE_QUEUE,
} from '../packages/db/src/managed-resources';
import { createHarness } from './harness';
import { approvalOf } from './change-approval';
import { WAIT_TIME_MS } from './wait-time';

let harness: Awaited<ReturnType<typeof createHarness>>;
const admin = { actor: 'cutover-admin', organizationId: org } as const;
const operator = { actor: 'cutover-operator', organizationId: org } as const;
const password = 'Cutover-Secret-Password-2026!';

beforeAll(async () => { harness = await createHarness(); });
afterAll(async () => { await harness?.close(); });

async function setupCutoverEnv(
  suffix: string,
  options: {
    protectionTier?: 'standard' | 'protected';
    secretVersion?: string;
    consumerSpec?: Record<string, unknown>;
  } = {},
) {
  const projectId = 'cutover-' + suffix.slice(0, 18);
  const target = await harness.targets.register({
    projectId,
    displayName: suffix,
    defaultRegion: 'europe-west1',
  });
  const apps = applications(harness.pool, org);
  const app = await apps.createApplication({ name: suffix });
  const env = await apps.createEnvironment(app.id, {
    reviewChanges: false,
    name: 'prod',
    cloudTargetId: target.id,
    protectionTier: options.protectionTier ?? 'protected',
  }, new Set(['review_changes_off']));
  const dbId = randomUUID();
  const secretResourceId = randomUUID();
  const serviceResourceId = randomUUID();
  const secretVersion = options.secretVersion ?? '1';
  const secretSpec = JSON.stringify({ name: 'db-password', hasValue: true, version: secretVersion });
  const consumerSpec = JSON.stringify(
    options.consumerSpec ?? {
      name: 'api-svc',
      port: 8080,
      cpuPreset: '1',
      memoryPreset: '512Mi',
      minInstances: 0,
      maxInstances: 2,
      ingress: 'public',
      computeDriver: 'cloud_run',
      secrets: [{ secretId: 'db-password', version: secretVersion }],
    },
  );
  await harness.pool.query(
    `INSERT INTO managed_resources (organization_id, environment_id, id, resource_type, name, spec, applied_spec, status)
     VALUES ($1,$2,$3,'database','main-db','{}','{}','healthy'),
            ($1,$2,$4,'secret','db-password',$5::jsonb,$5::jsonb,'healthy'),
            ($1,$2,$6,'service','api-svc',$7::jsonb,$7::jsonb,'healthy')`,
    [org, env.id, dbId, secretResourceId, secretSpec, serviceResourceId, consumerSpec],
  );
  const port = new FakeDatabaseAdminAdapter();
  port.seedSecret(
    projectId,
    'db-password',
    { 'managed-by': 'soldeck', 'soldeck-org': org, 'soldeck-env': env.id },
    1,
  );
  port.seedSecretVersion(projectId, 'db-password', '1', 'initial-password-1');
  const tofu = new FakeOpenTofuExecutionAdapter();
  const service = databaseAdministration(harness.pool, admin, port, harness.boss, {
    verifyPlanBundle: tofu.verifyPlanBundle.bind(tofu),
  });
  await service.createUser(dbId, {
    name: 'app_user',
    password: 'initial-password-1',
    confirmation: env.protectionTier === 'protected' ? 'prod' : undefined,
  });
  return { dbId, env, projectId, port, tofu, service, secretResourceId, serviceResourceId };
}

test('managed_maintenance prepares plan with zero SQL calls, blocks unrelated ops, then runs pre-approved Protected rollout without awaiting_confirmation', async () => {
  const f = await setupCutoverEnv('managed-protected', { protectionTier: 'protected' });
  const { tofu } = f;
  const submitSpy = vi.spyOn(f.port, 'submitMutation');
  const cleanupSpy = vi.spyOn(f.port, 'cleanupStagingSecret');
  await runStructuralWorker(harness.pool, harness.boss, tofu);
  try {
    // 1. Reject missing maintenanceAcknowledged or invalid cutoverStrategy.
    await expect(
      f.service.rotatePassword(f.dbId, {
        name: 'app_user',
        password,
        secretId: 'db-password',
        confirmation: 'prod',
        cutoverStrategy: 'managed_maintenance',
      }),
    ).rejects.toMatchObject({ status: 400 });

    // 2. Prepare cutover rotation — stages & publishes candidate version v2, queues held rollout plan.
    const started = await f.service.rotatePassword(f.dbId, {
      name: 'app_user',
      password,
      secretId: 'db-password',
      confirmation: 'prod',
      cutoverStrategy: 'managed_maintenance',
      maintenanceAcknowledged: true,
    });
    expect(submitSpy).not.toHaveBeenCalled();
    expect(f.port.getSecretMetadata(f.projectId, 'db-password')?.version).toBe(2);

    // Wait for structural worker to finish planning the held cutover rollout, then reconcile to awaiting_cutover_approval.
    await vi.waitFor(async () => {
      const { rows: [change] } = await harness.pool.query<{ status: string }>(
        'SELECT status FROM structural_changes WHERE id=$1',
        [started.mutation.cutoverPlanChangeId ?? started.mutation.rolloutChangeId],
      );
      expect(change?.status).toBe('awaiting_confirmation');
    }, { timeout: WAIT_TIME_MS });

    const awaitingApproval = await f.service.reconcileMutation(f.dbId, started.mutation.id);
    expect(awaitingApproval).toMatchObject({
      status: 'recovery_required',
      stage: 'awaiting_cutover_approval',
      recoveryCode: 'CUTOVER_APPROVAL_REQUIRED',
      secretVersion: '2',
      cutoverStrategy: 'managed_maintenance',
      cutoverPlanDigest: expect.any(String),
      cutoverConsumers: [expect.objectContaining({ name: 'api-svc', resourceType: 'service', secretVersion: '1' })],
    });
    expect(submitSpy).not.toHaveBeenCalled();
    expect(cleanupSpy).not.toHaveBeenCalled();

    // Unrelated structural changes & database operations remain blocked while cutover reservation is held.
    await expect(
      managedExtras(harness.pool, harness.boss, org).upsertDatabase(f.env.id, {
        name: 'other-db',
        postgresVersion: 'POSTGRES_16',
        tierPreset: 'micro',
        storageGb: 20,
      }),
    ).rejects.toThrow('administration mutation');
    await expect(f.service.createDatabase(f.dbId, { name: 'blocked_db' })).rejects.toMatchObject({ status: 409 });

    // A wrong confirmation or wrong planDigest is rejected.
    await expect(
      f.service.reconcileMutation(f.dbId, started.mutation.id, {
        action: 'confirm_cutover',
        confirmation: 'prod',
        planDigest: 'stale-digest',
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      f.service.reconcileMutation(f.dbId, started.mutation.id, {
        action: 'confirm_cutover',
        confirmation: 'prod',
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      f.service.reconcileMutation(f.dbId, started.mutation.id, {
        action: 'confirm_cutover',
        confirmation: 'prod',
        planDigest: '0'.repeat(64),
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(awaitingApproval.cutoverPlanDiff).toEqual({ toAdd: 3, toChange: 0, toDestroy: 0 });
    expect(awaitingApproval.cutoverPlanOutput).toContain('Secret db-password');
    expect(submitSpy).not.toHaveBeenCalled();

    // 3. Approve cutover — executes SQL ONCE and releases pre-approved Protected rollout WITHOUT a second awaiting_confirmation gate.
    const approved = await f.service.reconcileMutation(f.dbId, started.mutation.id, {
      action: 'confirm_cutover',
      confirmation: 'prod',
      planDigest: awaitingApproval.cutoverPlanDigest,
    });
    expect(submitSpy).toHaveBeenCalledOnce();
    expect(approved.cutoverApprovedBy).toBe(admin.actor);

    // Wait for pre-approved rollout to apply automatically (no second confirmChange needed!).
    await vi.waitFor(async () => {
      const { rows: [change] } = await harness.pool.query<{ status: string }>(
        'SELECT status FROM structural_changes WHERE id=$1',
        [approved.rolloutChangeId],
      );
      expect(change?.status).toBe('succeeded');
    }, { timeout: WAIT_TIME_MS });

    const finalRecord = await f.service.reconcileMutation(f.dbId, started.mutation.id);
    expect(finalRecord).toMatchObject({
      status: 'succeeded',
      stage: 'complete',
      cleanupState: 'complete',
      secretVersion: '2',
      rolloutChangeStatus: 'succeeded',
    });
    expect(cleanupSpy).toHaveBeenCalledOnce();
    expect(submitSpy).toHaveBeenCalledOnce();

    // Reservation released only after rollout succeeded.
    await expect(f.service.createDatabase(f.dbId, { name: 'after_cutover' })).resolves.toMatchObject({
      mutation: { status: 'succeeded' },
    });
  } finally {
    await harness.boss.offWork(STRUCTURAL_CHANGE_QUEUE);
  }
});

test('rejects managed_maintenance when bound secret or consumer pins latest', async () => {
  const f = await setupCutoverEnv('reject-latest', {
    secretVersion: 'latest',
  });
  const submitSpy = vi.spyOn(f.port, 'submitMutation');
  await expect(
    f.service.rotatePassword(f.dbId, {
      name: 'app_user',
      password,
      secretId: 'db-password',
      confirmation: 'prod',
      cutoverStrategy: 'managed_maintenance',
      maintenanceAcknowledged: true,
    }),
  ).rejects.toMatchObject({ status: 400 });
  expect(submitSpy).not.toHaveBeenCalled();
});

test('a refusal found after the 1.5 s answer window is still answered with its own reason, not a generic 502', async () => {
  // On a busy machine the worker can write the failure just after the window closes. Model that by
  // holding back its last step (releasing its lease) past the window.
  const f = await setupCutoverEnv('reject-latest-slow', { secretVersion: 'latest' });
  const query = harness.pool.query.bind(harness.pool);
  // eslint-disable-next-line @typescript-eslint/no-misused-promises -- pg's query has a callback overload that returns void; this stand-in replaces the promise form only.
  const slow = vi.spyOn(harness.pool, 'query').mockImplementation((async (sql: unknown, values?: unknown[]) => {
    if (typeof sql === 'string' && sql.includes('SET worker_lease_token=NULL, worker_lease_expires_at=NULL')) {
      await new Promise(resolve => setTimeout(resolve, 1_800));
    }
    return query(sql as string, values);
  }) as typeof harness.pool.query);
  try {
    await expect(f.service.rotatePassword(f.dbId, {
      name: 'app_user', password, secretId: 'db-password', confirmation: 'prod',
      cutoverStrategy: 'managed_maintenance', maintenanceAcknowledged: true,
    })).rejects.toMatchObject({ status: 400, message: expect.stringContaining('numeric secret versions') });
  } finally {
    slow.mockRestore();
  }
});

test('approval becomes invalid if consumer snapshot or protection tier drifts before SQL execution', async () => {
  const f = await setupCutoverEnv('drift-invalidates', { protectionTier: 'standard' });
  const { tofu } = f;
  const submitSpy = vi.spyOn(f.port, 'submitMutation');
  await runStructuralWorker(harness.pool, harness.boss, tofu);
  try {
    const started = await f.service.rotatePassword(f.dbId, {
      name: 'app_user',
      password,
      secretId: 'db-password',
      cutoverStrategy: 'managed_maintenance',
      maintenanceAcknowledged: true,
    });
    await vi.waitFor(async () => {
      const { rows: [change] } = await harness.pool.query<{ status: string }>(
        'SELECT status FROM structural_changes WHERE id=$1',
        [started.mutation.cutoverPlanChangeId],
      );
      expect(change?.status).toBe('awaiting_confirmation');
    }, { timeout: WAIT_TIME_MS });
    const awaiting = await f.service.reconcileMutation(f.dbId, started.mutation.id);
    expect(awaiting.recoveryCode).toBe('CUTOVER_APPROVAL_REQUIRED');

    // Drift: add a new bound service consumer after plan preparation.
    await harness.pool.query(
      `INSERT INTO managed_resources (organization_id, environment_id, id, resource_type, name, spec, applied_spec, status)
       VALUES ($1,$2,$3,'service','new-consumer','{"name":"new-consumer"}','{"name":"new-consumer"}','healthy')`,
      [org, f.env.id, randomUUID()],
    );
    await expect(
      f.service.reconcileMutation(f.dbId, started.mutation.id, {
        action: 'confirm_cutover',
        planDigest: awaiting.cutoverPlanDigest,
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(submitSpy).not.toHaveBeenCalled();
  } finally {
    await harness.boss.offWork(STRUCTURAL_CHANGE_QUEUE);
  }
});

test('failed rollout holds reservation and staging, and retry_rollout succeeds without repeating SQL', async () => {
  const f = await setupCutoverEnv('retry-rollout', { protectionTier: 'protected' });
  const { tofu } = f;
  const applySpy = vi.spyOn(tofu, 'applyEnvironment').mockRejectedValueOnce(new Error('transient Cloud Run rollout failure'));
  const submitSpy = vi.spyOn(f.port, 'submitMutation');
  const cleanupSpy = vi.spyOn(f.port, 'cleanupStagingSecret');
  await runStructuralWorker(harness.pool, harness.boss, tofu);
  try {
    const started = await f.service.rotatePassword(f.dbId, {
      name: 'app_user',
      password,
      secretId: 'db-password',
      confirmation: 'prod',
      cutoverStrategy: 'managed_maintenance',
      maintenanceAcknowledged: true,
    });
    await vi.waitFor(async () => {
      const { rows: [change] } = await harness.pool.query<{ status: string }>(
        'SELECT status FROM structural_changes WHERE id=$1',
        [started.mutation.cutoverPlanChangeId],
      );
      expect(change?.status).toBe('awaiting_confirmation');
    }, { timeout: WAIT_TIME_MS });
    const awaiting = await f.service.reconcileMutation(f.dbId, started.mutation.id);
    await f.service.reconcileMutation(f.dbId, started.mutation.id, {
      action: 'confirm_cutover',
      confirmation: 'prod',
      planDigest: awaiting.cutoverPlanDigest,
    });
    expect(submitSpy).toHaveBeenCalledOnce();

    // First rollout fails -> mutation enters CUTOVER_ROLLOUT_FAILED, reservation held, staging retained!
    await vi.waitFor(async () => {
      const reconciled = await f.service.reconcileMutation(f.dbId, started.mutation.id);
      expect(reconciled).toMatchObject({
        status: 'recovery_required',
        recoveryCode: 'CUTOVER_ROLLOUT_FAILED',
      });
    }, { timeout: WAIT_TIME_MS });
    expect(cleanupSpy).not.toHaveBeenCalled();
    await expect(f.service.createDatabase(f.dbId, { name: 'still_blocked' })).rejects.toMatchObject({ status: 409 });

    // retry_rollout re-verifies candidate secret and on Protected requires fresh structural confirmation WITHOUT repeating Cloud SQL.
    const retried = await f.service.reconcileMutation(f.dbId, started.mutation.id, { action: 'retry_rollout' });
    expect(retried.status).toBe('running');
    expect(submitSpy).toHaveBeenCalledOnce();

    await vi.waitFor(async () => {
      const m = await f.service.reconcileMutation(f.dbId, started.mutation.id);
      expect(m.secretRollout).toBe('awaiting_confirmation');
      const change = await managedResources(harness.pool, harness.boss, admin).getChange(retried.rolloutChangeId!);
      expect(change.status).toBe('awaiting_confirmation');
    }, { timeout: WAIT_TIME_MS });
    // No second apply has occurred before explicit Protected confirmation!
    expect(applySpy).toHaveBeenCalledTimes(1);
    expect(cleanupSpy).not.toHaveBeenCalled();

    { const store = managedResources(harness.pool, harness.boss, admin); await store.confirmChange(retried.rolloutChangeId!, await approvalOf(store, retried.rolloutChangeId!, 'prod')); }

    await vi.waitFor(async () => {
      const finished = await f.service.reconcileMutation(f.dbId, started.mutation.id);
      expect(finished).toMatchObject({ status: 'succeeded', cleanupState: 'complete' });
    }, { timeout: WAIT_TIME_MS });
    expect(submitSpy).toHaveBeenCalledOnce();
    expect(applySpy).toHaveBeenCalledTimes(2);
    expect(cleanupSpy).toHaveBeenCalledOnce();
  } finally {
    await harness.boss.offWork(STRUCTURAL_CHANGE_QUEUE);
  }
});

test('manual_maintenance holds reservation until complete_manual_cutover records verification', async () => {
  const f = await setupCutoverEnv('manual-cutover', { protectionTier: 'protected' });
  const submitSpy = vi.spyOn(f.port, 'submitMutation');
  const started = await f.service.rotatePassword(f.dbId, {
    name: 'app_user',
    password,
    secretId: 'db-password',
    confirmation: 'prod',
    cutoverStrategy: 'manual_maintenance',
    maintenanceAcknowledged: true,
  });
  expect(started.mutation).toMatchObject({
    status: 'recovery_required',
    stage: 'awaiting_cutover_approval',
    recoveryCode: 'CUTOVER_APPROVAL_REQUIRED',
  });
  expect(submitSpy).not.toHaveBeenCalled();

  const afterSql = await f.service.reconcileMutation(f.dbId, started.mutation.id, {
    action: 'confirm_cutover',
    confirmation: 'prod',
    planDigest: started.mutation.cutoverPlanDigest,
  });
  expect(submitSpy).toHaveBeenCalledOnce();
  expect(afterSql).toMatchObject({
    status: 'recovery_required',
    stage: 'awaiting_manual_cutover',
    recoveryCode: 'MANUAL_CUTOVER_REQUIRED',
  });
  await expect(f.service.createDatabase(f.dbId, { name: 'held_by_manual' })).rejects.toMatchObject({ status: 409 });

  const done = await f.service.reconcileMutation(f.dbId, started.mutation.id, {
    action: 'complete_manual_cutover',
    confirmation: 'prod',
    verificationNote: 'Updated external workers and verified live Postgres logins.',
  });
  expect(done).toMatchObject({ status: 'succeeded', stage: 'complete', cleanupState: 'complete' });
  await expect(f.service.createDatabase(f.dbId, { name: 'released_after_manual' })).resolves.toMatchObject({
    mutation: { status: 'succeeded' },
  });
});

test('StructuralApplyOutcomeUnknownError preserves recovery_required and never unlocks environment via stuck-job reconciliation', async () => {
  const f = await setupCutoverEnv('unknown-apply', { protectionTier: 'standard' });
  const tofu = new FakeOpenTofuExecutionAdapter();
  vi.spyOn(tofu, 'applyEnvironment').mockRejectedValueOnce(
    new StructuralApplyOutcomeUnknownError(
      'OpenTofu apply was interrupted after state mutation; manual state inspection required.',
      'gs://state-bucket/plan-ref',
      'remote_state_drift_after_interrupted_apply',
    ),
  );
  const resources = managedResources(harness.pool, harness.boss, org);
  const { change } = await resources.upsertService(f.env.id, {
    name: 'worker-api',
    port: 8080,
    cpuPreset: '1',
    memoryPreset: '512Mi',
    minInstances: 0,
    maxInstances: 2,
    ingress: 'public',
    computeDriver: 'cloud_run',
  });
  await runStructuralWorker(harness.pool, harness.boss, tofu);
  try {
    await vi.waitFor(async () => {
      const current = await resources.getChange(change.id);
      expect(current.status).toBe('recovery_required');
      expect(current.recoveryReason).toBe('remote_state_drift_after_interrupted_apply');
      expect(current.completedAt).toBeNull();
    }, { timeout: WAIT_TIME_MS });

    // Simulate an expired/failed pg-boss job and verify listChangesForEnvironment / reconcileStuckChanges does NOT turn recovery_required into failed!
    await harness.pool.query(
      `UPDATE pgboss.job SET state = 'failed' WHERE name = $1 AND data->>'changeId' = $2`,
      [STRUCTURAL_CHANGE_QUEUE, change.id],
    );
    const changes = await resources.listChangesForEnvironment(f.env.id);
    expect(changes.find(c => c.id === change.id)?.status).toBe('recovery_required');

    // Environment remains locked for new structural changes AND database admin mutations.
    await expect(
      resources.upsertService(f.env.id, {
        name: 'another-svc',
        port: 8080,
        cpuPreset: '1',
        memoryPreset: '512Mi',
        minInstances: 0,
        maxInstances: 2,
        ingress: 'public',
        computeDriver: 'cloud_run',
      }),
    ).rejects.toThrow('active structural change');
    await expect(f.service.createDatabase(f.dbId, { name: 'blocked_by_recovery' })).rejects.toMatchObject({ status: 409 });
  } finally {
    await harness.boss.offWork(STRUCTURAL_CHANGE_QUEUE);
  }
});

test('ordinary confirmChange rejects held cutover plans on both Standard and Protected environments', async () => {
  for (const tier of ['standard', 'protected'] as const) {
    const f = await setupCutoverEnv('held-bypass-' + tier, { protectionTier: tier });
    const { tofu } = f;
    const applySpy = vi.spyOn(tofu, 'applyEnvironment');
    await runStructuralWorker(harness.pool, harness.boss, tofu);
    try {
      const started = await f.service.rotatePassword(f.dbId, {
        name: 'app_user',
        password,
        secretId: 'db-password',
        ...(tier === 'protected' ? { confirmation: 'prod' } : {}),
        cutoverStrategy: 'managed_maintenance',
        maintenanceAcknowledged: true,
      });
      const heldChangeId = started.mutation.cutoverPlanChangeId!;
      await vi.waitFor(async () => {
        const { rows: [change] } = await harness.pool.query<{ status: string }>(
          'SELECT status FROM structural_changes WHERE id=$1',
          [heldChangeId],
        );
        expect(change?.status).toBe('awaiting_confirmation');
      }, { timeout: WAIT_TIME_MS });

      for (const actor of [operator, admin]) {
        await expect(
          managedResources(harness.pool, harness.boss, actor).confirmChange(heldChangeId,
            await approvalOf(managedResources(harness.pool, harness.boss, actor), heldChangeId, 'prod')),
        ).rejects.toThrow('held for a prepared database password cutover');
      }
      expect(applySpy).not.toHaveBeenCalled();
      const { rows: [stillHeld] } = await harness.pool.query<{ status: string }>(
        'SELECT status FROM structural_changes WHERE id=$1',
        [heldChangeId],
      );
      expect(stillHeld.status).toBe('awaiting_confirmation');
    } finally {
      await harness.boss.offWork(STRUCTURAL_CHANGE_QUEUE);
    }
  }
});

test('terminated applying job transitions to recovery_required without unlocking the environment', async () => {
  const f = await setupCutoverEnv('crashed-applying', { protectionTier: 'standard' });
  const resources = managedResources(harness.pool, harness.boss, org);
  const { change } = await resources.upsertService(f.env.id, {
    name: 'crashed-svc',
    port: 8080,
    cpuPreset: '1',
    memoryPreset: '512Mi',
    minInstances: 0,
    maxInstances: 2,
    ingress: 'public',
    computeDriver: 'cloud_run',
  });
  // Simulate a worker crash mid-apply: structural_changes is 'applying' and pg-boss job terminated.
  await harness.pool.query(
    `UPDATE structural_changes SET status = 'applying', plan_ref = 'plan-crashed-1' WHERE id = $1`,
    [change.id],
  );
  await harness.pool.query(
    `UPDATE pgboss.job SET state = 'failed' WHERE name = $1 AND data->>'changeId' = $2`,
    [STRUCTURAL_CHANGE_QUEUE, change.id],
  );

  // The worker's sweep records it; reads show changes as stored.
  await reconcileStuckChangesEverywhere(harness.pool);
  const listed = await resources.listChangesForEnvironment(f.env.id);
  const updated = listed.find(item => item.id === change.id);
  expect(updated).toMatchObject({
    status: 'recovery_required',
    recoveryReason: 'apply_job_terminated_without_receipt',
    completedAt: null,
  });

  // Environment stays locked for both structural changes and database admin mutations.
  await expect(
    resources.upsertService(f.env.id, {
      name: 'blocked-after-crash',
      port: 8080,
      cpuPreset: '1',
      memoryPreset: '512Mi',
      minInstances: 0,
      maxInstances: 2,
      ingress: 'public',
      computeDriver: 'cloud_run',
    }),
  ).rejects.toThrow('active structural change');
  await expect(f.service.createDatabase(f.dbId, { name: 'blocked_after_crash' })).rejects.toMatchObject({ status: 409 });
});

test('stale cancel does not mutate held plan and failed retry_rollout CAS does not queue an untracked rollout', async () => {
  const f = await setupCutoverEnv('atomic-cas', { protectionTier: 'protected' });
  const { tofu } = f;
  vi.spyOn(tofu, 'applyEnvironment').mockRejectedValueOnce(new Error('first rollout failed'));
  await runStructuralWorker(harness.pool, harness.boss, tofu);
  try {
    const started = await f.service.rotatePassword(f.dbId, {
      name: 'app_user',
      password,
      secretId: 'db-password',
      confirmation: 'prod',
      cutoverStrategy: 'managed_maintenance',
      maintenanceAcknowledged: true,
    });
    const heldChangeId = started.mutation.cutoverPlanChangeId!;
    await vi.waitFor(async () => {
      const { rows: [change] } = await harness.pool.query<{ status: string }>(
        'SELECT status FROM structural_changes WHERE id=$1',
        [heldChangeId],
      );
      expect(change?.status).toBe('awaiting_confirmation');
    }, { timeout: WAIT_TIME_MS });
    const awaiting = await f.service.reconcileMutation(f.dbId, started.mutation.id);

    // 1. Active lease blocks cancel atomically without mutating held structural change!
    await harness.pool.query(
      `UPDATE database_admin_mutations SET worker_lease_expires_at = clock_timestamp() + interval '2 minutes' WHERE id = $1`,
      [started.mutation.id],
    );
    await expect(
      f.service.reconcileMutation(f.dbId, started.mutation.id, { action: 'cancel' }),
    ).rejects.toMatchObject({ status: 409 });
    const { rows: [stillAwaiting] } = await harness.pool.query<{ status: string }>(
      'SELECT status FROM structural_changes WHERE id = $1',
      [heldChangeId],
    );
    expect(stillAwaiting.status).toBe('awaiting_confirmation');

    // Release lease, approve cutover, let first rollout fail -> enters CUTOVER_ROLLOUT_FAILED.
    await harness.pool.query(
      `UPDATE database_admin_mutations SET worker_lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`,
      [started.mutation.id],
    );
    await f.service.reconcileMutation(f.dbId, started.mutation.id, {
      action: 'confirm_cutover',
      confirmation: 'prod',
      planDigest: awaiting.cutoverPlanDigest,
    });
    await vi.waitFor(async () => {
      const rec = await f.service.reconcileMutation(f.dbId, started.mutation.id);
      expect(rec.recoveryCode).toBe('CUTOVER_ROLLOUT_FAILED');
    }, { timeout: WAIT_TIME_MS });

    // 2. Active lease blocks retry_rollout atomically: zero extra structural_changes or jobs committed!
    const beforeChanges = (await harness.pool.query('SELECT id FROM structural_changes WHERE environment_id = $1', [f.env.id])).rowCount;
    await harness.pool.query(
      `UPDATE database_admin_mutations SET worker_lease_expires_at = clock_timestamp() + interval '2 minutes' WHERE id = $1`,
      [started.mutation.id],
    );
    await expect(
      f.service.reconcileMutation(f.dbId, started.mutation.id, { action: 'retry_rollout' }),
    ).rejects.toMatchObject({ status: 409 });
    const afterChanges = (await harness.pool.query('SELECT id FROM structural_changes WHERE environment_id = $1', [f.env.id])).rowCount;
    expect(afterChanges).toBe(beforeChanges);
  } finally {
    await harness.boss.offWork(STRUCTURAL_CHANGE_QUEUE);
  }
});

test.each(['rejected', 'op-error'] as const)('definitive SQL %s terminates the held plan, restores secret spec, and unlocks the environment', async mode => {
  const f = await setupCutoverEnv('sql-fail-' + mode, { protectionTier: 'protected' });
  const { tofu } = f;
  await runStructuralWorker(harness.pool, harness.boss, tofu);
  try {
    const started = await f.service.rotatePassword(f.dbId, {
      name: 'app_user',
      password,
      secretId: 'db-password',
      confirmation: 'prod',
      cutoverStrategy: 'managed_maintenance',
      maintenanceAcknowledged: true,
    });
    const heldChangeId = started.mutation.cutoverPlanChangeId!;
    await vi.waitFor(async () => {
      const { rows: [change] } = await harness.pool.query<{ status: string }>(
        'SELECT status FROM structural_changes WHERE id=$1',
        [heldChangeId],
      );
      expect(change?.status).toBe('awaiting_confirmation');
    }, { timeout: WAIT_TIME_MS });
    const awaiting = await f.service.reconcileMutation(f.dbId, started.mutation.id);

    if (mode === 'rejected') {
      const { DatabaseAdminProviderError } = await import('../packages/core/src/database-admin');
      vi.spyOn(f.port, 'submitMutation').mockRejectedValueOnce(new DatabaseAdminProviderError(true));
    } else {
      vi.spyOn(f.port, 'getCloudSqlOperation').mockImplementationOnce(async handle => ({
        status: 'DONE',
        handle,
        errors: [{ code: 'CLOUD_SQL_ERROR', message: 'rejected' }],
      }));
    }

    const failed = await f.service.reconcileMutation(f.dbId, started.mutation.id, {
      action: 'confirm_cutover',
      confirmation: 'prod',
      planDigest: awaiting.cutoverPlanDigest,
    });
    expect(failed).toMatchObject({ status: 'failed', stage: 'complete', cleanupState: 'complete' });

    const { rows: [change] } = await harness.pool.query<{ status: string }>(
      'SELECT status FROM structural_changes WHERE id=$1',
      [heldChangeId],
    );
    expect(change.status).toBe('failed');

    const { rows: [secretRow] } = await harness.pool.query<{ spec: Record<string, unknown>; status: string }>(
      'SELECT spec, status FROM managed_resources WHERE id=$1',
      [f.secretResourceId],
    );
    expect(secretRow.status).toBe('healthy');
    expect(secretRow.spec.version).toBe('1');

    // Environment is unlocked for subsequent structural changes.
    await expect(
      managedResources(harness.pool, harness.boss, org).upsertService(f.env.id, {
        name: 'after-sql-fail',
        port: 8080,
        cpuPreset: '1',
        memoryPreset: '512Mi',
        minInstances: 0,
        maxInstances: 2,
        ingress: 'public',
        computeDriver: 'cloud_run',
      }),
    ).resolves.toMatchObject({ change: { status: 'planning' } });
  } finally {
    await harness.boss.offWork(STRUCTURAL_CHANGE_QUEUE);
  }
}, 20_000);

test('release_unsubmitted on an approved managed rotation cancels its held plan, restores secret spec, and unlocks the environment', async () => {
  const f = await setupCutoverEnv('release-managed-rot', { protectionTier: 'protected' });
  const { tofu } = f;
  await runStructuralWorker(harness.pool, harness.boss, tofu);
  try {
    const started = await f.service.rotatePassword(f.dbId, {
      name: 'app_user',
      password,
      secretId: 'db-password',
      confirmation: 'prod',
      cutoverStrategy: 'managed_maintenance',
      maintenanceAcknowledged: true,
    });
    const heldChangeId = started.mutation.cutoverPlanChangeId!;
    await vi.waitFor(async () => {
      const { rows: [change] } = await harness.pool.query<{ status: string }>(
        'SELECT status FROM structural_changes WHERE id=$1',
        [heldChangeId],
      );
      expect(change?.status).toBe('awaiting_confirmation');
    }, { timeout: WAIT_TIME_MS });
    const awaiting = await f.service.reconcileMutation(f.dbId, started.mutation.id);

    // Simulate network drop before Cloud SQL receives the request -> SQL_SUBMISSION_UNKNOWN.
    vi.spyOn(f.port, 'submitMutation').mockRejectedValueOnce(new Error('socket hang up before send'));
    const unknown = await f.service.reconcileMutation(f.dbId, started.mutation.id, {
      action: 'confirm_cutover',
      confirmation: 'prod',
      planDigest: awaiting.cutoverPlanDigest,
    });
    expect(unknown).toMatchObject({
      status: 'recovery_required',
      stage: 'submission_unknown',
      recoveryCode: 'SQL_SUBMISSION_UNKNOWN',
    });

    // Verified release_unsubmitted atomically cancels the held plan, restores secret spec, cleans staging, and unlocks environment.
    const released = await f.service.reconcileMutation(f.dbId, started.mutation.id, {
      action: 'release_unsubmitted',
      mutationConfirmation: started.mutation.id,
      confirmation: 'prod',
      evidenceRef: 'audit-query-rot-unsubmitted-1',
      explanation: 'Confirmed via Cloud Audit Logs that UPDATE_USER was never received by Cloud SQL.',
      auditCoverageVerified: true,
      executorStoppedVerified: true,
    });
    expect(released).toMatchObject({
      status: 'failed',
      stage: 'complete',
      failureReason: 'verified_unsubmitted',
      cleanupState: 'complete',
    });

    const { rows: [change] } = await harness.pool.query<{ status: string }>(
      'SELECT status FROM structural_changes WHERE id=$1',
      [heldChangeId],
    );
    expect(change.status).toBe('failed');

    const { rows: [secretRow] } = await harness.pool.query<{ spec: Record<string, unknown>; status: string }>(
      'SELECT spec, status FROM managed_resources WHERE id=$1',
      [f.secretResourceId],
    );
    expect(secretRow.status).toBe('healthy');
    expect(secretRow.spec.version).toBe('1');

    await expect(
      managedResources(harness.pool, harness.boss, org).upsertService(f.env.id, {
        name: 'after-unsubmitted-release',
        port: 8080,
        cpuPreset: '1',
        memoryPreset: '512Mi',
        minInstances: 0,
        maxInstances: 2,
        ingress: 'public',
        computeDriver: 'cloud_run',
      }),
    ).resolves.toMatchObject({ change: { status: 'planning' } });
    // Verified-unsubmitted rotation disables abandoned candidate version v2 while leaving v1 enabled.
    expect(f.port.isSecretVersionDisabled(f.projectId, 'db-password', '2')).toBe(true);
    expect(f.port.isSecretVersionDisabled(f.projectId, 'db-password', '1')).toBe(false);
  } finally {
    await harness.boss.offWork(STRUCTURAL_CHANGE_QUEUE);
  }
});

test('pre-SQL verification fails closed on disabled candidate secret, missing bundle, or missing verifier with zero SQL calls', async () => {
  for (const mode of ['disabled-secret', 'missing-bundle', 'missing-verifier'] as const) {
    const f = await setupCutoverEnv('h3-' + mode, { protectionTier: 'protected' });
    const { tofu } = f;
    const submitSpy = vi.spyOn(f.port, 'submitMutation');
    await runStructuralWorker(harness.pool, harness.boss, tofu);
    try {
      const started = await f.service.rotatePassword(f.dbId, {
        name: 'app_user',
        password,
        secretId: 'db-password',
        confirmation: 'prod',
        cutoverStrategy: 'managed_maintenance',
        maintenanceAcknowledged: true,
      });
      const heldChangeId = started.mutation.cutoverPlanChangeId!;
      await vi.waitFor(async () => {
        const { rows: [change] } = await harness.pool.query<{ status: string }>(
          'SELECT status FROM structural_changes WHERE id=$1',
          [heldChangeId],
        );
        expect(change?.status).toBe('awaiting_confirmation');
      }, { timeout: WAIT_TIME_MS });
      const awaiting = await f.service.reconcileMutation(f.dbId, started.mutation.id);

      if (mode === 'disabled-secret') {
        f.port.disableSecretVersion(f.projectId, 'db-password', '2');
      } else if (mode === 'missing-bundle') {
        tofu.invalidatePlanBundle(heldChangeId);
      }

      const activeService = mode === 'missing-verifier'
        ? databaseAdministration(harness.pool, admin, f.port, harness.boss)
        : f.service;
      const result = await activeService.reconcileMutation(f.dbId, started.mutation.id, {
        action: 'confirm_cutover',
        confirmation: 'prod',
        planDigest: awaiting.cutoverPlanDigest!,
      });
      expect(submitSpy).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        status: 'recovery_required',
        stage: 'awaiting_cutover_approval',
        recoveryCode: 'CUTOVER_APPROVAL_REQUIRED',
      });
      expect(result.cutoverApprovedBy).toBeUndefined();
      // Can still cancel safely after pre-SQL verification failure, disabling v2 cleanly.
      const cancelled = await activeService.reconcileMutation(f.dbId, started.mutation.id, { action: 'cancel' });
      expect(cancelled).toMatchObject({ status: 'failed', cleanupState: 'complete' });
      expect(f.port.isSecretVersionDisabled(f.projectId, 'db-password', '2')).toBe(true);
      expect(f.port.isSecretVersionDisabled(f.projectId, 'db-password', '1')).toBe(false);
    } finally {
      await harness.boss.offWork(STRUCTURAL_CHANGE_QUEUE);
    }
  }
});

test('abandoned destination disable retries cleanly preserving terminal status, and never disables on submission_unknown or rollout failure', async () => {
  const f = await setupCutoverEnv('m3-cleanup-retry', { protectionTier: 'protected' });
  const disableSpy = vi.spyOn(f.port, 'disableDestinationSecretVersion')
    .mockRejectedValueOnce(new Error('transient disable error'));
  const prepared = await f.service.rotatePassword(f.dbId, {
    name: 'app_user',
    password,
    secretId: 'db-password',
    confirmation: 'prod',
    cutoverStrategy: 'manual_maintenance',
    maintenanceAcknowledged: true,
  });
  const cancelled = await f.service.reconcileMutation(f.dbId, prepared.mutation.id, { action: 'cancel' });
  expect(cancelled).toMatchObject({ status: 'failed', stage: 'complete', cleanupState: 'failed' });
  const completedAt = cancelled.completedAt;
  expect(completedAt).toBeTruthy();
  expect(disableSpy).toHaveBeenCalledOnce();

  // Retry cleanup succeeds and preserves terminal status & completedAt.
  const retried = await f.service.reconcileMutation(f.dbId, prepared.mutation.id);
  expect(retried).toMatchObject({ status: 'failed', stage: 'complete', cleanupState: 'complete', completedAt });
  expect(f.port.isSecretVersionDisabled(f.projectId, 'db-password', '2')).toBe(true);
  expect(f.port.isSecretVersionDisabled(f.projectId, 'db-password', '1')).toBe(false);

  // Submission unknown NEVER disables destination version v3!
  const f2 = await setupCutoverEnv('m3-no-disable-unk', { protectionTier: 'protected' });
  const disableSpy2 = vi.spyOn(f2.port, 'disableDestinationSecretVersion');
  const prep2 = await f2.service.rotatePassword(f2.dbId, {
    name: 'app_user',
    password,
    secretId: 'db-password',
    confirmation: 'prod',
    cutoverStrategy: 'manual_maintenance',
    maintenanceAcknowledged: true,
  });
  vi.spyOn(f2.port, 'submitMutation').mockRejectedValueOnce(new Error('ambiguous timeout'));
  const unk = await f2.service.reconcileMutation(f2.dbId, prep2.mutation.id, {
    action: 'confirm_cutover',
    confirmation: 'prod',
    planDigest: prep2.mutation.cutoverPlanDigest!,
  });
  expect(unk.recoveryCode).toBe('SQL_SUBMISSION_UNKNOWN');
  expect(disableSpy2).not.toHaveBeenCalled();
  expect(f2.port.isSecretVersionDisabled(f2.projectId, 'db-password', '2')).toBe(false);
  // Two whole rotations (each with its cutover preparation) and two recoveries, like the file's other multi-rotation tests.
});

test('integrated: structural recovery_required -> abandon_for_replan -> retry_rollout succeeds with SQL called ONCE', async () => {
  const f = await setupCutoverEnv('h2-e2e-abandon-retry', { protectionTier: 'protected' });
  const submitSpy = vi.spyOn(f.port, 'submitMutation');
  const applySpy = vi.spyOn(f.tofu, 'applyEnvironment');
  let capturedPlanRef: string | undefined;
  applySpy.mockImplementationOnce(async (_env, planRef) => {
    capturedPlanRef = planRef;
    throw new StructuralApplyOutcomeUnknownError('Worker crashed mid-apply before state verification.', 'apply_outcome_unknown', planRef);
  });

  await runStructuralWorker(harness.pool, harness.boss, f.tofu);
  try {
    const started = await f.service.rotatePassword(f.dbId, {
      name: 'app_user',
      password,
      secretId: 'db-password',
      confirmation: 'prod',
      cutoverStrategy: 'managed_maintenance',
      maintenanceAcknowledged: true,
    });
    await vi.waitFor(async () => {
      const m = await f.service.reconcileMutation(f.dbId, started.mutation.id);
      expect(m.stage).toBe('awaiting_cutover_approval');
    }, { timeout: WAIT_TIME_MS, interval: 100 });
    const awaiting = await f.service.reconcileMutation(f.dbId, started.mutation.id);

    // Approve cutover -> SQL runs ONCE, pre-approved rollout crashes into recovery_required.
    await f.service.reconcileMutation(f.dbId, started.mutation.id, {
      action: 'confirm_cutover',
      confirmation: 'prod',
      planDigest: awaiting.cutoverPlanDigest!,
    });
    expect(submitSpy).toHaveBeenCalledOnce();

    let stuckChangeId = '';
    await vi.waitFor(async () => {
      const m = await f.service.reconcileMutation(f.dbId, started.mutation.id);
      expect(m.status).toBe('recovery_required');
      expect(m.recoveryCode).toBe('CUTOVER_ROLLOUT_FAILED');
      expect(m.rolloutChangeId).toBeTruthy();
      stuckChangeId = m.rolloutChangeId!;
      const change = await managedResources(harness.pool, harness.boss, admin).getChange(stuckChangeId);
      expect(change.status).toBe('recovery_required');
    }, { timeout: WAIT_TIME_MS, interval: 100 });

    // Configure FakeOpenTofu recovery outcome for abandon_for_replan and reconcile.
    expect(capturedPlanRef).toBeTruthy();
    f.tofu.setRecoveryOutcome(capturedPlanRef!, {
      outcome: 'abandoned',
      state: { generation: '100', serial: 4, lineage: 'lineage-1' },
    });
    const accepted = await managedResources(harness.pool, harness.boss, admin).reconcileChange(stuckChangeId, {
      action: 'abandon_for_replan',
      evidenceRef: 'gcs://state-bucket/lock-check-01',
      explanation: 'Verified no backend lock and inspected state serial 4; retiring interrupted plan for clean replan.',
      backendLockConfirmedFree: true,
      acceptsReplanResponsibility: true,
      confirmationText: 'prod',
    });
    expect(accepted.recoveryAction).toBe('abandon_for_replan');

    await vi.waitFor(async () => {
      const change = await managedResources(harness.pool, harness.boss, admin).getChange(stuckChangeId);
      expect(change.status).toBe('failed');
    }, { timeout: WAIT_TIME_MS, interval: 100 });

    // Now retry_rollout creates a replacement rollout requiring Protected confirmation, WITHOUT repeating SQL.
    const retried = await f.service.reconcileMutation(f.dbId, started.mutation.id, { action: 'retry_rollout' });
    expect(retried.rolloutChangeId).toBeTruthy();
    expect(retried.rolloutChangeId).not.toBe(stuckChangeId);

    await vi.waitFor(async () => {
      const m = await f.service.reconcileMutation(f.dbId, started.mutation.id);
      expect(m.secretRollout).toBe('awaiting_confirmation');
      const change = await managedResources(harness.pool, harness.boss, admin).getChange(retried.rolloutChangeId!);
      expect(change.status).toBe('awaiting_confirmation');
    }, { timeout: WAIT_TIME_MS, interval: 100 });
    expect(applySpy).toHaveBeenCalledTimes(1);

    { const store = managedResources(harness.pool, harness.boss, admin); await store.confirmChange(retried.rolloutChangeId!, await approvalOf(store, retried.rolloutChangeId!, 'prod')); }

    await vi.waitFor(async () => {
      const m = await f.service.reconcileMutation(f.dbId, started.mutation.id);
      expect(m).toMatchObject({ status: 'succeeded', rolloutChangeStatus: 'succeeded', cleanupState: 'complete' });
    }, { timeout: WAIT_TIME_MS, interval: 100 });

    expect(submitSpy).toHaveBeenCalledOnce();
    expect(f.port.isSecretVersionDisabled(f.projectId, 'db-password', '2')).toBe(false);
  } finally {
    await harness.boss.offWork(STRUCTURAL_CHANGE_QUEUE);
  }
});

test('integrated: structural recovery_required -> reverify_and_resume wakes linked cutover to succeeded without replaying SQL or apply', async () => {
  const f = await setupCutoverEnv('h2-e2e-resume-wake', { protectionTier: 'protected' });
  const submitSpy = vi.spyOn(f.port, 'submitMutation');
  const applySpy = vi.spyOn(f.tofu, 'applyEnvironment');
  let capturedPlanRef: string | undefined;
  applySpy.mockImplementationOnce(async (_env, planRef) => {
    capturedPlanRef = planRef;
    throw new StructuralApplyOutcomeUnknownError('Worker crashed after backend state write.', 'apply_outcome_unknown', planRef);
  });

  await runStructuralWorker(harness.pool, harness.boss, f.tofu);
  try {
    const started = await f.service.rotatePassword(f.dbId, {
      name: 'app_user',
      password,
      secretId: 'db-password',
      confirmation: 'prod',
      cutoverStrategy: 'managed_maintenance',
      maintenanceAcknowledged: true,
    });
    await vi.waitFor(async () => {
      const m = await f.service.reconcileMutation(f.dbId, started.mutation.id);
      expect(m.stage).toBe('awaiting_cutover_approval');
    }, { timeout: WAIT_TIME_MS, interval: 100 });
    const awaiting = await f.service.reconcileMutation(f.dbId, started.mutation.id);

    await f.service.reconcileMutation(f.dbId, started.mutation.id, {
      action: 'confirm_cutover',
      confirmation: 'prod',
      planDigest: awaiting.cutoverPlanDigest!,
    });
    expect(submitSpy).toHaveBeenCalledOnce();

    let stuckChangeId = '';
    await vi.waitFor(async () => {
      const m = await f.service.reconcileMutation(f.dbId, started.mutation.id);
      expect(m.status).toBe('recovery_required');
      expect(m.recoveryCode).toBe('CUTOVER_ROLLOUT_FAILED');
      stuckChangeId = m.rolloutChangeId!;
      const change = await managedResources(harness.pool, harness.boss, admin).getChange(stuckChangeId);
      expect(change.status).toBe('recovery_required');
    }, { timeout: WAIT_TIME_MS, interval: 100 });

    f.tofu.setRecoveryOutcome(capturedPlanRef!, {
      outcome: 'resumed',
      nativeName: 'db-password',
      state: { generation: '101', serial: 5, lineage: 'lineage-1' },
    });
    await managedResources(harness.pool, harness.boss, admin).reconcileChange(stuckChangeId, {
      action: 'reverify_and_resume',
      confirmationText: 'prod',
    });

    await vi.waitFor(async () => {
      const change = await managedResources(harness.pool, harness.boss, admin).getChange(stuckChangeId);
      expect(change.status).toBe('succeeded');
    }, { timeout: WAIT_TIME_MS, interval: 100 });

    // Trigger database admin reconciliation worker sweep — wakes the resumed cutover to succeeded.
    await reconcileDatabaseAdminMutations(harness.pool, f.port, harness.boss, {
      verifyPlanBundle: f.tofu.verifyPlanBundle.bind(f.tofu),
    });
    const finalMutation = await f.service.reconcileMutation(f.dbId, started.mutation.id);
    expect(finalMutation).toMatchObject({ status: 'succeeded', rolloutChangeStatus: 'succeeded', cleanupState: 'complete' });
    expect(submitSpy).toHaveBeenCalledOnce();
    expect(applySpy).toHaveBeenCalledOnce();
  } finally {
    await harness.boss.offWork(STRUCTURAL_CHANGE_QUEUE);
  }
});

test('destination cleanup respects provenance, active references, deferred reservation, and adoption clears stale cleanup', async () => {
  // 1. Adopted existing version (same bytes as pre-existing pinned v1) is NEVER disabled on cancel or SQL failure!
  const f1 = await setupCutoverEnv('h1-adopted-active', { protectionTier: 'protected' });
  f1.port.seedSecretVersion(f1.projectId, 'db-password', '1', password);
  vi.spyOn(f1.port, 'publishDestinationPassword').mockRejectedValueOnce(new Error('network lost after write'));
  const disableSpy1 = vi.spyOn(f1.port, 'disableDestinationSecretVersion');
  const ambig = await f1.service.rotatePassword(f1.dbId, {
    name: 'app_user',
    password,
    secretId: 'db-password',
    confirmation: 'prod',
    cutoverStrategy: 'manual_maintenance',
    maintenanceAcknowledged: true,
  });
  expect(ambig.mutation.recoveryCode).toBe('SECRET_PUBLICATION_AMBIGUOUS');
  // Seed a stale cleanup decision to prove adoption clears it!
  await harness.pool.query(
    `UPDATE database_admin_mutations SET recovery_evidence=jsonb_build_object('destinationCandidateCleanup', jsonb_build_object('eligible', true, 'secretId', 'db-password', 'secretVersion', '1', 'reason', 'cancelled_before_sql')) WHERE id=$1`,
    [ambig.mutation.id],
  );
  const adopted = await f1.service.reconcileMutation(f1.dbId, ambig.mutation.id, {
    action: 'adopt_destination_version',
    secretVersion: '1',
  });
  expect(adopted.recoveryCode).toBe('CUTOVER_APPROVAL_REQUIRED');
  const { rows: [afterAdoptRow] } = await harness.pool.query(
    'SELECT metadata, recovery_evidence FROM database_admin_mutations WHERE id=$1',
    [ambig.mutation.id],
  );
  expect(afterAdoptRow.metadata?.destinationVersionProvenance).toMatchObject({
    kind: 'adopted_existing',
    mutationId: ambig.mutation.id,
    secretId: 'db-password',
    secretVersion: '1',
  });
  expect(afterAdoptRow.recovery_evidence?.destinationCandidateCleanup).toBeUndefined();

  const cancelledAdopted = await f1.service.reconcileMutation(f1.dbId, ambig.mutation.id, { action: 'cancel' });
  expect(cancelledAdopted).toMatchObject({ status: 'failed', cleanupState: 'complete' });
  expect(disableSpy1).not.toHaveBeenCalled();
  expect(f1.port.isSecretVersionDisabled(f1.projectId, 'db-password', '1')).toBe(false);
  const { rows: [cancelledRow] } = await harness.pool.query(
    'SELECT recovery_evidence, reservation_released_at FROM database_admin_mutations WHERE id=$1',
    [ambig.mutation.id],
  );
  expect(cancelledRow.recovery_evidence?.destinationCandidateCleanup).toMatchObject({
    eligible: false,
    status: 'retained',
    retainedReason: 'adopted_existing',
    completed: true,
  });
  expect(cancelledRow.reservation_released_at).toBeInstanceOf(Date);

  // 2. Unknown/legacy provenance candidate is conservatively retained (never disabled).
  const f2 = await setupCutoverEnv('h1-unknown-prov', { protectionTier: 'protected' });
  const disableSpy2 = vi.spyOn(f2.port, 'disableDestinationSecretVersion');
  const prep2 = await f2.service.rotatePassword(f2.dbId, {
    name: 'app_user',
    password,
    secretId: 'db-password',
    confirmation: 'prod',
    cutoverStrategy: 'manual_maintenance',
    maintenanceAcknowledged: true,
  });
  await harness.pool.query(
    `UPDATE database_admin_mutations SET metadata = COALESCE(metadata, '{}'::jsonb) - 'destinationVersionProvenance' WHERE id=$1`,
    [prep2.mutation.id],
  );
  await f2.service.reconcileMutation(f2.dbId, prep2.mutation.id, { action: 'cancel' });
  expect(disableSpy2).not.toHaveBeenCalled();
  expect(f2.port.isSecretVersionDisabled(f2.projectId, 'db-password', '2')).toBe(false);

  // 3. Active reference (numeric, latest, unpinned, applied/desired even on failed resource) blocks disabling!
  for (const [label, workloadSpec] of [
    ['numeric', { name: 'ref-svc', secrets: [{ secretId: 'db-password', version: '2' }] }],
    ['latest', { name: 'ref-svc', secrets: [{ secretId: 'db-password', version: 'latest' }] }],
    ['unpinned', { name: 'ref-svc', secrets: [{ secretId: 'db-password' }] }],
  ] as const) {
    const fx = await setupCutoverEnv(`h1-ref-${label}`, { protectionTier: 'protected' });
    const disableSpy = vi.spyOn(fx.port, 'disableDestinationSecretVersion');
    const prep = await fx.service.rotatePassword(fx.dbId, {
      name: 'app_user',
      password,
      secretId: 'db-password',
      confirmation: 'prod',
      cutoverStrategy: 'manual_maintenance',
      maintenanceAcknowledged: true,
    });
    // Insert a FAILED service whose applied_spec references the candidate / latest / unpinned secret!
    await harness.pool.query(
      `INSERT INTO managed_resources (organization_id, environment_id, id, resource_type, name, spec, applied_spec, status)
       VALUES ($1,$2,$3,'service','ref-svc',$4::jsonb,$4::jsonb,'failed')`,
      [org, fx.env.id, randomUUID(), JSON.stringify(workloadSpec)],
    );
    const cancelled = await fx.service.reconcileMutation(fx.dbId, prep.mutation.id, { action: 'cancel' });
    expect(cancelled.cleanupState, label).toBe('complete');
    expect(disableSpy, label).not.toHaveBeenCalled();
    expect(fx.port.isSecretVersionDisabled(fx.projectId, 'db-password', '2'), label).toBe(false);
  }

  // 4. Deferred reservation during failed cleanup retry AND reference appearing between scheduling & execution blocks disable!
  const f4 = await setupCutoverEnv('h1-defer-and-race', { protectionTier: 'protected' });
  const disableSpy4 = vi.spyOn(f4.port, 'disableDestinationSecretVersion')
    .mockRejectedValueOnce(new Error('transient disable outage'));
  const prep4 = await f4.service.rotatePassword(f4.dbId, {
    name: 'app_user',
    password,
    secretId: 'db-password',
    confirmation: 'prod',
    cutoverStrategy: 'manual_maintenance',
    maintenanceAcknowledged: true,
  });
  const failedCancel = await f4.service.reconcileMutation(f4.dbId, prep4.mutation.id, { action: 'cancel' });
  expect(failedCancel).toMatchObject({ status: 'failed', cleanupState: 'failed' });
  // Reservation MUST remain held while eligible destination cleanup is still pending!
  const { rows: [heldRow] } = await harness.pool.query(
    'SELECT reservation_released_at FROM database_admin_mutations WHERE id=$1',
    [prep4.mutation.id],
  );
  expect(heldRow.reservation_released_at).toBeNull();
  await expect(f4.service.createDatabase(f4.dbId, { name: 'blocked_during_cleanup' })).rejects.toMatchObject({ status: 409 });

  // Now a reference to version 2 appears before retry runs -> retry MUST retain without calling disable, and release reservation!
  await harness.pool.query(
    `INSERT INTO managed_resources (organization_id, environment_id, id, resource_type, name, spec, applied_spec, status)
     VALUES ($1,$2,$3,'job','late-consumer','{"name":"late-consumer","secrets":[{"secretId":"db-password","version":"2"}]}',NULL,'pending')`,
    [org, f4.env.id, randomUUID()],
  );
  const retriedClean = await f4.service.reconcileMutation(f4.dbId, prep4.mutation.id);
  expect(retriedClean).toMatchObject({ status: 'failed', cleanupState: 'complete' });
  expect(disableSpy4).toHaveBeenCalledTimes(1); // Only the first failed attempt; NOT called on retry!
  expect(f4.port.isSecretVersionDisabled(f4.projectId, 'db-password', '2')).toBe(false);
  const { rows: [releasedRow] } = await harness.pool.query(
    'SELECT reservation_released_at, recovery_evidence FROM database_admin_mutations WHERE id=$1',
    [prep4.mutation.id],
  );
  expect(releasedRow.reservation_released_at).toBeInstanceOf(Date);
  expect(releasedRow.recovery_evidence?.destinationCandidateCleanup).toMatchObject({
    status: 'retained',
    retainedReason: 'active_reference',
    completed: true,
  });
});

test('retry_rollout auto-applies on Standard, blocks with zero new jobs on disabled candidate, payload mismatch, or unreadable staging', async () => {
  // 1. Standard environment retry_rollout auto-applies cleanly without manual structural confirmation.
  const fStd = await setupCutoverEnv('m1-retry-standard', { protectionTier: 'standard' });
  const applySpy = vi.spyOn(fStd.tofu, 'applyEnvironment').mockRejectedValueOnce(new Error('transient apply fail'));
  const submitSpy = vi.spyOn(fStd.port, 'submitMutation');
  await runStructuralWorker(harness.pool, harness.boss, fStd.tofu);
  try {
    const started = await fStd.service.rotatePassword(fStd.dbId, {
      name: 'app_user',
      password,
      secretId: 'db-password',
      cutoverStrategy: 'managed_maintenance',
      maintenanceAcknowledged: true,
    });
    await vi.waitFor(async () => {
      const m = await fStd.service.reconcileMutation(fStd.dbId, started.mutation.id);
      expect(m.stage).toBe('awaiting_cutover_approval');
    }, { timeout: WAIT_TIME_MS, interval: 100 });
    const awaiting = await fStd.service.reconcileMutation(fStd.dbId, started.mutation.id);
    await fStd.service.reconcileMutation(fStd.dbId, started.mutation.id, {
      action: 'confirm_cutover',
      planDigest: awaiting.cutoverPlanDigest!,
    });
    await vi.waitFor(async () => {
      const m = await fStd.service.reconcileMutation(fStd.dbId, started.mutation.id);
      expect(m.recoveryCode).toBe('CUTOVER_ROLLOUT_FAILED');
    }, { timeout: WAIT_TIME_MS, interval: 100 });

    // Verify failure modes block retry_rollout with ZERO new structural changes queued!
    const countChanges = async () => Number((await harness.pool.query('SELECT count(*) FROM structural_changes WHERE environment_id=$1', [fStd.env.id])).rows[0].count);
    const beforeCount = await countChanges();

    // (a) Unreadable staging blocks retry.
    vi.spyOn(fStd.port, 'readStagedPassword').mockRejectedValueOnce(new Error('staging read error'));
    await expect(fStd.service.reconcileMutation(fStd.dbId, started.mutation.id, { action: 'retry_rollout' })).rejects.toMatchObject({ status: 409 });
    expect(await countChanges()).toBe(beforeCount);

    // (b) Payload mismatch blocks retry.
    fStd.port.seedSecretVersion(fStd.projectId, 'db-password', '2', 'Wrong-Payload-999!');
    await expect(fStd.service.reconcileMutation(fStd.dbId, started.mutation.id, { action: 'retry_rollout' })).rejects.toMatchObject({ status: 409 });
    expect(await countChanges()).toBe(beforeCount);
    fStd.port.seedSecretVersion(fStd.projectId, 'db-password', '2', password);

    // (c) Disabled candidate blocks retry.
    fStd.port.disableSecretVersion(fStd.projectId, 'db-password', '2');
    await expect(fStd.service.reconcileMutation(fStd.dbId, started.mutation.id, { action: 'retry_rollout' })).rejects.toMatchObject({ status: 409 });
    expect(await countChanges()).toBe(beforeCount);

    // Re-enable by publishing matching v2 state in fake (clear disabled set via fresh secret version match).
    const disabledSet = (fStd.port as unknown as { disabledSecretVersions: Set<string> }).disabledSecretVersions;
    disabledSet.delete(`${fStd.projectId}/db-password/2`);

    // Now Standard retry_rollout succeeds automatically without manual confirmation or repeated SQL!
    await fStd.service.reconcileMutation(fStd.dbId, started.mutation.id, { action: 'retry_rollout' });
    await vi.waitFor(async () => {
      const m = await fStd.service.reconcileMutation(fStd.dbId, started.mutation.id);
      expect(m).toMatchObject({ status: 'succeeded', rolloutChangeStatus: 'succeeded', cleanupState: 'complete' });
    }, { timeout: WAIT_TIME_MS, interval: 100 });
    expect(submitSpy).toHaveBeenCalledOnce();
    expect(applySpy).toHaveBeenCalledTimes(2);
  } finally {
    await harness.boss.offWork(STRUCTURAL_CHANGE_QUEUE);
  }
});

test('pre-SQL planning failures disable owned unused candidate versions and retain adopted versions with zero SQL calls', async () => {
  // 1. Failed structural plan during prepareRotationCutover disables owned candidate v2 with zero SQL calls.
  const fFail = await setupCutoverEnv('m2-plan-fail-owned', { protectionTier: 'protected' });
  const submitSpy = vi.spyOn(fFail.port, 'submitMutation');
  vi.spyOn(fFail.tofu, 'planEnvironment').mockRejectedValueOnce(new Error('OpenTofu plan failed'));
  await runStructuralWorker(harness.pool, harness.boss, fFail.tofu);
  try {
    const started = await fFail.service.rotatePassword(fFail.dbId, {
      name: 'app_user',
      password,
      secretId: 'db-password',
      confirmation: 'prod',
      cutoverStrategy: 'managed_maintenance',
      maintenanceAcknowledged: true,
    });
    await vi.waitFor(async () => {
      const m = await fFail.service.reconcileMutation(fFail.dbId, started.mutation.id);
      expect(m).toMatchObject({ status: 'failed', cleanupState: 'complete' });
    }, { timeout: WAIT_TIME_MS, interval: 100 });
    expect(submitSpy).not.toHaveBeenCalled();
    expect(fFail.port.isSecretVersionDisabled(fFail.projectId, 'db-password', '2')).toBe(true);
    expect(fFail.port.isSecretVersionDisabled(fFail.projectId, 'db-password', '1')).toBe(false);
  } finally {
    await harness.boss.offWork(STRUCTURAL_CHANGE_QUEUE);
  }

  // 2. Same pre-SQL planning failure on an ADOPTED existing version retains it (NEVER disables!).
  const fAdopt = await setupCutoverEnv('m2-plan-fail-adopted', { protectionTier: 'protected' });
  fAdopt.port.seedSecretVersion(fAdopt.projectId, 'db-password', '1', password);
  vi.spyOn(fAdopt.port, 'publishDestinationPassword').mockRejectedValueOnce(new Error('lost publish response'));
  vi.spyOn(fAdopt.tofu, 'planEnvironment').mockRejectedValueOnce(new Error('OpenTofu plan failed'));
  const disableSpy = vi.spyOn(fAdopt.port, 'disableDestinationSecretVersion');
  await runStructuralWorker(harness.pool, harness.boss, fAdopt.tofu);
  try {
    const ambig = await fAdopt.service.rotatePassword(fAdopt.dbId, {
      name: 'app_user',
      password,
      secretId: 'db-password',
      confirmation: 'prod',
      cutoverStrategy: 'managed_maintenance',
      maintenanceAcknowledged: true,
    });
    expect(ambig.mutation.recoveryCode).toBe('SECRET_PUBLICATION_AMBIGUOUS');
    await fAdopt.service.reconcileMutation(fAdopt.dbId, ambig.mutation.id, {
      action: 'adopt_destination_version',
      secretVersion: '1',
    });
    await vi.waitFor(async () => {
      const m = await fAdopt.service.reconcileMutation(fAdopt.dbId, ambig.mutation.id);
      expect(m).toMatchObject({ status: 'failed', cleanupState: 'complete' });
    }, { timeout: WAIT_TIME_MS, interval: 100 });
    expect(disableSpy).not.toHaveBeenCalled();
    expect(fAdopt.port.isSecretVersionDisabled(fAdopt.projectId, 'db-password', '1')).toBe(false);
  } finally {
    await harness.boss.offWork(STRUCTURAL_CHANGE_QUEUE);
  }

  // 3. The remaining exits: missing queue (boss=undefined), upsert failure (no applied secret), and invalid approval state (unpinned consumer drift).
  const fNoBoss = await setupCutoverEnv('m2-missing-queue', { protectionTier: 'protected' });
  const svcWithBoss = fNoBoss.service;
  const svcNoBoss = databaseAdministration(harness.pool, admin, fNoBoss.port, undefined, {
    verifyPlanBundle: fNoBoss.tofu.verifyPlanBundle.bind(fNoBoss.tofu),
  });
  // Admit with boss (staging + publish succeeds if we interrupt before plan, then reconcile without boss).
  vi.spyOn(fNoBoss.port, 'publishDestinationPassword').mockImplementationOnce(async (t, sid, pwd, conf) => {
    const res = await FakeDatabaseAdminAdapter.prototype.publishDestinationPassword.call(fNoBoss.port, t, sid, pwd, conf);
    // Simulate crash right after publish by inserting recovery row manually on next step: actually simpler — run manual? No, simulate stage='secret_published' directly!
    return res;
  });
  // Even cleaner: run a normal rotation where plan is interrupted at preparing_cutover, then test invalid approval state & missing boss.
  await runStructuralWorker(harness.pool, harness.boss, fNoBoss.tofu);
  try {
    // (a) Invalid approval state (secret loses numeric version before planState check -> validForApproval=false).
    const started = await svcWithBoss.rotatePassword(fNoBoss.dbId, {
      name: 'app_user',
      password,
      secretId: 'db-password',
      confirmation: 'prod',
      cutoverStrategy: 'managed_maintenance',
      maintenanceAcknowledged: true,
    });
    // Mutate consumer to pin 'latest' while plan is planning -> validForApproval becomes false!
    await harness.pool.query(
      `INSERT INTO managed_resources (organization_id, environment_id, id, resource_type, name, spec, applied_spec, status)
       VALUES ($1,$2,$3,'service','drift-latest','{"name":"drift-latest","secrets":[{"secretId":"db-password","version":"latest"}]}','{"name":"drift-latest","secrets":[{"secretId":"db-password","version":"latest"}]}','healthy')`,
      [org, fNoBoss.env.id, randomUUID()],
    );
    await vi.waitFor(async () => {
      const m = await svcNoBoss.reconcileMutation(fNoBoss.dbId, started.mutation.id);
      expect(m).toMatchObject({ status: 'failed', cleanupState: 'complete' });
    }, { timeout: WAIT_TIME_MS, interval: 100 });
    // Because 'drift-latest' pins 'latest', the cleanup conservatively retains v2 (must NOT disable while a consumer uses latest!).
    expect(fNoBoss.port.isSecretVersionDisabled(fNoBoss.projectId, 'db-password', '2')).toBe(false);
    const { rows: [latestRow] } = await harness.pool.query(
      'SELECT recovery_evidence FROM database_admin_mutations WHERE id=$1',
      [started.mutation.id],
    );
    expect(latestRow.recovery_evidence?.destinationCandidateCleanup).toMatchObject({
      reason: 'cutover_plan_failed',
      status: 'retained',
      retainedReason: 'active_reference',
    });
  } finally {
    await harness.boss.offWork(STRUCTURAL_CHANGE_QUEUE);
  }

  // (b) Missing queue on resume at stage='secret_published' disables owned unused candidate cleanly!
  const fNoQueue = await setupCutoverEnv('m2-no-boss-resume', { protectionTier: 'protected' });
  const prepQ = await fNoQueue.service.rotatePassword(fNoQueue.dbId, {
    name: 'app_user',
    password,
    secretId: 'db-password',
    confirmation: 'prod',
    cutoverStrategy: 'manual_maintenance',
    maintenanceAcknowledged: true,
  });
  await harness.pool.query(
    `UPDATE database_admin_mutations SET status='running', stage='secret_published', cutover_strategy='managed_maintenance', recovery_code=NULL, reconcile_after=NULL WHERE id=$1`,
    [prepQ.mutation.id],
  );
  const resNoBoss = await databaseAdministration(harness.pool, admin, fNoQueue.port, undefined).reconcileMutation(
    fNoQueue.dbId,
    prepQ.mutation.id,
  );
  expect(resNoBoss).toMatchObject({ status: 'failed', cleanupState: 'complete' });
  expect(fNoQueue.port.isSecretVersionDisabled(fNoQueue.projectId, 'db-password', '2')).toBe(true);

  // 4. Edge cases: legacy released-reservation cleanup & reference-check DB failure both retain without disabling (and still clean staging!).
  const fLegacy = await setupCutoverEnv('h1-legacy-released', { protectionTier: 'protected' });
  const disableSpyLegacy = vi.spyOn(fLegacy.port, 'disableDestinationSecretVersion');
  const prepL = await fLegacy.service.rotatePassword(fLegacy.dbId, {
    name: 'app_user',
    password,
    secretId: 'db-password',
    confirmation: 'prod',
    cutoverStrategy: 'manual_maintenance',
    maintenanceAcknowledged: true,
  });
  await harness.pool.query(
    `UPDATE database_admin_mutations
     SET status='failed', stage='complete', recovery_code=NULL, completed_at=clock_timestamp(),
         reservation_released_at=clock_timestamp(), cleanup_state='pending', reconcile_after=NULL,
         recovery_evidence=jsonb_build_object('destinationCandidateCleanup', jsonb_build_object('eligible', true, 'secretId', 'db-password', 'secretVersion', '2', 'reason', 'cancelled_before_sql', 'status', 'pending', 'completed', false))
     WHERE id=$1`,
    [prepL.mutation.id],
  );
  const legacyCleaned = await fLegacy.service.reconcileMutation(fLegacy.dbId, prepL.mutation.id);
  expect(legacyCleaned).toMatchObject({ status: 'failed', cleanupState: 'complete' });
  expect(disableSpyLegacy).not.toHaveBeenCalled();
  expect(fLegacy.port.isSecretVersionDisabled(fLegacy.projectId, 'db-password', '2')).toBe(false);
  const { rows: [legRow] } = await harness.pool.query('SELECT recovery_evidence FROM database_admin_mutations WHERE id=$1', [prepL.mutation.id]);
  expect(legRow.recovery_evidence?.destinationCandidateCleanup).toMatchObject({
    status: 'retained',
    retainedReason: 'reservation_already_released',
  });

  // Reference check failure during cleanup retains without disabling AND still cleans staging secret!
  const fRefErr = await setupCutoverEnv('h1-ref-check-err', { protectionTier: 'protected' });
  const disableSpyRefErr = vi.spyOn(fRefErr.port, 'disableDestinationSecretVersion');
  const stageCleanSpy = vi.spyOn(fRefErr.port, 'cleanupStagingSecret');
  const prepRE = await fRefErr.service.rotatePassword(fRefErr.dbId, {
    name: 'app_user',
    password,
    secretId: 'db-password',
    confirmation: 'prod',
    cutoverStrategy: 'manual_maintenance',
    maintenanceAcknowledged: true,
  });
  const probeClient = await harness.pool.connect();
  const clientProto = Object.getPrototypeOf(probeClient) as { query: (...args: unknown[]) => unknown };
  probeClient.release();
  const origProtoQuery = clientProto.query;
  const querySpy = vi.spyOn(clientProto, 'query').mockImplementation(function (this: unknown, ...args: unknown[]) {
    if (typeof args[0] === 'string' && args[0].includes('JOIN cloud_targets ct')) {
      return Promise.reject(new Error('transient reference query outage'));
    }
    return origProtoQuery.apply(this, args);
  });
  try {
    await harness.pool.query(
      `UPDATE database_admin_mutations
       SET status='failed', stage='complete', recovery_code=NULL, completed_at=clock_timestamp(),
           reservation_released_at=NULL, cleanup_state='pending', reconcile_after=NULL,
           recovery_evidence=jsonb_build_object('destinationCandidateCleanup', jsonb_build_object('eligible', true, 'secretId', 'db-password', 'secretVersion', '2', 'reason', 'cancelled_before_sql', 'status', 'pending', 'completed', false))
       WHERE id=$1`,
      [prepRE.mutation.id],
    );
    const refErrCleaned = await fRefErr.service.reconcileMutation(fRefErr.dbId, prepRE.mutation.id);
    expect(refErrCleaned).toMatchObject({ status: 'failed', cleanupState: 'complete' });
  } finally {
    querySpy.mockRestore();
  }
  expect(disableSpyRefErr).not.toHaveBeenCalled();
  expect(stageCleanSpy).toHaveBeenCalledOnce();
  expect(fRefErr.port.isSecretVersionDisabled(fRefErr.projectId, 'db-password', '2')).toBe(false);
  const { rows: [reRow] } = await harness.pool.query('SELECT recovery_evidence FROM database_admin_mutations WHERE id=$1', [prepRE.mutation.id]);
  expect(reRow.recovery_evidence?.destinationCandidateCleanup).toMatchObject({
    status: 'retained',
    retainedReason: 'reference_check_failed',
  });
});

test('cross-org physical project scan, cross-env/org secret cleanup exclusion, and already-failed held plan restoration on cancel/release', async () => {
  // 1. Cross-organization reference in the SAME physical GCP project blocks disabling!
  const fCrossOrg = await setupCutoverEnv('h1-cross-org', { protectionTier: 'protected' });
  const disableSpyCross = vi.spyOn(fCrossOrg.port, 'disableDestinationSecretVersion');
  const prepCross = await fCrossOrg.service.rotatePassword(fCrossOrg.dbId, {
    name: 'app_user',
    password,
    secretId: 'db-password',
    confirmation: 'prod',
    cutoverStrategy: 'manual_maintenance',
    maintenanceAcknowledged: true,
  });
  const otherOrgId = randomUUID();
  const otherTargetId = randomUUID();
  const otherAppId = randomUUID();
  const otherEnvId = randomUUID();
  await harness.pool.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [otherOrgId, 'Other Org']);
  await harness.pool.query(
    `INSERT INTO cloud_targets (organization_id, id, project_id, display_name, default_region, status)
     VALUES ($1,$2,$3,'Other Target','europe-west1','healthy')`,
    [otherOrgId, otherTargetId, fCrossOrg.projectId],
  );
  await harness.pool.query(
    'INSERT INTO applications (organization_id, id, name) VALUES ($1,$2,$3)',
    [otherOrgId, otherAppId, 'other-app'],
  );
  await harness.pool.query(
    `INSERT INTO environments (organization_id, id, application_id, cloud_target_id, name, protection_tier)
     VALUES ($1,$2,$3,$4,'staging','standard')`,
    [otherOrgId, otherEnvId, otherAppId, otherTargetId],
  );
  await harness.pool.query(
    `INSERT INTO managed_resources (organization_id, environment_id, id, resource_type, name, spec, applied_spec, status)
     VALUES ($1,$2,$3,'service','other-org-svc','{"name":"other-org-svc","secrets":[{"secretId":"db-password","version":"2"}]}','{"name":"other-org-svc","secrets":[{"secretId":"db-password","version":"2"}]}','healthy')`,
    [otherOrgId, otherEnvId, randomUUID()],
  );
  const crossCancelled = await fCrossOrg.service.reconcileMutation(fCrossOrg.dbId, prepCross.mutation.id, { action: 'cancel' });
  expect(crossCancelled).toMatchObject({ status: 'failed', cleanupState: 'complete' });
  expect(disableSpyCross).not.toHaveBeenCalled();
  expect(fCrossOrg.port.isSecretVersionDisabled(fCrossOrg.projectId, 'db-password', '2')).toBe(false);

  // 2. Physical-secret exclusion blocks upsertResource in another environment/org sharing the project while cleanup is pending!
  const fExcl = await setupCutoverEnv('h1-sec-excl', { protectionTier: 'protected' });
  vi.spyOn(fExcl.port, 'disableDestinationSecretVersion').mockRejectedValueOnce(new Error('transient disable outage'));
  const prepExcl = await fExcl.service.rotatePassword(fExcl.dbId, {
    name: 'app_user',
    password,
    secretId: 'db-password',
    confirmation: 'prod',
    cutoverStrategy: 'manual_maintenance',
    maintenanceAcknowledged: true,
  });
  const pendingClean = await fExcl.service.reconcileMutation(fExcl.dbId, prepExcl.mutation.id, { action: 'cancel' });
  expect(pendingClean).toMatchObject({ status: 'failed', cleanupState: 'failed' });

  // Second environment in the same project (and even another org!) cannot introduce a reference to 'db-password' while cleanup is pending.
  const otherEnv2 = await applications(harness.pool, org).createEnvironment(fExcl.env.applicationId, {
    reviewChanges: false,
    cloudTargetId: fExcl.env.cloudTargetId,
    name: 'secondary-env',
    protectionTier: 'standard',
  }, new Set(['review_changes_off']));
  await expect(
    managedResources(harness.pool, harness.boss, admin).upsertResource(
      otherEnv2.id,
      'secret',
      'db-password',
      null,
      () => ({ name: 'db-password', hasValue: true, version: '2' }),
    ),
  ).rejects.toThrow(/candidate cleanup/i);
  await expect(
    managedResources(harness.pool, harness.boss, admin).upsertResource(
      otherEnv2.id,
      'service',
      'racer-svc',
      'cloud_run',
      () => ({ name: 'racer-svc', secrets: [{ secretId: 'db-password', version: '2' }] }),
    ),
  ).rejects.toThrow(/candidate cleanup/i);

  // Once cleanup succeeds and releases the reservation, secondary-env can proceed!
  const cleanedExcl = await fExcl.service.reconcileMutation(fExcl.dbId, prepExcl.mutation.id);
  expect(cleanedExcl).toMatchObject({ status: 'failed', cleanupState: 'complete' });
  expect(fExcl.port.isSecretVersionDisabled(fExcl.projectId, 'db-password', '2')).toBe(true);
  // Creating a second managed secret with the same name is still refused, now by the physical
  // ownership rule added in 26d08cf (one GCP secret has one owning environment per project), not by
  // the released reservation. This assertion used to expect success; it predates that rule.
  const duplicate = managedResources(harness.pool, harness.boss, admin).upsertResource(
    otherEnv2.id,
    'secret',
    'db-password',
    null,
    () => ({ name: 'db-password', hasValue: true, version: '1' }),
  );
  await expect(duplicate).rejects.toThrow('The name "db-password" is already in use for a secret.');
  await expect(duplicate).rejects.not.toThrow(/candidate cleanup/i);
  // The candidate-cleanup reservation no longer blocks a reference to the secret.
  await expect(
    managedResources(harness.pool, harness.boss, admin).upsertResource(
      otherEnv2.id,
      'service',
      'racer-svc',
      'cloud_run',
      () => ({ name: 'racer-svc', secrets: [{ secretId: 'db-password', version: '1' }] }),
    ),
  ).resolves.toMatchObject({ resource: { name: 'racer-svc' } });

  // 3. Already-failed held plan still has its desired secret spec restored on BOTH cancel AND release_unsubmitted!
  for (const mode of ['cancel', 'release_unsubmitted'] as const) {
    const fHeld = await setupCutoverEnv(`h1-failed-held-${mode === 'cancel' ? 'c' : 'r'}`, { protectionTier: 'protected' });
    await runStructuralWorker(harness.pool, harness.boss, fHeld.tofu);
    try {
      const started = await fHeld.service.rotatePassword(fHeld.dbId, {
        name: 'app_user',
        password,
        secretId: 'db-password',
        confirmation: 'prod',
        cutoverStrategy: 'managed_maintenance',
        maintenanceAcknowledged: true,
      });
      await vi.waitFor(async () => {
        const m = await fHeld.service.reconcileMutation(fHeld.dbId, started.mutation.id);
        expect(m.stage).toBe('awaiting_cutover_approval');
      }, { timeout: WAIT_TIME_MS, interval: 100 });
      const awaiting = await fHeld.service.reconcileMutation(fHeld.dbId, started.mutation.id);

      // Simulate structural worker already marking the held plan 'failed' while managed_resources.spec still has version '2'!
      await harness.pool.query(
        `UPDATE structural_changes SET status='failed', completed_at=clock_timestamp() WHERE id=$1`,
        [awaiting.cutoverPlanChangeId],
      );
      if (mode === 'cancel') {
        const cancelled = await fHeld.service.reconcileMutation(fHeld.dbId, started.mutation.id, { action: 'cancel' });
        expect(cancelled).toMatchObject({ status: 'failed', cleanupState: 'complete' });
      } else {
        await harness.pool.query(
          `UPDATE database_admin_mutations SET status='recovery_required', stage='submission_unknown', recovery_code='SQL_SUBMISSION_UNKNOWN', submission_started_at=clock_timestamp() WHERE id=$1`,
          [started.mutation.id],
        );
        const released = await fHeld.service.reconcileMutation(fHeld.dbId, started.mutation.id, {
          action: 'release_unsubmitted',
          mutationConfirmation: started.mutation.id,
          evidenceRef: 'audit-ref-1',
          explanation: 'Verified zero Cloud SQL calls were ever issued before worker crash.',
          auditCoverageVerified: true,
          executorStoppedVerified: true,
          confirmation: 'prod',
        });
        expect(released).toMatchObject({ status: 'failed', cleanupState: 'complete' });
      }
      // Secret spec restored back to '1' AND unused candidate '2' disabled cleanly!
      const { rows: [secRow] } = await harness.pool.query(
        `SELECT spec FROM managed_resources WHERE environment_id=$1 AND resource_type='secret' AND name='db-password'`,
        [fHeld.env.id],
      );
      expect(secRow.spec?.version).toBe('1');
      expect(fHeld.port.isSecretVersionDisabled(fHeld.projectId, 'db-password', '2')).toBe(true);
    } finally {
      await harness.boss.offWork(STRUCTURAL_CHANGE_QUEUE);
    }
  }

  // 4. Shared unregistered physical secret across two instances/environments:
  //    (a) another active mutation referencing the candidate version blocks disabling;
  //    (b) pending candidate cleanup blocks BOTH new mutation creation AND adopt_destination_version on another instance/env.
  const fSharedA = await setupCutoverEnv('h1-shared-unreg', { protectionTier: 'protected' });
  const envB = await applications(harness.pool, org).createEnvironment(fSharedA.env.applicationId, {
    reviewChanges: false,
    cloudTargetId: fSharedA.env.cloudTargetId,
    name: 'secondary-db-env',
    protectionTier: 'standard',
  }, new Set(['review_changes_off']));
  const dbBId = randomUUID();
  await harness.pool.query(
    `INSERT INTO managed_resources (organization_id, environment_id, id, resource_type, name, spec, applied_spec, status)
     VALUES ($1,$2,$3,'database','secondary-db','{"name":"secondary-db","region":"europe-west1"}','{"name":"secondary-db","region":"europe-west1"}','healthy')`,
    [org, envB.id, dbBId],
  );
  fSharedA.port.seedSecret(
    fSharedA.projectId,
    'shared-unreg-secret',
    { 'managed-by': 'soldeck', 'soldeck-org': org, 'soldeck-env': fSharedA.env.id },
    1,
  );
  fSharedA.port.seedSecretVersion(fSharedA.projectId, 'shared-unreg-secret', '1', 'old-secret-value');
  await fSharedA.service.createUser(dbBId, { name: 'app_user', password: 'initial-password-1' });

  // 4a: Mutation A creates candidate '2' on unregistered 'shared-unreg-secret'; Mutation B on secondary-db holds an active reference to '2'.
  const disableSpySharedA = vi.spyOn(fSharedA.port, 'disableDestinationSecretVersion');
  const prepSharedA = await fSharedA.service.rotatePassword(fSharedA.dbId, {
    name: 'app_user',
    password,
    secretId: 'shared-unreg-secret',
    confirmation: 'prod',
    cutoverStrategy: 'manual_maintenance',
    maintenanceAcknowledged: true,
  });
  expect(prepSharedA.mutation.secretVersion).toBe('2');
  const mutBActiveId = randomUUID();
  await harness.pool.query(
    `INSERT INTO database_admin_mutations
       (organization_id, id, database_id, cloud_target_id, application_id, environment_id,
        project_id, instance_name, region, kind, object_name, requested_by, requested_role,
        destination_secret_id, destination_secret_version, status, stage, recovery_code)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'secondary-db','europe-west1','rotate_password','app_user','admin@example.com','admin',
             'shared-unreg-secret','2','recovery_required','secret_published','CUTOVER_APPROVAL_REQUIRED')`,
    [org, mutBActiveId, dbBId, fSharedA.env.cloudTargetId, fSharedA.env.applicationId, envB.id, fSharedA.projectId],
  );
  const cancelledSharedA = await fSharedA.service.reconcileMutation(fSharedA.dbId, prepSharedA.mutation.id, { action: 'cancel' });
  expect(cancelledSharedA).toMatchObject({ status: 'failed', cleanupState: 'complete' });
  expect(disableSpySharedA).not.toHaveBeenCalled();
  expect(fSharedA.port.isSecretVersionDisabled(fSharedA.projectId, 'shared-unreg-secret', '2')).toBe(false);
  // Mark Mutation B failed so it is no longer an active reference before part 4b.
  await harness.pool.query(
    `UPDATE database_admin_mutations SET status='failed', stage='complete', recovery_code=NULL, reservation_released_at=clock_timestamp() WHERE id=$1`,
    [mutBActiveId],
  );

  // 4b: Mutation A2 enters pending cleanup (transient disable outage) on 'shared-unreg-secret' version '3'.
  //     Both new rotatePassword AND adopt_destination_version on secondary-db must be blocked with 409!
  disableSpySharedA.mockRejectedValueOnce(new Error('transient disable outage'));
  const prepSharedA2 = await fSharedA.service.rotatePassword(fSharedA.dbId, {
    name: 'app_user',
    password,
    secretId: 'shared-unreg-secret',
    confirmation: 'prod',
    cutoverStrategy: 'manual_maintenance',
    maintenanceAcknowledged: true,
  });
  expect(prepSharedA2.mutation.secretVersion).toBe('3');
  const pendingSharedA2 = await fSharedA.service.reconcileMutation(fSharedA.dbId, prepSharedA2.mutation.id, { action: 'cancel' });
  expect(pendingSharedA2).toMatchObject({ status: 'failed', cleanupState: 'failed' });

  // New mutation creation targeting 'shared-unreg-secret' on secondary-db is blocked while cleanup is pending.
  await expect(
    fSharedA.service.rotatePassword(dbBId, {
      name: 'app_user',
      password,
      secretId: 'shared-unreg-secret',
      confirmation: 'secondary-db-env',
      cutoverStrategy: 'manual_maintenance',
      maintenanceAcknowledged: true,
    }),
  ).rejects.toThrow(/candidate cleanup/i);

  // Pre-existing ambiguous mutation on secondary-db trying adopt_destination_version('3') is also blocked while cleanup is pending.
  const stageRefB = await fSharedA.port.stagePassword(
    { projectId: fSharedA.projectId, name: 'secondary-db', region: 'europe-west1' } as never,
    'mut-b-adopt-stage',
    password,
  );
  const mutBAdoptId = randomUUID();
  await harness.pool.query(
    `INSERT INTO database_admin_mutations
       (organization_id, id, database_id, cloud_target_id, application_id, environment_id,
        project_id, instance_name, region, kind, object_name, requested_by, requested_role,
        staging_secret_id, staging_secret_version, destination_secret_id, status, stage, recovery_code)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'secondary-db','europe-west1','rotate_password','app_user','admin@example.com','admin',
             $8,$9,'shared-unreg-secret','recovery_required','publishing_secret','SECRET_PUBLICATION_AMBIGUOUS')`,
    [org, mutBAdoptId, dbBId, fSharedA.env.cloudTargetId, fSharedA.env.applicationId, envB.id, fSharedA.projectId, stageRefB.secretId, stageRefB.secretVersion],
  );
  vi.spyOn(fSharedA.port, 'verifyDestinationSecretVersion').mockResolvedValueOnce(undefined);
  await expect(
    fSharedA.service.reconcileMutation(dbBId, mutBAdoptId, {
      action: 'adopt_destination_version',
      secretVersion: '3',
    }),
  ).rejects.toThrow(/candidate cleanup/i);

  // Clean up simulated ambiguous Mutation B, let Mutation A2 finish disabling '3', then verify rotation is unblocked!
  await harness.pool.query(
    `UPDATE database_admin_mutations SET status='failed', stage='complete', recovery_code=NULL, reservation_released_at=clock_timestamp() WHERE id=$1`,
    [mutBAdoptId],
  );
  const cleanedSharedA2 = await fSharedA.service.reconcileMutation(fSharedA.dbId, prepSharedA2.mutation.id);
  expect(cleanedSharedA2).toMatchObject({ status: 'failed', cleanupState: 'complete' });
  expect(fSharedA.port.isSecretVersionDisabled(fSharedA.projectId, 'shared-unreg-secret', '3')).toBe(true);

  const allowedAfterCleanup = await fSharedA.service.rotatePassword(fSharedA.dbId, {
    name: 'app_user',
    password,
    secretId: 'shared-unreg-secret',
    confirmation: 'prod',
    cutoverStrategy: 'manual_maintenance',
    maintenanceAcknowledged: true,
  });
  expect(allowedAfterCleanup.mutation.stage).toBe('awaiting_cutover_approval');
});
