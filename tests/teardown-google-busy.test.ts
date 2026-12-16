/**
 * A teardown Google was too busy to answer (a per-minute quota, HTTP 429, also after the read's own short
 * retries; seen live when two teardowns ran in one project within minutes) runs the same step again a
 * minute later, a few times, before it stops and asks the user. And a teardown that stopped before its
 * check of what is left never reports "0 billable resources left": it reports that nothing was checked.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listEnvironmentTeardowns, requestEnvironmentTeardown } from '../apps/web/src/audit-teardown-api';
import {
  TEARDOWN_GOOGLE_BUSY_RETRIES, type EnvironmentDestroyContext, type EnvironmentTeardownRun, type PostTeardownAuditContext,
  type TeardownSavedPlan,
} from '../packages/core/src/audit-teardown';
import { FakeCloudAuditAdapter, FakeEnvironmentDestroyAdapter } from '../packages/core/src/fakes/audit-teardown';
import { TransientReadError } from '../packages/gcp/src/transient-read';
import { IamPolicyBusyError } from '../packages/gcp/src/runtime-iam-reconciler';
import { applications } from '../packages/db/src/applications';
import { cloudAuditsAndTeardown, ensureAuditTeardownQueues, runAuditTeardownWorker } from '../packages/db/src/audit-teardown';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

const SERVICE_USAGE = 'https://serviceusage.googleapis.com/v1/projects/busy-teardown/services:batchGet';
// What the runner reports once its own waits for the project IAM policy ran out (live message, round-tripped).
const IAM_BUSY = 'Could not inspect project IAM policy for "busy-teardown" to reconcile roles/cloudsql.instanceUser (HTTP 429). '
  + 'Google Cloud is limiting requests from your account right now (HTTP 429, a per-minute quota), also after trying again for a while. '
  + 'Wait a minute, then try again.';

type Plan = Pick<TeardownSavedPlan, 'planRef' | 'planDigest'>;

class BusyDestroy extends FakeEnvironmentDestroyAdapter {
  /** Environments whose destroy preview fails this many more times with Google's per-minute quota answer. */
  readonly busyPlans = new Map<string, number>();
  readonly busyVerify = new Map<string, number>();
  readonly planTries = new Map<string, number>();
  readonly verifyTries = new Map<string, number>();
  readonly destroyTries = new Map<string, number>();
  /** Environments whose destroy stops on the IAM step after the runner's own waits ran out. */
  readonly iamBusy = new Set<string>();

  private busy(map: Map<string, number>, tries: Map<string, number>, environmentId: string) {
    tries.set(environmentId, (tries.get(environmentId) ?? 0) + 1);
    const left = map.get(environmentId) ?? 0;
    if (left > 0) {
      map.set(environmentId, left - 1);
      throw new TransientReadError(SERVICE_USAGE, 429);
    }
  }
  override async planEnvironmentDestroy(context: Readonly<EnvironmentDestroyContext>) {
    this.busy(this.busyPlans, this.planTries, context.environmentId);
    return super.planEnvironmentDestroy(context);
  }
  override async verifyEnvironmentDestroyPlan(context: Readonly<EnvironmentDestroyContext>, plan: Plan) {
    this.busy(this.busyVerify, this.verifyTries, context.environmentId);
    return super.verifyEnvironmentDestroyPlan(context, plan);
  }
  override async destroyEnvironment(context: Readonly<EnvironmentDestroyContext>, plan?: Plan) {
    this.destroyTries.set(context.environmentId, (this.destroyTries.get(context.environmentId) ?? 0) + 1);
    // As the real runner after its own waits: the saved plan's apply has started, so the job must not run it again.
    if (this.iamBusy.has(context.environmentId)) throw new IamPolicyBusyError(IAM_BUSY);
    return super.destroyEnvironment(context, plan);
  }
}

describe('a teardown Google was too busy to answer', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  let cloudTargetId: string;
  const destroy = new BusyDestroy();
  const failAudit = new Set<string>();
  const audit = new (class extends FakeCloudAuditAdapter {
    override async auditEnvironmentPostTeardown(context: Readonly<PostTeardownAuditContext>) {
      if (failAudit.has(context.environmentId)) throw new Error('Google Cloud did not answer the check of what is left.');
      return super.auditEnvironmentPostTeardown(context);
    }
  })();
  const getService = async () => cloudAuditsAndTeardown(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);

  beforeAll(async () => {
    harness = await createHarness();
    await ensureAuditTeardownQueues(harness.boss);
    await runAuditTeardownWorker(harness.pool, harness.boss, audit, destroy);
    cloudTargetId = (await harness.targets.register({ projectId: 'busy-teardown', displayName: 'busy', defaultRegion: 'us-central1' })).id;
  });
  afterAll(async () => { await harness?.close(); });

  /** Starts the teardown jobs the worker put off by a minute now, as if the minute had passed. */
  const skipWaits = () => harness.pool.query(`UPDATE pgboss.job SET start_after = now()
    WHERE name = 'environment-teardown' AND state = 'created' AND start_after > now()`);

  async function environment(name: string) {
    const app = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
    const application = await app.createApplication({ name: `App ${name} ${randomUUID().slice(0, 6)}` });
    return app.createEnvironment(application.id, { name, protectionTier: 'standard', cloudTargetId, reviewChanges: false },
      new Set(['review_changes_off']));
  }

  async function teardown(environmentId: string) {
    const request = new Request('http://127.0.0.1/api/environments/x/teardown', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirmOverrides: ['permanent_delete'] }),
    });
    const response = await requestEnvironmentTeardown(environmentId, getService, request);
    expect(response.status).toBe(202);
    return ((await response.json()) as EnvironmentTeardownRun).id;
  }

  async function settled(environmentId: string, teardownId: string, statuses: readonly EnvironmentTeardownRun['status'][]) {
    const read = async () => ((await (await listEnvironmentTeardowns(environmentId, getService)).json()) as EnvironmentTeardownRun[])
      .find(run => run.id === teardownId)!;
    await expect.poll(async () => { await skipWaits(); return (await read()).status; }, { timeout: WAIT_TIME_MS })
      .toSatisfy((status: string) => statuses.includes(status as EnvironmentTeardownRun['status']));
    return read();
  }

  it('makes the destroy preview again until Google answers, then tears down', async () => {
    const env = await environment('plan-recovers');
    destroy.busyPlans.set(env.id, 2);
    const run = await settled(env.id, await teardown(env.id), ['destroyed', 'recovery_required', 'failed']);
    expect(run).toMatchObject({ status: 'destroyed', remainingBillableCount: 0, errorMessage: null });
    expect(destroy.planTries.get(env.id)).toBe(3);
  });

  it('checks the saved preview again until Google answers, then tears down', async () => {
    const env = await environment('verify-recovers');
    destroy.busyVerify.set(env.id, 1);
    const run = await settled(env.id, await teardown(env.id), ['destroyed', 'recovery_required', 'failed']);
    expect(run).toMatchObject({ status: 'destroyed', remainingBillableCount: 0 });
    expect(destroy.verifyTries.get(env.id)).toBe(2);
  });

  it('stops after the last try with Google\'s message, and says nothing was checked instead of "0 left"', async () => {
    const env = await environment('plan-busy');
    destroy.busyPlans.set(env.id, TEARDOWN_GOOGLE_BUSY_RETRIES + 1);
    const run = await settled(env.id, await teardown(env.id), ['destroyed', 'recovery_required', 'failed']);
    expect(run.status).toBe('recovery_required');
    expect(run.errorMessage).toContain('Google Cloud is limiting requests from your account right now (HTTP 429, a per-minute quota)');
    expect(destroy.planTries.get(env.id)).toBe(TEARDOWN_GOOGLE_BUSY_RETRIES + 1);
    expect(run.remainingBillableCount).toBeNull();
  });

  it('a destroy stopped on the IAM step is not run again by the job and reports nothing checked (the live case)', async () => {
    const env = await environment('iam-busy');
    destroy.iamBusy.add(env.id);
    const run = await settled(env.id, await teardown(env.id), ['destroyed', 'recovery_required', 'failed']);
    expect(run).toMatchObject({ status: 'recovery_required', errorMessage: IAM_BUSY, remainingBillableCount: null });
    expect(destroy.destroyTries.get(env.id)).toBe(1);
  });

  it('a check of what is left that failed reports nothing checked, not "0 left"', async () => {
    const env = await environment('audit-fails');
    failAudit.add(env.id);
    const run = await settled(env.id, await teardown(env.id), ['destroyed', 'failed']);
    expect(run).toMatchObject({ status: 'failed', remainingBillableCount: null, postAuditItems: [] });
  });
});
