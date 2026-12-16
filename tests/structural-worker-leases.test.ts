/**
 * The structural worker holds no database transaction while OpenTofu runs. It claims a change with a
 * lease in a short transaction, renews the lease while OpenTofu runs, and records the outcome in a
 * second short transaction only while the lease is still its own. Requests that would change the
 * project or the environment still answer `waiting_for_change` while the lease stands.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../packages/core/src/actor';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import {
  StructuralApplyReconciliationError, type OpenTofuEnvironment, type PlannedResource,
} from '../packages/core/src/managed-resources';
import { isWaitingForChangeError, type WaitingForChangeError } from '../packages/core/src/waiting-for-change';
import { applications, cloudTargets, DEFAULT_ORGANIZATION_ID, managedResources, runStructuralWorker } from '../packages/db/src/index';
import { reconcileStuckChanges } from '../packages/db/src/internal/structural-change-records';
import { replaceRecordsCopyWithDatabase } from '../packages/db/src/records-copy-answers';
import { firstChangeAfterRecords } from '../packages/db/src/records-rebuild';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

const actor: ActorContext = { organizationId: DEFAULT_ORGANIZATION_ID, actor: 'you@example.com', googleEmail: 'you@example.com' };
const SERVICE = { port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 1, ingress: 'private', computeDriver: 'cloud_run' };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

/** OpenTofu that can be held inside a plan or an apply until the test lets it go, and fail an apply once. */
class HeldTofu extends FakeOpenTofuExecutionAdapter {
  planCalls = 0;
  applyCalls = 0;
  holdPlan = false;
  holdApply = false;
  readonly planStarted = deferred();
  readonly applyStarted = deferred();
  readonly releasePlan = deferred();
  readonly releaseApply = deferred();
  failApplyOnce: Error | null = null;

  override async planEnvironment(environment: OpenTofuEnvironment, resources: readonly PlannedResource[]) {
    this.planCalls += 1;
    this.planStarted.resolve();
    if (this.holdPlan) await this.releasePlan.promise;
    return super.planEnvironment(environment, resources);
  }

  override async applyEnvironment(environment: OpenTofuEnvironment, planRef: string) {
    this.applyCalls += 1;
    this.applyStarted.resolve();
    if (this.holdApply) await this.releaseApply.promise;
    const failure = this.failApplyOnce;
    if (failure) {
      this.failApplyOnce = null;
      throw failure;
    }
    return super.applyEnvironment(environment, planRef);
  }
}

/** A throw-away database with one project and one environment that applies its changes without review. */
async function setup(projectId: string, { reviewChanges = false } = {}) {
  const harness = await createHarness();
  harness.pool.options.max = 6;
  try {
    const target = await harness.targets.register({ projectId, displayName: 'Shop', defaultRegion: 'us-central1' });
    await harness.pool.query("UPDATE cloud_targets SET status = 'healthy' WHERE id = $1", [target.id]);
    const workspace = applications(harness.pool, actor);
    const app = await workspace.createApplication({ name: 'shop' });
    const environment = await workspace.createEnvironment(app.id,
      { name: 'staging', protectionTier: 'standard', cloudTargetId: target.id, reviewChanges }, new Set(['review_changes_off']));
    const resources = managedResources(harness.pool, harness.boss, actor);
    const change = async (name = 'web') => (await resources.upsertService(environment.id, { name, ...SERVICE })).change;
    const row = async (id: string) => (await harness.pool.query<{
      status: string; token: string | null; expiresAt: Date | null; live: boolean | null;
    }>(`SELECT status, worker_lease_token AS token, worker_lease_expires_at AS "expiresAt",
        worker_lease_expires_at > clock_timestamp() AS live FROM structural_changes WHERE id = $1`, [id])).rows[0]!;
    return { ...harness, targetId: target.id, environmentId: environment.id, workspace, change, row };
  } catch (error) {
    await harness.close();
    throw error;
  }
}

async function expectWaitingFor(changeId: string, request: () => Promise<unknown>) {
  const error = await request().then(() => null, failure => failure as unknown);
  expect(isWaitingForChangeError(error)).toBe(true);
  expect((error as WaitingForChangeError).running).toMatchObject({ kind: 'change', id: changeId });
}

describe('the structural worker lease', () => {
  it('holds no transaction, row lock or pooled connection while OpenTofu plans and applies; requests still wait for it', async () => {
    const context = await setup('lease-no-lock');
    const { pool, boss, environmentId, row } = context;
    try {
      const tofu = new HeldTofu();
      tofu.holdPlan = true;
      tofu.holdApply = true;
      const change = await context.change();
      await runStructuralWorker(pool, boss, tofu);

      const nothingHeld = async (status: string) => {
        // The worker holds the change with its lease only.
        expect(await row(change.id)).toMatchObject({ status, live: true });
        expect(pool.totalCount - pool.idleCount).toBe(0);
        const { rows: [{ open }] } = await pool.query<{ open: number }>(`SELECT count(*)::int AS open FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND state LIKE 'idle in transaction%'`);
        expect(open).toBe(0);
        // Another connection takes the rows the worker used to keep locked, without waiting.
        const other = await pool.connect();
        try {
          await other.query('BEGIN');
          await other.query(`SELECT 1 FROM environments e
            JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
            WHERE e.id = $1 FOR UPDATE OF e, ct NOWAIT`, [environmentId]);
          await other.query('SELECT 1 FROM structural_changes WHERE id = $1 FOR UPDATE NOWAIT', [change.id]);
          await other.query('ROLLBACK');
        } finally {
          other.release();
        }
        // A request that would change the project or the environment waits for the change, as before.
        await expectWaitingFor(change.id, () => cloudTargets(pool, boss, actor).rename(context.targetId, 'Shop 2'));
        await expectWaitingFor(change.id, () => context.workspace.renameEnvironment(environmentId, { name: 'staging-2' }));
      };

      await tofu.planStarted.promise;
      await nothingHeld('planning');
      tofu.releasePlan.resolve();
      await tofu.applyStarted.promise;
      await nothingHeld('applying');
      tofu.releaseApply.resolve();

      await expect.poll(async () => (await row(change.id)).status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
      expect(await row(change.id)).toMatchObject({ token: null, expiresAt: null });
      expect([tofu.planCalls, tofu.applyCalls]).toEqual([1, 1]);
      // Once it is done, the same requests go through.
      await expect(cloudTargets(pool, boss, actor).rename(context.targetId, 'Shop 2')).resolves.toMatchObject({ displayName: 'Shop 2' });
    } finally {
      await context.close();
    }
  });

  it('a delivery while another run holds the change runs nothing and is tried again after that lease', async () => {
    const context = await setup('lease-contention');
    const { pool, boss, row } = context;
    try {
      const tofu = new HeldTofu();
      const change = await context.change();
      // Another run holds the change.
      await pool.query(`UPDATE structural_changes SET worker_lease_token = gen_random_uuid(),
        worker_lease_expires_at = clock_timestamp() + interval '5 minutes' WHERE id = $1`, [change.id]);
      await runStructuralWorker(pool, boss, tofu);

      const jobs = async () => (await pool.query<{ state: string; later: boolean }>(`SELECT state,
          start_after > now() + interval '4 minutes' AS later
        FROM pgboss.job WHERE name = 'structural-change' AND data->>'changeId' = $1 ORDER BY created_on`, [change.id])).rows;
      await expect.poll(jobs, { timeout: WAIT_TIME_MS }).toEqual([
        { state: 'completed', later: false }, { state: 'created', later: true },
      ]);
      expect(tofu.planCalls).toBe(0);
      expect(await row(change.id)).toMatchObject({ status: 'planning', live: true });

      // That run stopped: its lease runs out, and the retry takes the change over.
      await pool.query(`UPDATE structural_changes SET worker_lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [change.id]);
      await pool.query(`UPDATE pgboss.job SET start_after = now() WHERE name = 'structural-change' AND state = 'created'`);
      await expect.poll(async () => (await row(change.id)).status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
      expect([tofu.planCalls, tofu.applyCalls]).toEqual([1, 1]);
    } finally {
      await context.close();
    }
  });

  it('a run that lost its lease while OpenTofu ran records nothing', async () => {
    const context = await setup('lease-fenced');
    const { pool, boss, row } = context;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const tofu = new HeldTofu();
      tofu.holdApply = true;
      const change = await context.change();
      await runStructuralWorker(pool, boss, tofu);
      await tofu.applyStarted.promise;

      const entries = async () => (await pool.query<{ action: string }>(
        `SELECT action FROM audit_log WHERE details->>'changeId' = $1 ORDER BY id`, [change.id])).rows.map(entry => entry.action);
      const before = await entries();
      // Another run takes the change over while this one's apply is still running.
      const { rows: [{ token: thief }] } = await pool.query<{ token: string }>(`UPDATE structural_changes
        SET worker_lease_token = gen_random_uuid(), worker_lease_expires_at = clock_timestamp() + interval '5 minutes'
        WHERE id = $1 RETURNING worker_lease_token AS token`, [change.id]);
      tofu.releaseApply.resolve();

      await expect.poll(() => warn.mock.calls.some(([message]) => String(message).includes(change.id)), { timeout: WAIT_TIME_MS })
        .toBe(true);
      expect(await row(change.id)).toMatchObject({ status: 'applying', token: thief });
      expect(await entries()).toEqual(before);
      expect(before).not.toContain('structural_change_applied');
      const { rows: [resource] } = await pool.query<{ status: string; applied: boolean }>(`SELECT status,
        applied_spec IS NOT NULL AS applied FROM managed_resources WHERE id = $1`, [change.resourceId]);
      expect(resource).toMatchObject({ applied: false });
      expect(resource!.status).not.toBe('healthy');
    } finally {
      warn.mockRestore();
      await context.close();
    }
  });

  it('renews its lease while OpenTofu runs', async () => {
    const context = await setup('lease-renewed');
    const { pool, boss, row } = context;
    try {
      const tofu = new HeldTofu();
      tofu.holdPlan = true;
      const change = await context.change();
      await runStructuralWorker(pool, boss, tofu, undefined, { leaseSeconds: 2, renewEveryMs: 200 });
      await tofu.planStarted.promise;
      const first = await row(change.id);
      expect(first).toMatchObject({ status: 'planning', live: true });

      // Past the first lease's end, the lease is still live: it was renewed.
      await expect.poll(async () => (await pool.query<{ renewed: boolean }>(`SELECT clock_timestamp() > $2::timestamptz + interval '1 second'
          AND worker_lease_expires_at > clock_timestamp() AND worker_lease_token = $3 AS renewed
        FROM structural_changes WHERE id = $1`, [change.id, first.expiresAt, first.token])).rows[0]!.renewed,
      { timeout: WAIT_TIME_MS }).toBe(true);

      tofu.releasePlan.resolve();
      await expect.poll(async () => (await row(change.id)).status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
      expect(await row(change.id)).toMatchObject({ token: null, expiresAt: null });
    } finally {
      await context.close();
    }
  });

  it('the sweep for stuck changes leaves a leased change alone and takes it once the lease ran out', async () => {
    const context = await setup('lease-sweep');
    const { pool, workspace, row } = context;
    try {
      const other = await workspace.createEnvironment((await workspace.createApplication({ name: 'other' })).id,
        { name: 'prod', protectionTier: 'standard', cloudTargetId: context.targetId, reviewChanges: false }, new Set(['review_changes_off']));
      // No worker and no job: only the lease says a run holds these changes.
      const stuck = async (environmentId: string, status: string) => {
        const { rows: [resource] } = await pool.query<{ id: string }>(`INSERT INTO managed_resources
          (organization_id, environment_id, resource_type, name, spec, status) VALUES ($1, $2, 'database', 'orders-db', '{}', 'pending')
          RETURNING id`, [DEFAULT_ORGANIZATION_ID, environmentId]);
        const { rows: [change] } = await pool.query<{ id: string }>(`INSERT INTO structural_changes
          (organization_id, environment_id, resource_id, action, status, plan_ref, created_at, worker_lease_token, worker_lease_expires_at)
          VALUES ($1, $2, $3, 'plan_apply', $4, 'plan-1', clock_timestamp() - interval '1 hour', gen_random_uuid(),
            clock_timestamp() + interval '5 minutes') RETURNING id`, [DEFAULT_ORGANIZATION_ID, environmentId, resource!.id, status]);
        return change!.id;
      };
      const applying = await stuck(context.environmentId, 'applying');
      const planning = await stuck(other.id, 'planning');

      await reconcileStuckChanges(pool, DEFAULT_ORGANIZATION_ID, context.environmentId);
      await reconcileStuckChanges(pool, DEFAULT_ORGANIZATION_ID, other.id);
      expect(await row(applying)).toMatchObject({ status: 'applying', live: true });
      expect(await row(planning)).toMatchObject({ status: 'planning', live: true });

      await pool.query(`UPDATE structural_changes SET worker_lease_expires_at = clock_timestamp() - interval '1 second'
        WHERE id = ANY($1::uuid[])`, [[applying, planning]]);
      await reconcileStuckChanges(pool, DEFAULT_ORGANIZATION_ID, context.environmentId);
      await reconcileStuckChanges(pool, DEFAULT_ORGANIZATION_ID, other.id);
      expect(await row(applying)).toMatchObject({ status: 'recovery_required', token: null, expiresAt: null });
      expect(await row(planning)).toMatchObject({ status: 'failed', token: null, expiresAt: null });
    } finally {
      await context.close();
    }
  });

  it('review turned on while the plan was made holds the change for approval', async () => {
    const context = await setup('lease-review');
    const { pool, boss, environmentId, row } = context;
    try {
      const tofu = new HeldTofu();
      tofu.holdPlan = true;
      const change = await context.change();
      await runStructuralWorker(pool, boss, tofu);
      await tofu.planStarted.promise;
      // The page's request waits for the running change ...
      await expectWaitingFor(change.id, () => context.workspace.setReviewChanges(environmentId, true));
      // ... and whatever turns review on meanwhile is still read when the plan is recorded.
      await pool.query('UPDATE environments SET review_changes = true WHERE id = $1', [environmentId]);
      tofu.releasePlan.resolve();

      await expect.poll(async () => (await row(change.id)).status, { timeout: WAIT_TIME_MS }).toBe('awaiting_confirmation');
      expect(await row(change.id)).toMatchObject({ token: null, expiresAt: null });
      expect(tofu.applyCalls).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('gives the change back at once when an apply is tried again', async () => {
    const context = await setup('lease-retry');
    const { pool, boss, row } = context;
    try {
      const tofu = new HeldTofu();
      tofu.failApplyOnce = new StructuralApplyReconciliationError('A follow-up step did not finish: network.');
      const change = await context.change();
      await runStructuralWorker(pool, boss, tofu);

      // The queued apply takes the change over at once, not after the lease would have run out.
      await expect.poll(async () => (await row(change.id)).status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
      expect(tofu.applyCalls).toBe(2);
      expect(await row(change.id)).toMatchObject({ token: null, expiresAt: null });
      const { rows: [{ later }] } = await pool.query<{ later: number }>(`SELECT count(*)::int AS later FROM pgboss.job
        WHERE name = 'structural-change' AND data->>'changeId' = $1 AND start_after > now() + interval '1 minute'`, [change.id]);
      expect(later).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('records an unavailable external database error directly during plan and apply claims without locking for recovery', async () => {
    const context = await setup('lease-ext-db', { reviewChanges: true });
    const { pool, boss, targetId, environmentId, row } = context;
    try {
      const resources = managedResources(pool, boss, actor);
      const insertExternalDb = async (nativeName: string) => {
        const { rows: [db] } = await pool.query<{ id: string }>(`INSERT INTO external_resources
          (organization_id, cloud_target_id, resource_type, native_name, region, status, metadata)
          VALUES ($1, $2, 'database', $3, 'us-central1', 'healthy', '{"databaseVersion":"POSTGRES_16"}'::jsonb)
          RETURNING id`, [DEFAULT_ORGANIZATION_ID, targetId, nativeName]);
        return db!.id;
      };

      // Plan claim: external database disappears before the worker claims the queued plan.
      const dbPlanId = await insertExternalDb('ext-plan-db');
      const planChange = (await resources.upsertService(environmentId, {
        name: 'web-plan', ...SERVICE, externalDatabaseIds: [dbPlanId],
      })).change;
      await pool.query('DELETE FROM external_resources WHERE id = $1', [dbPlanId]);

      const tofu = new HeldTofu();
      await runStructuralWorker(pool, boss, tofu);
      await expect.poll(async () => (await row(planChange.id)).status, { timeout: WAIT_TIME_MS }).toBe('failed');
      const { rows: [planRow] } = await pool.query<{ error_message: string | null }>(
        'SELECT error_message FROM structural_changes WHERE id = $1', [planChange.id]);
      expect(planRow!.error_message).toContain('Some external databases are unavailable.');
      expect(await row(planChange.id)).toMatchObject({ token: null, expiresAt: null });
      expect(tofu.planCalls).toBe(0);

      // Apply claim: plan succeeds, then external database disappears before apply is claimed.
      const dbApplyId = await insertExternalDb('ext-apply-db');
      const applyChange = (await resources.upsertService(environmentId, {
        name: 'web-apply', ...SERVICE, externalDatabaseIds: [dbApplyId],
      })).change;
      await expect.poll(async () => (await row(applyChange.id)).status, { timeout: WAIT_TIME_MS }).toBe('awaiting_confirmation');
      const awaiting = await resources.getChange(applyChange.id);
      await pool.query('DELETE FROM external_resources WHERE id = $1', [dbApplyId]);
      await resources.confirmChange(applyChange.id, { step: 'change', previewToken: awaiting.previewToken! });

      await expect.poll(async () => (await row(applyChange.id)).status, { timeout: WAIT_TIME_MS }).toBe('failed');
      const { rows: [applyRow] } = await pool.query<{ error_message: string | null }>(
        'SELECT error_message FROM structural_changes WHERE id = $1', [applyChange.id]);
      expect(applyRow!.error_message).toContain('Some external databases are unavailable.');
      expect(await row(applyChange.id)).toMatchObject({ token: null, expiresAt: null });
      expect(tofu.applyCalls).toBe(0);

      // Retried apply claim: first apply ran and asked to retry, then external database disappears before the retry claims.
      // `attempted_specs` keeps the spec so later plans still know an earlier attempt may have written to Google Cloud.
      const dbRetryId = await insertExternalDb('ext-retry-db');
      const retryChange = (await resources.upsertService(environmentId, {
        name: 'web-retry', ...SERVICE, externalDatabaseIds: [dbRetryId],
      })).change;
      await expect.poll(async () => (await row(retryChange.id)).status, { timeout: WAIT_TIME_MS }).toBe('awaiting_confirmation');
      const awaitingRetry = await resources.getChange(retryChange.id);
      tofu.failApplyOnce = new StructuralApplyReconciliationError('Follow-up step failed: network.');
      tofu.holdApply = true;
      await resources.confirmChange(retryChange.id, { step: 'change', previewToken: awaitingRetry.previewToken! });
      await tofu.applyStarted.promise;
      await pool.query('DELETE FROM external_resources WHERE id = $1', [dbRetryId]);
      tofu.releaseApply.resolve();

      await expect.poll(async () => (await row(retryChange.id)).status, { timeout: WAIT_TIME_MS }).toBe('failed');
      const { rows: [retryResource] } = await pool.query<{ attempts: number }>(
        'SELECT jsonb_array_length(attempted_specs)::int AS attempts FROM managed_resources WHERE id = $1', [retryChange.resourceId]);
      expect(retryResource!.attempts).toBe(1);
    } finally {
      await context.close();
    }
  });

  it('replacing a newer records copy waits while an apply is leased, preserving review on the next change', async () => {
    const context = await setup('lease-records-copy');
    const { pool, boss, environmentId, row } = context;
    try {
      const tofu = new HeldTofu();
      tofu.holdApply = true;
      const change = await context.change();
      await runStructuralWorker(pool, boss, tofu);
      await tofu.applyStarted.promise;

      await pool.query(`INSERT INTO environment_records_copies (organization_id, environment_id, problem)
        VALUES ($1, $2, $3::jsonb)`, [DEFAULT_ORGANIZATION_ID, environmentId, JSON.stringify({
        code: 'copy_newer_than_database', bucketGeneration: '42', bucketWrittenAt: '2026-05-01T00:00:00.000Z',
      })]);

      await expectWaitingFor(change.id, () =>
        replaceRecordsCopyWithDatabase(pool, actor, environmentId, { bucketGeneration: '42', confirmation: 'staging' }));

      tofu.releaseApply.resolve();
      await expect.poll(async () => (await row(change.id)).status, { timeout: WAIT_TIME_MS }).toBe('succeeded');

      await replaceRecordsCopyWithDatabase(pool, actor, environmentId, { bucketGeneration: '42', confirmation: 'staging' });
      expect(await firstChangeAfterRecords(pool, DEFAULT_ORGANIZATION_ID, environmentId)).toBe('replaced');
    } finally {
      await context.close();
    }
  });

  it('disconnecting an unreachable project waits while an apply is leased', async () => {
    const projectId = 'lease-unreachable';
    const context = await setup(projectId);
    const { pool, boss, targetId, row } = context;
    try {
      const tofu = new HeldTofu();
      tofu.holdApply = true;
      const change = await context.change();
      await runStructuralWorker(pool, boss, tofu);
      await tofu.applyStarted.promise;

      await pool.query(`INSERT INTO account_project_reach (account, project_id, reachable, checked_at, seen_at)
        VALUES ($1, $2, false, clock_timestamp(), clock_timestamp())`, ['you@example.com', projectId]);
      const hiddenActor: ActorContext = { ...actor, hiddenCloudTargetIds: [targetId] };
      const probe = { async readProject() { return { state: 'NOT_VISIBLE' as const, deleteTime: null }; } };

      const error = await cloudTargets(pool, boss, hiddenActor)
        .disconnectUnreachable(projectId, { probe })
        .then(() => null, failure => failure as unknown);
      expect(isWaitingForChangeError(error)).toBe(true);
      const { rows: [stillConnected] } = await pool.query<{ connected: boolean }>(
        'SELECT disconnected_at IS NULL AS connected FROM cloud_targets WHERE id = $1', [targetId]);
      expect(stillConnected!.connected).toBe(true);

      tofu.releaseApply.resolve();
      await expect.poll(async () => (await row(change.id)).status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    } finally {
      await context.close();
    }
  });

  it('a request while recovery holds a lease names the change in waiting_for_change', async () => {
    const context = await setup('lease-recovery-wait');
    const { pool, boss, targetId, environmentId } = context;
    try {
      const { rows: [resource] } = await pool.query<{ id: string }>(`INSERT INTO managed_resources
        (organization_id, environment_id, resource_type, name, spec, status) VALUES ($1, $2, 'service', 'api', '{}', 'pending')
        RETURNING id`, [DEFAULT_ORGANIZATION_ID, environmentId]);
      const { rows: [change] } = await pool.query<{ id: string }>(`INSERT INTO structural_changes
        (organization_id, environment_id, resource_id, action, status, plan_ref, worker_lease_token, worker_lease_expires_at)
        VALUES ($1, $2, $3, 'plan_apply', 'recovery_required', 'plan-1', gen_random_uuid(), clock_timestamp() + interval '5 minutes')
        RETURNING id`, [DEFAULT_ORGANIZATION_ID, environmentId, resource!.id]);

      await expectWaitingFor(change!.id, () => cloudTargets(pool, boss, actor).rename(targetId, 'Shop 2'));
    } finally {
      await context.close();
    }
  });
});
