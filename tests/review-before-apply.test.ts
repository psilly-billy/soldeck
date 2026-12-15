// "Review changes to resources before they are applied": a change in an Environment that reviews its changes
// stops at its preview, nothing is applied until someone applies it, and a project without
// Soldeck's records bucket first asks for that bucket as a setup step of its own.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setProtectionTier, createProjectEnvironment } from '../apps/web/src/applications-api';
import {
  type EnvironmentDestroyContext,
} from '../packages/core/src/audit-teardown';
import { FakeCloudAuditAdapter, FakeEnvironmentDestroyAdapter } from '../packages/core/src/fakes/audit-teardown';
import {
  InvalidConfirmationError, OUTSIDE_CHANGES_REVIEW_NOTE, UNFINISHED_CHANGES_REVIEW_NOTE,
  type OpenTofuEnvironment, type OpenTofuPlan, type PlannedResource,
} from '../packages/core/src/managed-resources';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { changesWaitForReview } from '../packages/core/src/applications';
import { applications } from '../packages/db/src/applications';
import { cloudAuditsAndTeardown, ensureAuditTeardownQueues, runAuditTeardownWorker } from '../packages/db/src/audit-teardown';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { ensureStructuralQueue, managedResources, runStructuralWorker } from '../packages/db/src/managed-resources';
import { createHarness } from './harness';
import { approvalOf } from './change-approval';
import { WAIT_TIME_MS } from './wait-time';

const serviceSpec = {
  name: 'checkout', port: 8080, cpuPreset: '1', memoryPreset: '512Mi',
  minInstances: 0, maxInstances: 3, ingress: 'private', computeDriver: 'cloud_run',
} as const;

/** The fake cloud: what each plan was told, and a project that has no records bucket until one is allowed. */
class RecordingTofu extends FakeOpenTofuExecutionAdapter {
  readonly planned: Pick<OpenTofuEnvironment, 'changeId' | 'previewOnly' | 'mayCreateRecordsBucket'>[] = [];
  readonly withoutBucket = new Set<string>();
  readonly bucketsCreated: string[] = [];
  /** Projects whose live Service was changed outside Soldeck in a way the next plan undoes. */
  readonly changedOutside = new Set<string>();
  /** Projects where an earlier change that did not finish left pieces the next plan deletes. */
  readonly leftBehind = new Set<string>();

  override async planEnvironment(environment: OpenTofuEnvironment, resources: readonly PlannedResource[]): Promise<OpenTofuPlan> {
    const { changeId, previewOnly, mayCreateRecordsBucket } = environment;
    this.planned.push({ changeId, previewOnly, mayCreateRecordsBucket });
    if (this.withoutBucket.has(environment.projectId)) {
      if (mayCreateRecordsBucket === false) {
        return { planRef: '', planOutput: 'Approving this step creates the bucket.', diffSummary: { toAdd: 0, toChange: 0, toDestroy: 0 }, setupRequired: true };
      }
      this.withoutBucket.delete(environment.projectId);
      this.bucketsCreated.push(environment.projectId);
    }
    const plan = await super.planEnvironment(environment, resources);
    if (this.leftBehind.has(environment.projectId)) {
      const leftover = 'This change deletes Job report and Service Account report from Google Cloud. An earlier change that did not finish made them for Job report, which Soldeck never finished making, so nothing of it is kept.';
      return { ...plan, planOutput: `${plan.planOutput}
${leftover}`, unfinishedChanges: [leftover] };
    }
    if (!this.changedOutside.has(environment.projectId)) return plan;
    const sentence = 'Service checkout: the variable NODE_ENV was changed outside Soldeck. This change sets it back to the value saved in Soldeck.';
    return { ...plan, planOutput: `${plan.planOutput}
${sentence}`, outsideChanges: [sentence] };
  }
}

describe('Review changes to resources before they are applied', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  const tofu = new RecordingTofu();
  const destroyContexts: EnvironmentDestroyContext[] = [];
  const destroy = new (class extends FakeEnvironmentDestroyAdapter {
    override async planEnvironmentDestroy(context: Readonly<EnvironmentDestroyContext>) {
      destroyContexts.push({ ...context });
      return super.planEnvironmentDestroy(context);
    }
  })();
  const actor = { actor: 'person@example.test', organizationId: DEFAULT_ORGANIZATION_ID } as const;
  const service = () => managedResources(harness.pool, harness.boss, actor);

  async function environment(name: string, options: { protectionTier?: 'standard' | 'protected'; reviewChanges?: boolean } = {}) {
    const target = await harness.targets.register({ projectId: `review-${name}`, displayName: name, defaultRegion: 'us-central1' });
    const created = await applications(harness.pool, DEFAULT_ORGANIZATION_ID).createProjectEnvironment(target.id, {
      name, protectionTier: options.protectionTier ?? 'standard', ...(options.reviewChanges === undefined ? {} : { reviewChanges: options.reviewChanges }),
    // Reviewing off for a new environment is asked, as in Settings.
    }, new Set(options.reviewChanges === false ? ['review_changes_off'] : []));
    return { ...created, projectId: target.projectId, targetId: target.id };
  }

  async function settled(changeId: string) {
    let status = '';
    await expect.poll(async () => {
      status = (await service().getChange(changeId)).status;
      return ['planning', 'applying'].includes(status) ? 'busy' : 'settled';
    }, { timeout: WAIT_TIME_MS, interval: 100 }).toBe('settled');
    return service().getChange(changeId);
  }

  beforeAll(async () => {
    harness = await createHarness();
    await ensureStructuralQueue(harness.boss);
    await ensureAuditTeardownQueues(harness.boss);
    await runStructuralWorker(harness.pool, harness.boss, tofu);
    await runAuditTeardownWorker(harness.pool, harness.boss, new FakeCloudAuditAdapter(), destroy);
  });

  afterAll(async () => {
    await harness?.close();
  });

  it('holds a change in a Standard environment that reviews changes, applies nothing, and applies on one click', async () => {
    const env = await environment('reviewed', { reviewChanges: true });
    expect(env.reviewChanges).toBe(true);
    const { change } = await service().upsertService(env.id, serviceSpec);
    const waiting = await settled(change.id);
    expect(waiting.status).toBe('awaiting_confirmation');
    expect(waiting.awaitingSetup).toBe(false);
    expect(tofu.applies).not.toContain(change.id);
    expect(tofu.planned.find(plan => plan.changeId === change.id)).toMatchObject({ previewOnly: true, mayCreateRecordsBucket: false });

    // A Standard environment asks for no typed name.
    await service().confirmChange(change.id, await approvalOf(service(), change.id));
    expect((await settled(change.id)).status).toBe('succeeded');
    expect(tofu.applies).toContain(change.id);
  });

  it('applies right after the preview when the environment does not review changes', async () => {
    const env = await environment('unreviewed', { reviewChanges: false });
    expect(env.reviewChanges).toBe(false);
    const { change } = await service().upsertService(env.id, serviceSpec);
    expect((await settled(change.id)).status).toBe('succeeded');
    expect(tofu.planned.find(plan => plan.changeId === change.id)).toMatchObject({ previewOnly: false, mayCreateRecordsBucket: true });
  });

  it('holds a change that deletes what an earlier unfinished change left behind, even where changes do not wait, and says why', async () => {
    const env = await environment('leftover', { reviewChanges: false });
    expect(changesWaitForReview(env)).toBe(false);
    tofu.leftBehind.add(env.projectId);
    const { change } = await service().upsertService(env.id, serviceSpec);
    const waiting = await settled(change.id);
    expect(waiting.status).toBe('awaiting_confirmation');
    expect(waiting.planOutput?.startsWith(UNFINISHED_CHANGES_REVIEW_NOTE)).toBe(true);
    expect(waiting.planOutput).toContain('This change deletes Job report and Service Account report from Google Cloud.');
    expect(tofu.applies).not.toContain(change.id);
    const { rows } = await harness.pool.query<{ details: { unfinishedChanges: string[] } }>(
      `SELECT details FROM audit_log WHERE details->>'changeId' = $1 AND action = 'structural_outside_changes_held'`, [change.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0].details.unfinishedChanges).toHaveLength(1);
    await service().confirmChange(change.id, await approvalOf(service(), change.id));
    expect((await settled(change.id)).status).toBe('succeeded');
    tofu.leftBehind.delete(env.projectId);
  });

  it('holds a change that undoes something changed outside Soldeck, even where changes do not wait, and says why', async () => {
    const env = await environment('outside', { reviewChanges: false });
    expect(changesWaitForReview(env)).toBe(false);
    tofu.changedOutside.add(env.projectId);
    const { change } = await service().upsertService(env.id, serviceSpec);
    const waiting = await settled(change.id);
    expect(waiting.status).toBe('awaiting_confirmation');
    expect(waiting.planOutput?.startsWith(OUTSIDE_CHANGES_REVIEW_NOTE)).toBe(true);
    expect(waiting.planOutput).toContain('the variable NODE_ENV was changed outside Soldeck');
    expect(tofu.applies).not.toContain(change.id);
    const { rows } = await harness.pool.query<{ action: string; details: { outsideChanges: string[] } }>(
      `SELECT action, details FROM audit_log WHERE details->>'changeId' = $1 AND action = 'structural_outside_changes_held'`, [change.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0].details.outsideChanges).toHaveLength(1);

    // One click applies it: the environment is Standard.
    await service().confirmChange(change.id, await approvalOf(service(), change.id));
    expect((await settled(change.id)).status).toBe('succeeded');
    expect(tofu.applies).toContain(change.id);
    tofu.changedOutside.delete(env.projectId);
  });

  it('holds the first change after a rebuild from a records copy, whatever the environment says, and only the first', async () => {
    const env = await environment('rebuilt', { reviewChanges: false });
    expect(changesWaitForReview(env)).toBe(false);
    // What a rebuild leaves in Activity (packages/db/src/records-rebuild.ts).
    await harness.pool.query(`INSERT INTO audit_log (organization_id, cloud_target_id, environment_id, actor, action, outcome, details)
      VALUES ($1, $2, $3, 'person@example.test', 'environment_rebuilt', 'succeeded', '{}'::jsonb)`, [DEFAULT_ORGANIZATION_ID, env.targetId, env.id]);
    const { change } = await service().upsertService(env.id, serviceSpec);
    const waiting = await settled(change.id);
    expect(waiting.status).toBe('awaiting_confirmation');
    expect(waiting.planOutput).toContain('This is the first change since this environment was rebuilt from its records copy');
    expect(waiting.planOutput).toContain('It deletes nothing you did not ask for.');
    expect(tofu.applies).not.toContain(change.id);
    await service().confirmChange(change.id, await approvalOf(service(), change.id));
    expect((await settled(change.id)).status).toBe('succeeded');
    // The next change follows the environment's setting again: applied right after its preview.
    const { change: next } = await service().upsertService(env.id, { ...serviceSpec, maxInstances: 4 });
    expect((await settled(next.id)).status).toBe('succeeded');
  });

  it('still asks a Protected environment for its name', async () => {
    const env = await environment('guarded', { protectionTier: 'protected', reviewChanges: false });
    expect(changesWaitForReview(env)).toBe(true);
    const { change } = await service().upsertService(env.id, serviceSpec);
    expect((await settled(change.id)).status).toBe('awaiting_confirmation');
    await expect(service().confirmChange(change.id, await approvalOf(service(), change.id, 'wrong'))).rejects.toBeInstanceOf(InvalidConfirmationError);
    await service().confirmChange(change.id, await approvalOf(service(), change.id, env.name));
    expect((await settled(change.id)).status).toBe('succeeded');
  });

  it('asks for the records bucket as its own step, then waits again at the real preview', async () => {
    const env = await environment('first-change', { reviewChanges: true });
    tofu.withoutBucket.add(env.projectId);
    const { change } = await service().upsertService(env.id, serviceSpec);
    const setup = await settled(change.id);
    expect(setup).toMatchObject({ status: 'awaiting_confirmation', awaitingSetup: true, planOutput: 'Approving this step creates the bucket.' });
    expect(tofu.bucketsCreated).not.toContain(env.projectId);

    await service().confirmChange(change.id, await approvalOf(service(), change.id));
    const preview = await settled(change.id);
    expect(preview).toMatchObject({ status: 'awaiting_confirmation', awaitingSetup: false, confirmedAt: null });
    expect(tofu.bucketsCreated).toContain(env.projectId);
    expect(tofu.planned.filter(plan => plan.changeId === change.id)).toEqual([
      { changeId: change.id, previewOnly: true, mayCreateRecordsBucket: false },
      { changeId: change.id, previewOnly: true, mayCreateRecordsBucket: true },
    ]);
    expect(tofu.applies).not.toContain(change.id);

    await service().confirmChange(change.id, await approvalOf(service(), change.id));
    expect((await settled(change.id)).status).toBe('succeeded');
    const { rows } = await harness.pool.query<{ action: string }>(
      `SELECT action FROM audit_log WHERE details->>'changeId' = $1 ORDER BY id`, [change.id]);
    expect(rows.map(row => row.action)).toEqual(expect.arrayContaining(['structural_setup_required', 'structural_setup_approved']));
  });

  it('holds a change whose environment started reviewing after the plan queued its apply', async () => {
    const env = await environment('turned-on', { reviewChanges: false });
    const { change } = await service().upsertService(env.id, serviceSpec);
    expect((await settled(change.id)).status).toBe('succeeded');
    await applications(harness.pool, DEFAULT_ORGANIZATION_ID).setReviewChanges(env.id, true);
    const next = await service().upsertService(env.id, { ...serviceSpec, maxInstances: 4 });
    expect((await settled(next.change.id)).status).toBe('awaiting_confirmation');
  });

  it('makes a teardown wait at its destroy preview, which may not create the records bucket', async () => {
    const env = await environment('teardown-reviewed', { reviewChanges: true });
    const teardowns = cloudAuditsAndTeardown(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);
    const started = await teardowns.requestTeardown(env.id, undefined, new Set(['permanent_delete']));
    await expect.poll(async () => (await teardowns.getTeardown(started.id)).status, { timeout: WAIT_TIME_MS, interval: 100 })
      .toBe('awaiting_confirmation');
    expect(destroyContexts.find(context => context.teardownId === started.id)?.mayCreateRecordsBucket).toBe(false);
  });

  it('stores the setting, asks before turning it off, and exposes it through the protection route', async () => {
    const target = await harness.targets.register({ projectId: 'review-api', displayName: 'api', defaultRegion: 'us-central1' });
    const get = async () => applications(harness.pool, DEFAULT_ORGANIZATION_ID);
    const request = (body: unknown, method = 'POST') => new Request('http://localhost', {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const created = await createProjectEnvironment(target.id, request({ name: 'api', reviewChanges: true }), get);
    expect(created.status).toBe(201);
    const env = await created.json();
    expect(env.reviewChanges).toBe(true);

    const refused = await setProtectionTier(env.id, request({ reviewChanges: false }, 'PATCH'), get);
    expect(refused.status).toBe(409);
    expect((await refused.json()).warnings).toEqual([expect.objectContaining({ code: 'review_changes_off' })]);
    const accepted = await setProtectionTier(env.id, request({ reviewChanges: false, confirmOverrides: ['review_changes_off'] }, 'PATCH'), get);
    expect(accepted.status).toBe(200);
    expect((await accepted.json()).reviewChanges).toBe(false);
    const on = await setProtectionTier(env.id, request({ reviewChanges: true }, 'PATCH'), get);
    expect((await on.json()).reviewChanges).toBe(true);
    const { rows } = await harness.pool.query(`SELECT details FROM audit_log WHERE action = 'environment_review_changed'
      AND environment_id = $1 ORDER BY id`, [env.id]);
    expect(rows.map(row => row.details.reviewChanges)).toEqual([false, true]);
  });
});
