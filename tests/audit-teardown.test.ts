import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  confirmEnvironmentTeardown,
  listCloudTargetAudits,
  listEnvironmentTeardowns,
  reconcileEnvironmentTeardown,
  requestCloudTargetAudit,
  requestEnvironmentTeardown,
  viewCloudTargetAudit,
} from '../apps/web/src/audit-teardown-api';
import {
  TEARDOWN_FINISHING_LEAD,
  TeardownNetworkDelayError,
  type CloudAuditItem,
  type CloudAuditReport,
  type EnvironmentDestroyContext,
  type EnvironmentTeardownRun,
  type TeardownSavedPlan,
  type PostTeardownAuditContext,
} from '../packages/core/src/audit-teardown';
import { FakeCloudAuditAdapter, FakeEnvironmentDestroyAdapter } from '../packages/core/src/fakes/audit-teardown';
import { FakeExternalResourceDiscoveryAdapter } from '../packages/core/src/fakes/external-resources';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { applications } from '../packages/db/src/applications';
import { applicationDeletions } from '../packages/db/src/application-deletion';
import {
  CLOUD_TARGET_AUDIT_QUEUE,
  ENVIRONMENT_TEARDOWN_QUEUE,
  cloudAuditsAndTeardown,
  ensureAuditTeardownQueues,
  runAuditTeardownWorker,
} from '../packages/db/src/audit-teardown';
import { externalResources, runDiscoveryWorker } from '../packages/db/src/external-resources';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { ensureStructuralQueue, managedResources, runStructuralWorker } from '../packages/db/src/managed-resources';
import { migrateAuditsAndTeardowns } from '../packages/db/src/migrations/005-audits-and-teardowns';
import { createHarness } from './harness';
import { approvalOf } from './change-approval';
import { WAIT_TIME_MS } from './wait-time';

type TeardownSavedPlanIdentity = Pick<TeardownSavedPlan, 'planRef' | 'planDigest'>;

function json(body: unknown) {
  return new Request('http://localhost', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** What the teardown dialog sends once the user confirmed. */
function confirmedTeardown() {
  return new Request('http://127.0.0.1/api/environments/x/teardown', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirmOverrides: ['permanent_delete'] }),
  });
}

describe('Cloud Target resource/cost audit & 1-click Environment teardown', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  let cloudTargetId: string;
  const postAuditContexts: PostTeardownAuditContext[] = [];
  let holdPostAudit: { started: () => void; release: Promise<void> } | undefined;

  const auditAdapter = new (class extends FakeCloudAuditAdapter {
    override async auditEnvironmentPostTeardown(context: Readonly<PostTeardownAuditContext>): Promise<CloudAuditItem[]> {
      postAuditContexts.push(context);
      if (holdPostAudit) {
        holdPostAudit.started();
        await holdPostAudit.release;
      }
      return super.auditEnvironmentPostTeardown(context);
    }
  })();

  const delayedDestroyAttempts = new Map<string, number>();
  /** Environments whose teardown stops on Google's hold on the free network, then needs this many more tries. */
  const networkHeld = new Map<string, number>();
  const finishTries: string[] = [];
  const destroyAttempts: string[] = [];
  const networkDelay = () => new TeardownNetworkDelayError('Environment teardown is incomplete. The subnetwork resource is already '
    + 'being used by a serverless-ipv4-cloudrun address.', 1200, { serverlessAddress: true, finishable: true });
  let holdPlanning: Promise<void> | undefined;
  const destroyAdapter = new (class extends FakeEnvironmentDestroyAdapter {
    override async planEnvironmentDestroy(context: Readonly<EnvironmentDestroyContext>) {
      await holdPlanning;
      return super.planEnvironmentDestroy(context);
    }

    override async destroyEnvironment(context: Readonly<EnvironmentDestroyContext>, plan?: TeardownSavedPlanIdentity) {
      destroyAttempts.push(context.environmentId);
      if (networkHeld.has(context.environmentId)) throw networkDelay();
      const remaining = delayedDestroyAttempts.get(context.environmentId) ?? 0;
      if (remaining > 0) {
        delayedDestroyAttempts.set(context.environmentId, remaining - 1);
        throw new TeardownNetworkDelayError(
          'Environment teardown is incomplete. Direct VPC subnet reservation is still held by Google Cloud.',
          1,
        );
      }
      return super.destroyEnvironment(context, plan);
    }

    async finishEnvironmentDestroy(context: Readonly<EnvironmentDestroyContext>, _plan: TeardownSavedPlanIdentity) {
      finishTries.push(context.environmentId);
      const left = networkHeld.get(context.environmentId) ?? 0;
      if (left > 0) {
        networkHeld.set(context.environmentId, left - 1);
        throw networkDelay();
      }
      networkHeld.delete(context.environmentId);
      return { outcome: 'applied' as const };
    }
  })();
  const discoveryAdapter = new FakeExternalResourceDiscoveryAdapter();
  const tofuAdapter = new FakeOpenTofuExecutionAdapter();

  const otherOrg = randomUUID();
  const getService = async () => cloudAuditsAndTeardown(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);
  const getOtherOrgService = async () => cloudAuditsAndTeardown(harness.pool, harness.boss, otherOrg);

  async function createEnvironment(name: string, protectionTier: 'standard' | 'protected' = 'standard') {
    const app = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
    const application = await app.createApplication({ name: `App ${name} ${randomUUID().slice(0, 6)}` });
    return app.createEnvironment(application.id, { name, protectionTier, cloudTargetId, reviewChanges: false }, new Set(['review_changes_off']));
  }

  async function provisionManagedService(environmentId: string, name: string) {
    const managed = managedResources(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);
    const { resource, change } = await managed.upsertService(environmentId, {
      name,
      port: 8080,
      cpuPreset: '1',
      memoryPreset: '512Mi',
      minInstances: 0,
      maxInstances: 3,
      ingress: 'private',
      computeDriver: 'cloud_run',
    });
    await expect
      .poll(
        async () => (await managed.getChange(change.id)).status,
        { timeout: 11000, interval: 100 },
      )
      .toMatch(/^(succeeded|awaiting_confirmation)$/);

    const latest = await managed.getChange(change.id);
    if (latest.status === 'awaiting_confirmation') {
      const { rows: [env] } = await harness.pool.query<{ name: string }>(
        'SELECT name FROM environments WHERE organization_id = $1 AND id = $2',
        [DEFAULT_ORGANIZATION_ID, environmentId],
      );
      await managed.confirmChange(change.id, await approvalOf(managed, change.id, env.name));
      await expect
        .poll(async () => (await managed.getChange(change.id)).status, { timeout: 11000, interval: 100 })
        .toBe('succeeded');
    }
    return resource;
  }

  async function waitForAudit(auditId: string, targetStatus: CloudAuditReport['status']) {
    await expect
      .poll(
        async () => {
          const response = await viewCloudTargetAudit(cloudTargetId, auditId, getService);
          const report = (await response.json()) as CloudAuditReport;
          return report.status;
        },
        { timeout: 11000, interval: 100 },
      )
      .toBe(targetStatus);
    const response = await viewCloudTargetAudit(cloudTargetId, auditId, getService);
    return (await response.json()) as CloudAuditReport;
  }

  async function waitForTeardown(environmentId: string, teardownId: string, targetStatus: EnvironmentTeardownRun['status']) {
    await expect
      .poll(
        async () => {
          const response = await listEnvironmentTeardowns(environmentId, getService);
          const runs = (await response.json()) as EnvironmentTeardownRun[];
          const found = runs.find(r => r.id === teardownId);
          return found?.status;
        },
        { timeout: 11000, interval: 100 },
      )
      .toBe(targetStatus);
    const response = await listEnvironmentTeardowns(environmentId, getService);
    const runs = (await response.json()) as EnvironmentTeardownRun[];
    return runs.find(r => r.id === teardownId)!;
  }

  beforeAll(async () => {
    harness = await createHarness();
    // Verify migration is idempotent.
    await migrateAuditsAndTeardowns(harness.pool);
    await migrateAuditsAndTeardowns(harness.pool);
    await ensureStructuralQueue(harness.boss);
    await ensureAuditTeardownQueues(harness.boss);

    await runDiscoveryWorker(harness.pool, harness.boss, discoveryAdapter);
    await runStructuralWorker(harness.pool, harness.boss, tofuAdapter);
    await runAuditTeardownWorker(harness.pool, harness.boss, auditAdapter, destroyAdapter);

    const target = await harness.targets.register({
      projectId: 'soldeck-audit-teardown',
      displayName: 'Audit and Teardown Target',
      defaultRegion: 'us-central1',
    });
    cloudTargetId = target.id;

    await harness.pool.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [
      otherOrg,
      'Other Organization',
    ]);

    // Seed External Resources on the shared Cloud Target via real discovery worker.
    discoveryAdapter.setDiscoveredResources(
      { organizationId: DEFAULT_ORGANIZATION_ID, id: cloudTargetId },
      [
        {
          resourceType: 'database',
          nativeName: 'legacy-billing-pg',
          region: 'us-central1',
          status: 'RUNNABLE',
          metadata: { tier: 'db-custom-2-7680' },
        },
        {
          resourceType: 'bucket',
          nativeName: 'legacy-invoices-archive',
          region: 'us-central1',
          status: 'ACTIVE',
          metadata: {},
        },
      ],
    );
    const ext = externalResources(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);
    await ext.requestDiscovery(cloudTargetId);
    const deadline = Date.now() + 11000;
    while ((await ext.listForCloudTarget(cloudTargetId)).length < 2) {
      if (Date.now() > deadline) {
        throw new Error('Timed out waiting for External Resource discovery in beforeAll.');
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  });

  afterAll(async () => {
    await harness?.close();
  });

  it('runs a structured Cloud Target audit report covering Managed and External resources, orphans, and Audit Log', async () => {
    const env = await createEnvironment('audit-dev', 'standard');
    await provisionManagedService(env.id, 'api-gateway');

    const configuredItems: CloudAuditItem[] = [
      {
        resourceType: 'service',
        nativeName: 'api-gateway',
        region: 'us-central1',
        ownership: 'managed',
        billable: true,
        driftOrOrphan: false,
        estimatedMonthlyUsd: 14,
        environmentId: env.id,
      },
      {
        resourceType: 'database',
        nativeName: 'legacy-billing-pg',
        region: 'us-central1',
        ownership: 'external',
        billable: true,
        driftOrOrphan: false,
        estimatedMonthlyUsd: 85,
        environmentId: null,
        notes: 'External Cloud SQL instance outside Soldeck management.',
      },
      {
        resourceType: 'service',
        nativeName: 'abandoned-preview-svc',
        region: 'us-central1',
        ownership: 'external',
        billable: true,
        driftOrOrphan: true,
        estimatedMonthlyUsd: 19,
        environmentId: null,
        notes: 'Potential orphan with no matching Soldeck Environment.',
      },
      {
        resourceType: 'secret',
        nativeName: 'stripe-webhook-key',
        region: 'us-central1',
        ownership: 'managed',
        billable: false,
        driftOrOrphan: false,
        environmentId: env.id,
      },
    ];
    auditAdapter.setTargetAuditItems({ organizationId: DEFAULT_ORGANIZATION_ID, id: cloudTargetId }, configuredItems);

    const requestRes = await requestCloudTargetAudit(cloudTargetId, getService);
    expect(requestRes.status).toBe(202);
    const queued = (await requestRes.json()) as CloudAuditReport;
    expect(queued.status).toBe('queued');

    const completed = await waitForAudit(queued.id, 'succeeded');
    expect(completed.billableCount).toBe(3);
    expect(completed.orphanCount).toBe(1);
    expect(completed.items).toHaveLength(4);
    expect(completed.items.some(i => i.ownership === 'managed' && i.nativeName === 'api-gateway')).toBe(true);
    expect(completed.items.some(i => i.ownership === 'external' && i.nativeName === 'legacy-billing-pg')).toBe(true);
    expect(completed.items.some(i => i.driftOrOrphan && i.nativeName === 'abandoned-preview-svc')).toBe(true);
    expect(completed.completedAt).toBeTruthy();

    // List endpoint returns persisted report.
    const listRes = await listCloudTargetAudits(cloudTargetId, getService);
    expect(listRes.status).toBe(200);
    const reports = (await listRes.json()) as CloudAuditReport[];
    expect(reports[0].id).toBe(queued.id);

    // Tenant isolation: another Organization cannot list or view this audit.
    expect((await listCloudTargetAudits(cloudTargetId, getOtherOrgService)).status).toBe(404);
    expect((await viewCloudTargetAudit(cloudTargetId, queued.id, getOtherOrgService)).status).toBe(404);

    // Immutable Audit Log entries recorded.
    const log = await harness.targets.auditLog();
    expect(log).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'cloud_audit_requested',
          outcome: 'queued',
          cloudTargetId,
          details: expect.objectContaining({ auditId: queued.id }),
        }),
        expect.objectContaining({
          action: 'cloud_audit_completed',
          outcome: 'succeeded',
          cloudTargetId,
          details: expect.objectContaining({
            auditId: queued.id,
            itemCount: 4,
            billableCount: 3,
            orphanCount: 1,
          }),
        }),
      ]),
    );
  });

  it('reclaims a cloud audit after its original worker lease expires', async () => {
    const { rows: [{ id }] } = await harness.pool.query<{ id: string }>(`
      INSERT INTO cloud_audits (organization_id, cloud_target_id, status, worker_lease_token, worker_lease_expires_at)
      VALUES ($1, $2, 'running', gen_random_uuid(), clock_timestamp() + interval '2 seconds') RETURNING id`,
    [DEFAULT_ORGANIZATION_ID, cloudTargetId]);
    await harness.boss.send(CLOUD_TARGET_AUDIT_QUEUE, { organizationId: DEFAULT_ORGANIZATION_ID, auditId: id });
    expect((await waitForAudit(id, 'succeeded')).completedAt).toBeTruthy();
  });

  it('tears down a database with deletion protection on only after its own named confirmation, never in a Protected environment', async () => {
    const env = await createEnvironment('protected-database');
    const { rows: [database] } = await harness.pool.query<{ id: string }>(`INSERT INTO managed_resources
      (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, 'database', 'protected-db', $3, $4, 'healthy') RETURNING id`,
    [DEFAULT_ORGANIZATION_ID, env.id, { deletionProtection: false }, { deletionProtection: true }]);
    const service = cloudAuditsAndTeardown(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);
    const confirmed = new Set(['permanent_delete']);
    const databaseBackup = { mode: 'final_backup', retentionDays: 7 };
    await expect(service.requestTeardown(env.id, { databaseBackup }, confirmed)).rejects.toThrow(
      'Database protected-db has deletion protection on. Nothing was deleted. Confirm that Soldeck turns deletion protection off '
      + 'and deletes it with this teardown (the checkbox in the dialog, or "turnOffDeletionProtection" in an API request).');
    await expect(service.requestTeardown(env.id, { databaseBackup, turnOffDeletionProtection: ['other-db'] }, confirmed))
      .rejects.toThrow('other-db is not a database that this teardown deletes. Nothing was deleted.');
    // The confirmation is recorded with this database's deletion choice, for the worker, and in Activity.
    const started = await service.requestTeardown(env.id, { databaseBackup, turnOffDeletionProtection: ['protected-db'] }, confirmed);
    const { rows: [choice] } = await harness.pool.query<{ deletionChoice: Record<string, unknown> }>(
      'SELECT deletion_choice AS "deletionChoice" FROM managed_resources WHERE id = $1', [database.id]);
    expect(choice.deletionChoice).toMatchObject({ backup: { mode: 'final_backup', retentionDays: 7 }, turnOffDeletionProtection: true });
    const { rows: [entry] } = await harness.pool.query<{ details: Record<string, unknown> }>(`SELECT details FROM audit_log
      WHERE action = 'environment_teardown_requested' AND details->>'teardownId' = $1`, [started.id]);
    expect(entry.details.turnOffDeletionProtection).toEqual(['protected-db']);

    // A Protected environment keeps its hard refusal, confirmation or not.
    const guarded = await createEnvironment('protected-tier-db', 'protected');
    await harness.pool.query(`INSERT INTO managed_resources
      (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, 'database', 'guarded-db', $3, $3, 'healthy')`, [DEFAULT_ORGANIZATION_ID, guarded.id, { deletionProtection: true }]);
    await expect(service.requestTeardown(guarded.id, { databaseBackup, turnOffDeletionProtection: ['guarded-db'] }, confirmed))
      .rejects.toThrow('protected-tier-db is a Protected environment: deletion protection is always on for its databases, and Soldeck '
        + 'never deletes the database guarded-db there.');
  });

  it('executes 1-click Standard Environment teardown through destroying -> auditing -> destroyed without touching External Resources or other Environments', async () => {
    const devEnv = await createEnvironment('dev-teardown', 'standard');
    const siblingEnv = await createEnvironment('sibling-keep', 'standard');
    await provisionManagedService(devEnv.id, 'web-frontend');
    await provisionManagedService(siblingEnv.id, 'sibling-api');

    // Pause during post-teardown auditing so we can assert the intermediate 'auditing' state in PostgreSQL.
    let auditStarted!: () => void;
    const auditStartedPromise = new Promise<void>(resolve => {
      auditStarted = resolve;
    });
    let releaseAudit!: () => void;
    const releaseAuditPromise = new Promise<void>(resolve => {
      releaseAudit = resolve;
    });
    holdPostAudit = { started: auditStarted, release: releaseAuditPromise };

    // Nothing is torn down by a bare request: it is asked first, and no teardown starts.
    const bare = await requestEnvironmentTeardown(devEnv.id, getService);
    expect(bare.status).toBe(409);
    expect(await bare.json()).toMatchObject({
      code: 'confirmation_required',
      warnings: [{ code: 'permanent_delete', message: expect.stringContaining('dev-teardown from Google Cloud (1 resource)') }],
    });
    expect((await harness.pool.query('SELECT 1 FROM environment_teardowns WHERE environment_id = $1', [devEnv.id])).rowCount).toBe(0);

    const teardownRes = await requestEnvironmentTeardown(devEnv.id, getService, confirmedTeardown());
    expect(teardownRes.status).toBe(202);
    const started = (await teardownRes.json()) as EnvironmentTeardownRun;
    expect(started.status).toBe('planning');
    expect(started.destroyPreview).toBeNull();

    // Wait until worker reaches the 'auditing' phase.
    await auditStartedPromise;
    const midFlight = await (await getService()).getTeardown(started.id);
    expect(midFlight.status).toBe('auditing');
    expect(midFlight.destroyPreview).toContain('web-frontend');
    expect(midFlight.planDigest).toBeTruthy();
    expect(midFlight.confirmedPlanDigest).toBe(midFlight.planDigest);

    // Simulate losing the worker after pruning and let a new delivery reclaim the auditing phase.
    const { rowCount } = await harness.pool.query('SELECT 1 FROM managed_resources WHERE environment_id = $1', [devEnv.id]);
    expect(rowCount).toBe(0);
    await harness.pool.query(`UPDATE environment_teardowns SET worker_lease_expires_at = clock_timestamp() - interval '1 second'
      WHERE organization_id = $1 AND id = $2`, [DEFAULT_ORGANIZATION_ID, started.id]);
    holdPostAudit = undefined;
    releaseAudit();
    await harness.boss.send(ENVIRONMENT_TEARDOWN_QUEUE, { organizationId: DEFAULT_ORGANIZATION_ID, teardownId: started.id });

    const finished = await waitForTeardown(devEnv.id, started.id, 'destroyed');
    expect(finished.remainingBillableCount).toBe(0);
    expect(finished.postAuditItems).toEqual([]);
    expect(finished.completedAt).toBeTruthy();
    const attempts = postAuditContexts.filter(call => call.environmentId === devEnv.id);
    expect(attempts).toHaveLength(2);
    expect(attempts[1].destroyedResources).toEqual(attempts[0].destroyedResources);
    expect(attempts[1].destroyedResources).toMatchObject([{ resourceType: 'service', name: 'web-frontend' }]);
    expect(destroyAdapter.destroyCalls.filter(call => call.environmentId === devEnv.id)).toHaveLength(1);

    // Managed Resources in devEnv are deleted.
    const managed = managedResources(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);
    expect(await managed.listForEnvironment(devEnv.id)).toEqual([]);

    // Managed Resources in siblingEnv on the same Cloud Target are untouched.
    const siblingResources = await managed.listForEnvironment(siblingEnv.id);
    expect(siblingResources).toHaveLength(1);
    expect(siblingResources[0].name).toBe('sibling-api');

    // External Resources sharing the same Cloud Target are completely untouched!
    const ext = externalResources(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);
    const externals = await ext.listForCloudTarget(cloudTargetId);
    expect(externals.map(r => r.nativeName).sort()).toEqual(['legacy-billing-pg', 'legacy-invoices-archive']);

    // Immutable Audit Log entries recorded.
    const log = await harness.targets.auditLog();
    expect(log).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'environment_teardown_requested',
          outcome: 'queued',
          details: expect.objectContaining({ teardownId: started.id, managedResourceCount: 1 }),
        }),
        expect.objectContaining({
          action: 'environment_teardown_completed',
          outcome: 'succeeded',
          details: expect.objectContaining({
            teardownId: started.id,
            destroyedResourceCount: 1,
            remainingBillableCount: 0,
          }),
        }),
      ]),
    );
  });

  it('requires destroy preview and exact typed confirmation on Protected Environments, and audits all steps', async () => {
    const prodEnv = await createEnvironment('production', 'protected');
    await provisionManagedService(prodEnv.id, 'checkout-prod');

    const teardownRes = await requestEnvironmentTeardown(prodEnv.id, getService, confirmedTeardown());
    expect(teardownRes.status).toBe(202);
    const requested = (await teardownRes.json()) as EnvironmentTeardownRun;
    expect(requested.status).toBe('planning');
    const awaiting = await waitForTeardown(prodEnv.id, requested.id, 'awaiting_confirmation');
    expect(awaiting.destroyPreview).toContain('- Delete Service checkout-prod');
    expect(awaiting.destroyPreview).toContain('Saved destroy plan for Environment "production"');
    expect(awaiting.destroyPreview).toContain('service accounts, access grants and private networking');
    expect(awaiting.destroyPreview).not.toContain('force_destroy');
    expect(awaiting).not.toHaveProperty('confirmationToken');

    // Overlapping teardown request is rejected with 409.
    expect((await requestEnvironmentTeardown(prodEnv.id, getService, confirmedTeardown())).status).toBe(409);

    // Wrong confirmation text is rejected with 400.
    for (const badText of ['Production', 'production ', '', null]) {
      const badRes = await confirmEnvironmentTeardown(awaiting.id, json({ confirmationText: badText }), getService);
      expect(badRes.status).toBe(400);
    }

    // Managed Resource is still intact before confirmation.
    const managed = managedResources(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);
    expect(await managed.listForEnvironment(prodEnv.id)).toHaveLength(1);

    for (const planDigest of [undefined, 'stale-digest']) {
      const badRes = await confirmEnvironmentTeardown(
        awaiting.id, json({ confirmationText: 'production', planDigest }), getService,
      );
      expect(badRes.status).toBe(409);
    }

    // Exact confirmation queues destroying -> auditing -> destroyed.
    const confirmRes = await confirmEnvironmentTeardown(
      awaiting.id,
      json({ confirmationText: 'production', planDigest: awaiting.planDigest }),
      getService,
    );
    expect(confirmRes.status).toBe(202);
    const confirmed = (await confirmRes.json()) as EnvironmentTeardownRun;
    expect(confirmed.status).toBe('destroying');

    const finished = await waitForTeardown(prodEnv.id, awaiting.id, 'destroyed');
    expect(finished.remainingBillableCount).toBe(0);
    expect(await managed.listForEnvironment(prodEnv.id)).toEqual([]);

    // External Resources sharing the same Cloud Target remain completely untouched.
    const ext = externalResources(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);
    const externals = await ext.listForCloudTarget(cloudTargetId);
    expect(externals.map(r => r.nativeName).sort()).toEqual(['legacy-billing-pg', 'legacy-invoices-archive']);

    // Immutable Audit Log records requested, confirmed, and completed.
    const log = await harness.targets.auditLog();
    expect(log).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'environment_teardown_requested',
          outcome: 'queued',
          details: expect.objectContaining({ teardownId: awaiting.id, protectionTier: 'protected' }),
        }),
        expect.objectContaining({
          action: 'environment_teardown_confirmed',
          outcome: 'queued',
          details: expect.objectContaining({ teardownId: awaiting.id }),
        }),
        expect.objectContaining({
          action: 'environment_teardown_completed',
          outcome: 'succeeded',
          details: expect.objectContaining({ teardownId: awaiting.id, remainingBillableCount: 0 }),
        }),
      ]),
    );
  });

  it('rejects teardown when an active structural change is in progress and marks teardown failed if post-audit finds remaining billable resources', async () => {
    // 1. Active structural change blocks teardown with 409 EnvironmentLockedError.
    const lockedEnv = await createEnvironment('locked-prod', 'protected');
    const managed = managedResources(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);
    const { change } = await managed.upsertService(lockedEnv.id, {
      name: 'payments',
      port: 8080,
      cpuPreset: '1',
      memoryPreset: '512Mi',
      minInstances: 0,
      maxInstances: 3,
      ingress: 'private',
      computeDriver: 'cloud_run',
    });
    await expect
      .poll(async () => (await managed.getChange(change.id)).status, { timeout: 11000, interval: 100 })
      .toBe('awaiting_confirmation');

    const blockedRes = await requestEnvironmentTeardown(lockedEnv.id, getService, confirmedTeardown());
    expect(blockedRes.status).toBe(409);

    // 2. Post-teardown audit detecting remaining billable resource marks teardown 'failed' and logs it.
    const leakyEnv = await createEnvironment('leaky-dev', 'standard');
    await provisionManagedService(leakyEnv.id, 'leaky-svc');
    auditAdapter.setPostTeardownItems({ organizationId: DEFAULT_ORGANIZATION_ID, id: leakyEnv.id }, [
      {
        resourceType: 'service',
        nativeName: 'leaky-svc',
        region: 'us-central1',
        ownership: 'managed',
        billable: true,
        driftOrOrphan: true,
        estimatedMonthlyUsd: 12,
        environmentId: leakyEnv.id,
        notes: 'Revision still active after destroy.',
      },
    ]);

    const res = await requestEnvironmentTeardown(leakyEnv.id, getService, confirmedTeardown());
    expect(res.status).toBe(202);
    const started = (await res.json()) as EnvironmentTeardownRun;

    const failed = await waitForTeardown(leakyEnv.id, started.id, 'failed');
    expect(failed.remainingBillableCount).toBe(1);
    expect(failed.postAuditItems).toHaveLength(1);
    expect(failed.errorMessage).toContain('1 remaining billable');

    const log = await harness.targets.auditLog();
    expect(log).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'environment_teardown_failed',
          outcome: 'failed',
          details: expect.objectContaining({
            teardownId: started.id,
            remainingBillableCount: 1,
          }),
        }),
      ]),
    );
  });

  it('blocks application deletion and structural changes during planning and after a partial network failure', async () => {
    const env = await createEnvironment('delayed-vpc');
    const service = await getService();
    const apps = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
    const managed = managedResources(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);
    const checkBlocked = async () => {
      await expect(applicationDeletions(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID)
        .request(env.applicationId, {}, new Set(['permanent_delete']))).rejects.toThrow(/Something is still running in delayed-vpc/);
      await expect(apps.setProtectionTier(env.id, 'protected')).rejects.toThrow(/Environment teardown/);
      await expect(managed.upsertService(env.id, {
        name: 'overlapping-api', port: 8080, cpuPreset: '1', memoryPreset: '512Mi',
        minInstances: 0, maxInstances: 3, ingress: 'private', computeDriver: 'cloud_run',
      })).rejects.toThrow(/teardown/i);
    };

    let release!: () => void;
    holdPlanning = new Promise<void>(resolve => { release = resolve; });
    delayedDestroyAttempts.set(env.id, 1);
    const started = await service.requestTeardown(env.id, undefined, new Set(['permanent_delete']));
    try {
      expect(started.status).toBe('planning');
      await checkBlocked();
    } finally {
      holdPlanning = undefined;
      release();
    }

    const failed = await waitForTeardown(env.id, started.id, 'recovery_required');
    expect(failed.recoveryReason).toMatch(/subnet reservation/);
    await checkBlocked();
    await harness.boss.send(ENVIRONMENT_TEARDOWN_QUEUE, { organizationId: DEFAULT_ORGANIZATION_ID, teardownId: started.id });
    await service.reconcileEnvironmentTeardown(started.id, { action: 'reverify_and_resume' });
    await expect.poll(async () => (await service.getTeardown(started.id)).recoveryReason,
      { timeout: WAIT_TIME_MS }).toMatch(/Create a fresh plan/);
    expect(destroyAttempts.filter(id => id === env.id)).toHaveLength(1);
    expect((await service.getTeardown(started.id)).confirmedPlanDigest).toBe(failed.planDigest);
  });

  /** Lets the next waiting job of this teardown run now instead of in ten minutes. */
  async function runWaitingTryNow(teardownId: string) {
    const { rows } = await harness.pool.query<{ data: Record<string, unknown>; startAfter: Date }>(`SELECT data, start_after AS "startAfter"
      FROM pgboss.job WHERE name = $1 AND data->>'teardownId' = $2 AND state = 'created'`, [ENVIRONMENT_TEARDOWN_QUEUE, teardownId]);
    expect(rows).toHaveLength(1);
    await harness.pool.query(`UPDATE pgboss.job SET start_after = now() WHERE name = $1 AND data->>'teardownId' = $2 AND state = 'created'`,
      [ENVIRONMENT_TEARDOWN_QUEUE, teardownId]);
    return rows[0];
  }

  it('finishes by itself, without a new approval, when only Google\'s hold on the free network is left', async () => {
    const env = await createEnvironment('network-held');
    const other = await createEnvironment('network-neighbour');
    networkHeld.set(env.id, 1);
    const service = await getService();
    const started = await service.requestTeardown(env.id, undefined, new Set(['permanent_delete']));
    await expect.poll(async () => (await service.getTeardown(started.id)).recoveryReason, { timeout: WAIT_TIME_MS })
      .toMatch(new RegExp(`^${TEARDOWN_FINISHING_LEAD.replace('.', '\\.')}`));
    const waiting = await service.getTeardown(started.id);
    expect(waiting).toMatchObject({ status: 'recovery_required', errorMessage: null });
    expect(waiting.recoveryReason).toMatch(/Google Cloud keeps an address of the deleted Cloud Run service in it for up to about two hours/);
    expect(waiting.recoveryReason).toMatch(/You do not need to do anything\.$/);
    // The rest of the project is not held up: another environment of it still takes changes.
    await provisionManagedService(other.id, 'neighbour-api');

    const firstTry = await runWaitingTryNow(started.id);
    expect(firstTry.data).toMatchObject({ reconcilePlanRef: waiting.planRef, networkWaitUntil: expect.any(String) });
    expect(firstTry.startAfter.getTime()).toBeGreaterThan(Date.now() + 9 * 60_000);
    // Google still holds it: the same teardown waits again, with the same deadline, and says so only once in Activity.
    await expect.poll(() => finishTries.filter(id => id === env.id).length, { timeout: WAIT_TIME_MS }).toBe(1);
    await expect.poll(async () => (await harness.pool.query(`SELECT 1 FROM pgboss.job WHERE name = $1 AND data->>'teardownId' = $2
      AND state = 'created'`, [ENVIRONMENT_TEARDOWN_QUEUE, started.id])).rowCount, { timeout: WAIT_TIME_MS }).toBe(1);
    const secondTry = await runWaitingTryNow(started.id);
    expect(secondTry.data.networkWaitUntil).toBe(firstTry.data.networkWaitUntil);
    const finished = await waitForTeardown(env.id, started.id, 'destroyed');
    expect(finished.confirmedPlanDigest).toBe(waiting.planDigest);
    expect(destroyAttempts.filter(id => id === env.id)).toHaveLength(1);
    const { rows: entries } = await harness.pool.query<{ outcome: string }>(`SELECT outcome FROM audit_log
      WHERE action = 'environment_teardown_finishing' AND details->>'teardownId' = $1`, [started.id]);
    expect(entries).toEqual([{ outcome: 'finishing_teardown' }]);
  });

  it('falls back to the user when Google still holds the network at the end of the wait', async () => {
    const env = await createEnvironment('network-held-long');
    networkHeld.set(env.id, 5);
    const service = await getService();
    const started = await service.requestTeardown(env.id, undefined, new Set(['permanent_delete']));
    await expect.poll(async () => (await service.getTeardown(started.id)).recoveryReason, { timeout: WAIT_TIME_MS })
      .toMatch(/^Everything in this teardown/);
    // The deadline is about to pass when the next try runs.
    await harness.pool.query(`UPDATE pgboss.job SET data = data || jsonb_build_object('networkWaitUntil', $3::text)
      WHERE name = $1 AND data->>'teardownId' = $2 AND state = 'created'`,
    [ENVIRONMENT_TEARDOWN_QUEUE, started.id, new Date(Date.now() + 60_000).toISOString()]);
    await runWaitingTryNow(started.id);
    await expect.poll(async () => (await service.getTeardown(started.id)).recoveryReason, { timeout: WAIT_TIME_MS })
      .toMatch(/stopped trying by itself\. Everything that costs money was already deleted; only the free network is left\. Choose "Prepare teardown again"/);
    const { rowCount } = await harness.pool.query(`SELECT 1 FROM pgboss.job WHERE name = $1 AND data->>'teardownId' = $2
      AND state = 'created'`, [ENVIRONMENT_TEARDOWN_QUEUE, started.id]);
    expect(rowCount).toBe(0);
  });

  it('reverifies a completed destroy after an ambiguous failure and resumes the post-teardown audit', async () => {
    const env = await createEnvironment('ambiguous-destroy');
    await provisionManagedService(env.id, 'applied-api');
    destroyAdapter.setFailure({ organizationId: env.organizationId, id: env.id }, 'Apply receipt lost.', { applied: true });
    const started = await (await getService()).requestTeardown(env.id, undefined, new Set(['permanent_delete']));
    await waitForTeardown(env.id, started.id, 'recovery_required');
    let release!: () => void;
    holdPostAudit = { started: () => {}, release: new Promise<void>(resolve => { release = resolve; }) };
    try {
      const response = await reconcileEnvironmentTeardown(started.id, json({ action: 'reverify_and_resume' }), getService);
      expect(response.status).toBe(202);
      await waitForTeardown(env.id, started.id, 'auditing');
    } finally {
      holdPostAudit = undefined;
      release();
    }
    await waitForTeardown(env.id, started.id, 'destroyed');
    expect(destroyAttempts.filter(id => id === env.id)).toHaveLength(1);
    expect(postAuditContexts.find(call => call.environmentId === env.id)?.destroyedResources)
      .toMatchObject([{ name: 'applied-api' }]);
  });

  it('rejects a tampered saved plan and requires fresh Protected confirmation after replan', async () => {
    const env = await createEnvironment('protected-replan', 'protected');
    const service = await getService();
    const started = await service.requestTeardown(env.id, undefined, new Set(['permanent_delete']));
    const initial = await waitForTeardown(env.id, started.id, 'awaiting_confirmation');
    const tamperedDigest = 'tampered-digest';
    await harness.pool.query('UPDATE environment_teardowns SET plan_digest = $2 WHERE id = $1', [started.id, tamperedDigest]);
    await service.confirmTeardown(started.id, env.name, tamperedDigest);
    const failed = await waitForTeardown(env.id, started.id, 'recovery_required');
    expect(failed.recoveryReason).toMatch(/integrity/);
    expect(destroyAttempts).not.toContain(env.id);

    await expect(service.reconcileEnvironmentTeardown(started.id, { action: 'replan', confirmationText: 'wrong' }))
      .rejects.toThrow(/exact Environment name/);
    const replanning = await service.reconcileEnvironmentTeardown(started.id, { action: 'replan', confirmationText: env.name });
    expect(replanning).toMatchObject({
      status: 'planning', planRef: null, planDigest: null, confirmedPlanDigest: null, recoveryReason: null, destroyPreview: null,
    });
    const fresh = await waitForTeardown(env.id, started.id, 'awaiting_confirmation');
    expect(fresh.planDigest).not.toBe(initial.planDigest);
    await expect(service.confirmTeardown(started.id, env.name, initial.planDigest)).rejects.toThrow(/digest/);
    expect(destroyAttempts).not.toContain(env.id);
    await service.confirmTeardown(started.id, env.name, fresh.planDigest);
    await waitForTeardown(env.id, started.id, 'destroyed');
  });

  it('releases the lock the user confirmed, by its lock ID only, before the teardown is prepared again', async () => {
    const env = await createEnvironment('teardown-lock-release', 'protected');
    const service = await getService();
    const started = await service.requestTeardown(env.id, undefined, new Set(['permanent_delete']));
    await waitForTeardown(env.id, started.id, 'awaiting_confirmation');
    await harness.pool.query('UPDATE environment_teardowns SET plan_digest = $2 WHERE id = $1', [started.id, 'tampered-digest']);
    await service.confirmTeardown(started.id, env.name, 'tampered-digest');
    await waitForTeardown(env.id, started.id, 'recovery_required');
    await expect(service.reconcileEnvironmentTeardown(started.id, { action: 'replan', confirmationText: env.name, releaseLockId: '12 or more' }))
      .rejects.toThrow('Send the lock ID shown in the message, digits only.');
    const before = destroyAdapter.releasedLocks.length;
    await service.reconcileEnvironmentTeardown(started.id, { action: 'replan', confirmationText: env.name, releaseLockId: '1797311077271413' });
    await waitForTeardown(env.id, started.id, 'awaiting_confirmation');
    expect(destroyAdapter.releasedLocks.slice(before)).toEqual(['1797311077271413']);
    const { rows: [entry] } = await harness.pool.query<{ details: Record<string, unknown> }>(`SELECT details FROM audit_log
      WHERE action = 'environment_teardown_recovery_requested' AND details->>'teardownId' = $1 ORDER BY id DESC LIMIT 1`, [started.id]);
    expect(entry?.details).toMatchObject({ action: 'replan', releasedLockId: '1797311077271413' });
  });

  it('blocks teardown during structural recovery_required or active deployment and attributes authenticated actors', async () => {
    const recoveryEnv = await createEnvironment('recovery-locked', 'protected');
    await provisionManagedService(recoveryEnv.id, 'locked-svc');
    const [svc] = await managedResources(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID).listForEnvironment(recoveryEnv.id);

    // A structural change in recovery_required blocks requestTeardown.
    const recoveryChangeId = randomUUID();
    await harness.pool.query(
      `INSERT INTO structural_changes (organization_id, id, environment_id, resource_id, action, status, recovery_reason)
       VALUES ($1, $2, $3, $4, 'plan_apply', 'recovery_required', 'apply interrupted')`,
      [DEFAULT_ORGANIZATION_ID, recoveryChangeId, recoveryEnv.id, svc.id],
    );
    const adminActor = { organizationId: DEFAULT_ORGANIZATION_ID, actor: 'alice-admin@example.com' };
    const adminService = cloudAuditsAndTeardown(harness.pool, harness.boss, adminActor);
    await expect(adminService.requestTeardown(recoveryEnv.id, undefined, new Set(['permanent_delete']))).rejects.toThrow(/recovery/i);

    // Clear recovery_required, request teardown (awaiting_confirmation), then introduce recovery_required before confirmTeardown.
    await harness.pool.query(`UPDATE structural_changes SET status = 'failed' WHERE id = $1`, [recoveryChangeId]);
    const requested = await adminService.requestTeardown(recoveryEnv.id, undefined, new Set(['permanent_delete']));
    const awaiting = await waitForTeardown(recoveryEnv.id, requested.id, 'awaiting_confirmation');

    await harness.pool.query(`UPDATE structural_changes SET status = 'recovery_required' WHERE id = $1`, [recoveryChangeId]);
    await expect(adminService.confirmTeardown(awaiting.id, 'recovery-locked', awaiting.planDigest)).rejects.toThrow(/recovery/i);

    // Clear recovery_required, confirm teardown cleanly, and verify authenticated actor attribution in audit_log.
    await harness.pool.query(`UPDATE structural_changes SET status = 'failed' WHERE id = $1`, [recoveryChangeId]);
    await adminService.confirmTeardown(awaiting.id, 'recovery-locked', awaiting.planDigest);
    await waitForTeardown(recoveryEnv.id, awaiting.id, 'destroyed');

    const auditReport = await adminService.requestCloudAudit(cloudTargetId);
    const { rows: auditRows } = await harness.pool.query<{ actor: string; action: string }>(
      `SELECT actor, action FROM audit_log
       WHERE organization_id = $1 AND (details->>'teardownId' = $2 OR details->>'auditId' = $3)
       ORDER BY id`,
      [DEFAULT_ORGANIZATION_ID, awaiting.id, auditReport.id],
    );
    expect(auditRows).toEqual(
      expect.arrayContaining([
        { actor: 'alice-admin@example.com', action: 'environment_teardown_requested' },
        { actor: 'alice-admin@example.com', action: 'environment_teardown_confirmed' },
        { actor: 'alice-admin@example.com', action: 'cloud_audit_requested' },
      ]),
    );
  });

  it('selects only this Environment deployment artifacts when another Environment has a same-named service and shared bucket, keeping promoted digests', async () => {
    const envA = await createEnvironment('artifact-env-a', 'standard');
    const envB = await createEnvironment('artifact-env-b', 'standard');
    const svcA = await provisionManagedService(envA.id, 'shared-web');
    // Seed a same-named service in sibling envB (same org, same project, same AR package "shared-web").
    const { rows: [svcB] } = await harness.pool.query<{ id: string }>(
      `INSERT INTO managed_resources
         (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
       VALUES ($1, $2, 'service', 'shared-web', '{}'::jsonb, '{}'::jsonb, 'healthy')
       RETURNING id`,
      [DEFAULT_ORGANIZATION_ID, envB.id],
    );

    const digestUniqueA = 'sha256:' + '1'.repeat(64);
    const digestPromotedToB = 'sha256:' + '2'.repeat(64);
    const digestBuiltByB = 'sha256:' + '3'.repeat(64);
    const imageUniqueA = `us-central1-docker.pkg.dev/soldeck-audit-teardown/soldeck/shared-web@${digestUniqueA}`;
    const imagePromotedToB = `us-central1-docker.pkg.dev/soldeck-audit-teardown/soldeck/shared-web@${digestPromotedToB}`;
    const imageBuiltByB = `us-central1-docker.pkg.dev/soldeck-audit-teardown/soldeck/shared-web@${digestBuiltByB}`;

    const depA1 = randomUUID();
    const depA2 = randomUUID();
    const depA3PromotedFromB = randomUUID();
    const depB1 = randomUUID();
    const depB2PromotedFromA = randomUUID();

    const gitSource = { sourceType: 'git_cloud_build', repo: 'acme/web', branch: 'main', buildStrategy: 'dockerfile' };
    await harness.pool.query(
      `INSERT INTO deployments
         (organization_id, environment_id, managed_resource_id, id, source_config, commit_sha, actor, status, image, staged_build_source, completed_at)
       VALUES
         ($1, $2, $3, $4, $10::jsonb, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'dev', 'succeeded', $11, $14::jsonb, clock_timestamp()),
         ($1, $2, $3, $5, $10::jsonb, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'dev', 'succeeded', $12, $15::jsonb, clock_timestamp()),
         ($1, $2, $3, $6, $16::jsonb, '', 'dev', 'succeeded', $13, NULL, clock_timestamp()),
         ($1, $7, $8, $9, $10::jsonb, 'cccccccccccccccccccccccccccccccccccccccc', 'dev', 'succeeded', $13, $17::jsonb, clock_timestamp()),
         ($1, $7, $8, $18, $19::jsonb, '', 'dev', 'succeeded', $12, NULL, clock_timestamp())`,
      [
        DEFAULT_ORGANIZATION_ID,
        envA.id,
        svcA.id,
        depA1,
        depA2,
        depA3PromotedFromB,
        envB.id,
        svcB.id,
        depB1,
        JSON.stringify(gitSource),
        imageUniqueA,
        imagePromotedToB,
        imageBuiltByB,
        JSON.stringify({
          bucket: 'shared-github-source',
          object: `soldeck-github-app/soldeck-audit-teardown/${DEFAULT_ORGANIZATION_ID}/${depA1}/src-a1.tar.gz`,
          generation: '1001',
          directory: 'acme-web',
        }),
        JSON.stringify({
          bucket: 'shared-github-source',
          object: `soldeck-github-app/soldeck-audit-teardown/${DEFAULT_ORGANIZATION_ID}/${depA2}/src-a2.tar.gz`,
          generation: '1002',
          directory: 'acme-web',
        }),
        JSON.stringify({ sourceType: 'image_digest', image: imageBuiltByB }),
        JSON.stringify({
          bucket: 'shared-github-source',
          object: `soldeck-github-app/soldeck-audit-teardown/${DEFAULT_ORGANIZATION_ID}/${depB1}/src-b1.tar.gz`,
          generation: '2001',
          directory: 'acme-web',
        }),
        depB2PromotedFromA,
        JSON.stringify({ sourceType: 'image_digest', image: imagePromotedToB }),
      ],
    );

    const started = await (await getService()).requestTeardown(envA.id, undefined, new Set(['permanent_delete']));
    const finished = await waitForTeardown(envA.id, started.id, 'destroyed');

    const cleanupCall = auditAdapter.artifactCleanupCalls.find(call => call.environmentId === envA.id);
    expect(cleanupCall).toBeDefined();
    // Only envA's git_cloud_build deployments are targeted (not depA3 image_digest, not envB's deployments).
    expect(cleanupCall!.images.map(image => image.tag).sort()).toEqual([depA1, depA2].sort());
    expect(cleanupCall!.sourceArchives.map(archive => archive.object).sort()).toEqual([
      `soldeck-github-app/soldeck-audit-teardown/${DEFAULT_ORGANIZATION_ID}/${depA1}/src-a1.tar.gz`,
      `soldeck-github-app/soldeck-audit-teardown/${DEFAULT_ORGANIZATION_ID}/${depA2}/src-a2.tar.gz`,
    ].sort());
    expect(cleanupCall!.sourceArchives.map(archive => archive.generation).sort()).toEqual(['1001', '1002']);
    expect(cleanupCall!.referencedImageDigests).toContain(imagePromotedToB);
    expect(cleanupCall!.referencedImageDigests).not.toContain(imageUniqueA);

    // Promoted digest is kept and listed in postAuditItems without failing teardown.
    expect(finished.status).toBe('destroyed');
    expect(finished.remainingBillableCount).toBe(0);
    expect(finished.postAuditItems).toEqual([
      expect.objectContaining({
        resourceType: 'service',
        nativeName: imagePromotedToB,
        billable: false,
        driftOrOrphan: false,
        notes: expect.stringMatching(/Kept:/),
      }),
    ]);
  });

  it('fails teardown and lists artifact cleanup errors in postAuditItems when artifacts cannot be deleted', async () => {
    const env = await createEnvironment('artifact-fail-env', 'standard');
    const svc = await provisionManagedService(env.id, 'fail-api');
    const depId = randomUUID();
    const digest = 'sha256:' + '4'.repeat(64);
    await harness.pool.query(
      `INSERT INTO deployments
         (organization_id, environment_id, managed_resource_id, id, source_config, commit_sha, actor, status, image, completed_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, 'dddddddddddddddddddddddddddddddddddddddd', 'dev', 'succeeded', $6, clock_timestamp())`,
      [
        DEFAULT_ORGANIZATION_ID,
        env.id,
        svc.id,
        depId,
        JSON.stringify({ sourceType: 'git_cloud_build', repo: 'acme/api', branch: 'main', buildStrategy: 'dockerfile' }),
        `us-central1-docker.pkg.dev/soldeck-audit-teardown/soldeck/fail-api@${digest}`,
      ],
    );

    const artifactName = `us-central1-docker.pkg.dev/soldeck-audit-teardown/soldeck/fail-api:${depId}`;
    auditAdapter.setArtifactCleanupResult(
      { organizationId: DEFAULT_ORGANIZATION_ID, id: env.id },
      {
        removedCount: 0,
        leftoverItems: [{
          resourceType: 'service',
          nativeName: artifactName,
          region: 'us-central1',
          ownership: 'managed',
          billable: true,
          driftOrOrphan: true,
          environmentId: env.id,
          notes: 'Could not delete Artifact Registry image tag during teardown: Permission denied (artifactregistry.tags.delete).',
        }],
      },
    );

    const started = await (await getService()).requestTeardown(env.id, undefined, new Set(['permanent_delete']));
    const failed = await waitForTeardown(env.id, started.id, 'failed');
    expect(failed.remainingBillableCount).toBe(1);
    expect(failed.postAuditItems).toEqual([
      expect.objectContaining({
        nativeName: artifactName,
        billable: true,
        notes: expect.stringMatching(/Permission denied/),
      }),
    ]);
  });

  it('never cleans up artifacts before destroy succeeds (awaiting confirmation or failed destroy)', async () => {
    // 1. Protected environment awaiting confirmation must not clean up artifacts.
    const protectedEnv = await createEnvironment('artifact-protected-hold', 'protected');
    const svc1 = await provisionManagedService(protectedEnv.id, 'hold-api');
    await harness.pool.query(
      `INSERT INTO deployments
         (organization_id, environment_id, managed_resource_id, id, source_config, commit_sha, actor, status, image, completed_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', 'dev', 'succeeded', $6, clock_timestamp())`,
      [
        DEFAULT_ORGANIZATION_ID,
        protectedEnv.id,
        svc1.id,
        randomUUID(),
        JSON.stringify({ sourceType: 'git_cloud_build', repo: 'acme/hold', branch: 'main', buildStrategy: 'dockerfile' }),
        `us-central1-docker.pkg.dev/soldeck-audit-teardown/soldeck/hold-api@sha256:${'5'.repeat(64)}`,
      ],
    );
    const requested = await (await getService()).requestTeardown(protectedEnv.id, undefined, new Set(['permanent_delete']));
    await waitForTeardown(protectedEnv.id, requested.id, 'awaiting_confirmation');
    expect(auditAdapter.artifactCleanupCalls.filter(call => call.environmentId === protectedEnv.id)).toHaveLength(0);

    // 2. Failed destroy (recovery_required) must not clean up artifacts.
    const failDestroyEnv = await createEnvironment('artifact-failed-destroy', 'standard');
    const svc2 = await provisionManagedService(failDestroyEnv.id, 'broken-api');
    await harness.pool.query(
      `INSERT INTO deployments
         (organization_id, environment_id, managed_resource_id, id, source_config, commit_sha, actor, status, image, completed_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, 'ffffffffffffffffffffffffffffffffffffffff', 'dev', 'succeeded', $6, clock_timestamp())`,
      [
        DEFAULT_ORGANIZATION_ID,
        failDestroyEnv.id,
        svc2.id,
        randomUUID(),
        JSON.stringify({ sourceType: 'git_cloud_build', repo: 'acme/broken', branch: 'main', buildStrategy: 'dockerfile' }),
        `us-central1-docker.pkg.dev/soldeck-audit-teardown/soldeck/broken-api@sha256:${'6'.repeat(64)}`,
      ],
    );
    destroyAdapter.setFailure(
      { organizationId: DEFAULT_ORGANIZATION_ID, id: failDestroyEnv.id },
      'OpenTofu destroy failed on VPC deletion.',
      { applied: false },
    );
    try {
      const started = await (await getService()).requestTeardown(failDestroyEnv.id, undefined, new Set(['permanent_delete']));
      await waitForTeardown(failDestroyEnv.id, started.id, 'recovery_required');
      expect(auditAdapter.artifactCleanupCalls.filter(call => call.environmentId === failDestroyEnv.id)).toHaveLength(0);
    } finally {
      destroyAdapter.setFailure({ organizationId: DEFAULT_ORGANIZATION_ID, id: failDestroyEnv.id }, null);
    }
  });

  it('persists deployment artifacts across a worker crash in auditing and still cleans them on retry after deployments cascade-delete', async () => {
    const env = await createEnvironment('artifact-crash-retry', 'standard');
    const svc = await provisionManagedService(env.id, 'crash-api');
    const depId = randomUUID();
    const digest = 'sha256:' + '7'.repeat(64);
    const archiveObject = `soldeck-github-app/soldeck-audit-teardown/${DEFAULT_ORGANIZATION_ID}/${depId}/crash.tar.gz`;

    await harness.pool.query(
      `INSERT INTO deployments
         (organization_id, environment_id, managed_resource_id, id, source_config, commit_sha, actor, status, image, staged_build_source, completed_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, '1234567890abcdef1234567890abcdef12345678', 'dev', 'succeeded', $6, $7::jsonb, clock_timestamp())`,
      [
        DEFAULT_ORGANIZATION_ID,
        env.id,
        svc.id,
        depId,
        JSON.stringify({ sourceType: 'git_cloud_build', repo: 'acme/crash', branch: 'main', buildStrategy: 'dockerfile' }),
        `us-central1-docker.pkg.dev/soldeck-audit-teardown/soldeck/crash-api@${digest}`,
        JSON.stringify({
          bucket: 'shared-github-source',
          object: archiveObject,
          generation: '5555',
          directory: 'acme-crash',
        }),
      ],
    );

    let auditStarted!: () => void;
    const auditStartedPromise = new Promise<void>(resolve => { auditStarted = resolve; });
    let releaseAudit!: () => void;
    const releaseAuditPromise = new Promise<void>(resolve => { releaseAudit = resolve; });
    holdPostAudit = { started: auditStarted, release: releaseAuditPromise };

    const started = await (await getService()).requestTeardown(env.id, undefined, new Set(['permanent_delete']));
    await auditStartedPromise;

    // Confirm managed_resources and cascaded deployments are already gone from Postgres.
    const { rowCount: remainingDeps } = await harness.pool.query(
      'SELECT 1 FROM deployments WHERE organization_id = $1 AND environment_id = $2',
      [DEFAULT_ORGANIZATION_ID, env.id],
    );
    expect(remainingDeps).toBe(0);

    // Expire worker lease to simulate crash during auditing, then re-deliver job.
    await harness.pool.query(
      `UPDATE environment_teardowns SET worker_lease_expires_at = clock_timestamp() - interval '1 second'
       WHERE organization_id = $1 AND id = $2`,
      [DEFAULT_ORGANIZATION_ID, started.id],
    );
    holdPostAudit = undefined;
    releaseAudit();
    await harness.boss.send(ENVIRONMENT_TEARDOWN_QUEUE, { organizationId: DEFAULT_ORGANIZATION_ID, teardownId: started.id });

    await waitForTeardown(env.id, started.id, 'destroyed');
    const calls = auditAdapter.artifactCleanupCalls.filter(call => call.environmentId === env.id);
    expect(calls).toHaveLength(2);
    // Retry attempt still received the exact persisted image and source archive!
    expect(calls[1].images).toEqual([
      expect.objectContaining({ deploymentId: depId, packageName: 'crash-api', tag: depId, digest }),
    ]);
    expect(calls[1].sourceArchives).toEqual([
      expect.objectContaining({ deploymentId: depId, bucket: 'shared-github-source', object: archiveObject, generation: '5555' }),
    ]);
  });

  it('requests tfstate bucket object cleanup with exact environment paths only after successful destroy and surfaces leftovers in post-audit', async () => {
    const env = await createEnvironment('state-cleanup-env', 'standard');
    await provisionManagedService(env.id, 'state-api');

    const started = await (await getService()).requestTeardown(env.id, undefined, new Set(['permanent_delete']));
    await waitForTeardown(env.id, started.id, 'destroyed');

    const calls = auditAdapter.artifactCleanupCalls.filter(call => call.environmentId === env.id);
    expect(calls).toHaveLength(1);
    expect(calls[0].stateObjects).toEqual({
      exactObjects: [
        `soldeck/${DEFAULT_ORGANIZATION_ID}/${env.id}/default.tfstate`,
        `soldeck/${DEFAULT_ORGANIZATION_ID}/${env.id}/default.tflock`,
        `soldeck-artifacts/iam-ledger/${DEFAULT_ORGANIZATION_ID}/${env.id}/soldeck-audit-teardown.json`,
        `soldeck/${DEFAULT_ORGANIZATION_ID}/${env.id}/install.json`,
        `soldeck/${DEFAULT_ORGANIZATION_ID}/${env.id}/records.json`,
      ],
      prefixes: [
        `soldeck-artifacts/plans/${DEFAULT_ORGANIZATION_ID}/${env.id}/soldeck-audit-teardown/`,
      ],
    });

    // Leftover state objects returned by cleanup reach postAuditItems and fail teardown.
    const leftoverEnv = await createEnvironment('state-leftover-env', 'standard');
    await provisionManagedService(leftoverEnv.id, 'state-fail-api');
    const leftoverStatePath = `gs://soldeck-tfstate/soldeck/${DEFAULT_ORGANIZATION_ID}/${leftoverEnv.id}/default.tfstate`;
    auditAdapter.setArtifactCleanupResult(
      { organizationId: DEFAULT_ORGANIZATION_ID, id: leftoverEnv.id },
      {
        removedCount: 0,
        leftoverItems: [{
          resourceType: 'bucket',
          artifactKind: 'state_object',
          nativeName: leftoverStatePath,
          region: 'us-central1',
          ownership: 'managed',
          billable: true,
          driftOrOrphan: true,
          environmentId: leftoverEnv.id,
          notes: 'Could not delete OpenTofu state object during teardown: Permission denied (storage.objects.delete).',
        }],
      },
    );

    const startedFail = await (await getService()).requestTeardown(leftoverEnv.id, undefined, new Set(['permanent_delete']));
    const failed = await waitForTeardown(leftoverEnv.id, startedFail.id, 'failed');
    expect(failed.remainingBillableCount).toBe(1);
    expect(failed.postAuditItems).toEqual([
      expect.objectContaining({
        resourceType: 'bucket',
        artifactKind: 'state_object',
        nativeName: leftoverStatePath,
        billable: true,
        notes: expect.stringMatching(/OpenTofu state object/),
      }),
    ]);
  });
});

describe('the deletion protection refusal of a teardown', () => {
  it('names every protected database, with grammar that agrees with how many', async () => {
    const { deletionProtectionConsentRequired, teardownDatabaseWords } = await import('../packages/core/src/database-deletion');
    expect(deletionProtectionConsentRequired(['a-db', 'b-db', 'c-db'], true)).toBe('Databases a-db, b-db and c-db have deletion protection on. '
      + 'Nothing was deleted. Confirm that Soldeck turns deletion protection off and deletes them with this teardown '
      + '(the checkbox in the dialog, or "turnOffDeletionProtection" in an API request).');
    expect(teardownDatabaseWords(['one'])).toEqual({ names: 'one', their: 'its', Their: 'Its' });
    expect(teardownDatabaseWords(['one', 'two'])).toEqual({ names: 'one and two', their: 'their', Their: 'Their' });
  });
});
