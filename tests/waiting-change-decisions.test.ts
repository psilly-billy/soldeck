// A change that waits for approval: it can be discarded, an approval names exactly the step it
// approves, a preview that no longer describes Google Cloud is made again, and the review setting,
// application deletion and secret values follow the same rules.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  previewApplicationDeletion, requestApplicationDeletion, setProtectionTier,
} from '../apps/web/src/applications-api';
import { confirmStructuralChange, discardStructuralChange } from '../apps/web/src/managed-resources-api';
import { confirmEnvironmentTeardown, discardEnvironmentTeardown } from '../apps/web/src/audit-teardown-api';
import { FakeCloudAuditAdapter, FakeEnvironmentDestroyAdapter } from '../packages/core/src/fakes/audit-teardown';
import { FakeGoogleResourceDeletionAdapter } from '../packages/core/src/fakes/external-resources';
import { FakeSecretValueAdapter } from '../packages/core/src/fakes/managed-extras';
import {
  PreviewOutdatedError, StalePreviewError,
  type OpenTofuEnvironment, type OpenTofuPlan, type PlannedResource,
} from '../packages/core/src/managed-resources';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { applicationDeletions, runApplicationDeletionWorker } from '../packages/db/src/application-deletion';
import { applications } from '../packages/db/src/applications';
import { cloudAuditsAndTeardown, ensureAuditTeardownQueues, runAuditTeardownWorker } from '../packages/db/src/audit-teardown';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { managedExtras } from '../packages/db/src/managed-extras';
import {
  ensureStructuralQueue, managedResources, PREVIEWED_AGAIN_NOTE, runStructuralWorker, STRUCTURAL_CHANGE_QUEUE,
} from '../packages/db/src/managed-resources';
import { approvalOf } from './change-approval';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

const ORG = DEFAULT_ORGANIZATION_ID;
const serviceSpec = {
  name: 'checkout', port: 8080, cpuPreset: '1', memoryPreset: '512Mi',
  minInstances: 0, maxInstances: 3, ingress: 'private', computeDriver: 'cloud_run',
} as const;
const OUTSIDE = 'Service checkout: the runtime service account is x in Google Cloud, changed outside Soldeck. This change sets it to y.';

/** A destroy adapter whose saved destroy preview no longer describes Google Cloud once, for the named teardowns. */
class DecisionDestroy extends FakeEnvironmentDestroyAdapter {
  readonly outdatedOnce = new Set<string>();
  override async verifyEnvironmentDestroyPlan(...args: Parameters<FakeEnvironmentDestroyAdapter['verifyEnvironmentDestroyPlan']>) {
    if (this.outdatedOnce.delete(args[0].teardownId)) {
      throw new PreviewOutdatedError('Bucket uploads changed in Google Cloud after the destroy preview was made. Nothing was destroyed.');
    }
    return super.verifyEnvironmentDestroyPlan(...args);
  }
}

class DecisionTofu extends FakeOpenTofuExecutionAdapter {
  readonly withoutBucket = new Set<string>();
  readonly changedOutside = new Set<string>();
  /** Changes whose saved preview no longer describes Google Cloud the first time they are applied. */
  readonly outdatedOnce = new Set<string>();
  readonly planned: string[] = [];

  override async planEnvironment(environment: OpenTofuEnvironment, resources: readonly PlannedResource[]): Promise<OpenTofuPlan> {
    this.planned.push(environment.changeId);
    if (this.withoutBucket.has(environment.projectId)) {
      if (environment.mayCreateRecordsBucket === false) {
        return { planRef: '', planOutput: 'Approving this step creates the bucket.', diffSummary: { toAdd: 0, toChange: 0, toDestroy: 0 }, setupRequired: true };
      }
      this.withoutBucket.delete(environment.projectId);
    }
    const plan = await super.planEnvironment(environment, resources);
    if (!this.changedOutside.has(environment.projectId)) return plan;
    return { ...plan, planOutput: `${plan.planOutput}\n${OUTSIDE}`, outsideChanges: [OUTSIDE] };
  }

  override async applyEnvironment(environment: OpenTofuEnvironment, planRef: string) {
    if (this.outdatedOnce.delete(environment.changeId)) {
      throw new PreviewOutdatedError('Service checkout changed in Google Cloud after the preview was made. Nothing was applied.');
    }
    return super.applyEnvironment(environment, planRef);
  }
}

describe('a change that waits for approval', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  const tofu = new DecisionTofu();
  const destroyer = new DecisionDestroy();
  const secrets = new FakeSecretValueAdapter();
  const actor = { actor: 'person@example.test', organizationId: ORG } as const;
  const service = () => managedResources(harness.pool, harness.boss, actor);
  const extras = () => managedExtras(harness.pool, harness.boss, actor, secrets);
  const asActor = async () => service();
  const json = (body: unknown) => new Request('http://localhost/api', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  async function environment(name: string, options: { protectionTier?: 'standard' | 'protected'; reviewChanges?: boolean } = {}) {
    const target = await harness.targets.register({ projectId: `wait-${name}`, displayName: name, defaultRegion: 'us-central1' });
    const created = await applications(harness.pool, ORG).createProjectEnvironment(target.id, {
      name, protectionTier: options.protectionTier ?? 'standard', ...(options.reviewChanges === undefined ? {} : { reviewChanges: options.reviewChanges }),
    // Reviewing off for a new environment is asked, as in Settings.
    }, new Set(options.reviewChanges === false ? ['review_changes_off'] : []));
    return { ...created, projectId: target.projectId, targetId: target.id };
  }
  async function settled(changeId: string) {
    await expect.poll(async () => {
      const status = (await service().getChange(changeId)).status;
      return ['planning', 'applying'].includes(status) ? 'busy' : 'settled';
    }, { timeout: WAIT_TIME_MS, interval: 100 }).toBe('settled');
    return service().getChange(changeId);
  }
  async function resourceRow(id: string) {
    const { rows: [row] } = await harness.pool.query(`SELECT spec, applied_spec AS "appliedSpec", status FROM managed_resources WHERE id = $1`, [id]);
    return row as { spec: Record<string, unknown>; appliedSpec: Record<string, unknown> | null; status: string } | undefined;
  }
  async function audits(environmentId: string, action: string) {
    const { rows } = await harness.pool.query<{ details: Record<string, unknown>; actor: string }>(
      `SELECT details, actor FROM audit_log WHERE environment_id = $1 AND action = $2 ORDER BY id`, [environmentId, action]);
    return rows;
  }

  beforeAll(async () => {
    harness = await createHarness();
    await ensureStructuralQueue(harness.boss);
    await ensureAuditTeardownQueues(harness.boss);
    await runStructuralWorker(harness.pool, harness.boss, tofu);
    await runAuditTeardownWorker(harness.pool, harness.boss, new FakeCloudAuditAdapter(), destroyer);
    await runApplicationDeletionWorker(harness.pool, harness.boss, new FakeCloudAuditAdapter(), new FakeGoogleResourceDeletionAdapter(),
      { pollSeconds: 1, maxUnexpectedFailures: 3 });
  });
  afterAll(async () => { await harness?.close(); });

  describe('discarding it', () => {
    it('drops a change that would undo an outside change, restores the resource and frees the environment', async () => {
      const env = await environment('discard', { reviewChanges: false });
      const first = await service().upsertService(env.id, serviceSpec);
      expect((await settled(first.change.id)).status).toBe('succeeded');
      tofu.changedOutside.add(env.projectId);
      const { change } = await service().upsertService(env.id, { ...serviceSpec, maxInstances: 4 });
      const waiting = await settled(change.id);
      expect(waiting.status).toBe('awaiting_confirmation');
      expect(waiting.previewToken).toMatch(/^[0-9a-f-]{36}$/);
      // The environment's list sends both: the waiting settings and the ones that run now (the Resources row).
      expect((await service().listForEnvironment(env.id)).find(resource => resource.id === first.resource.id))
        .toMatchObject({ spec: { maxInstances: 4 }, appliedSpec: { maxInstances: 3 } });

      // A request for another step, or with another token, is refused and changes nothing.
      await expect(service().discardChange(change.id, { step: 'records_bucket', previewToken: waiting.previewToken! }))
        .rejects.toBeInstanceOf(StalePreviewError);
      await expect(service().discardChange(change.id, { step: 'change', previewToken: randomUUID() }))
        .rejects.toBeInstanceOf(StalePreviewError);
      const response = await discardStructuralChange(change.id, json({ step: 'change', previewToken: waiting.previewToken }), asActor);
      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({ id: change.id, status: 'discarded', previewToken: null });

      expect(tofu.applies).not.toContain(change.id);
      expect(await resourceRow(first.resource.id)).toMatchObject({ status: 'healthy', spec: { maxInstances: 3 }, appliedSpec: { maxInstances: 3 } });
      expect(await audits(env.id, 'structural_change_discarded')).toEqual([expect.objectContaining({
        actor: actor.actor, details: expect.objectContaining({ changeId: change.id, action: 'plan_apply', step: 'change' }),
      })]);
      // A second discard (another tab) says what happened; approving it is refused too.
      const again = await discardStructuralChange(change.id, json({ step: 'change', previewToken: waiting.previewToken }), asActor);
      expect(again.status).toBe(409);
      expect((await again.json()).error).toBe('This change was discarded. Nothing was applied.');
      await expect(service().confirmChange(change.id, { step: 'change', previewToken: waiting.previewToken! }))
        .rejects.toBeInstanceOf(StalePreviewError);

      // The environment is free: an edit, a removal and a teardown can all start again.
      tofu.changedOutside.delete(env.projectId);
      const edit = await service().upsertService(env.id, { ...serviceSpec, maxInstances: 5 });
      expect((await settled(edit.change.id)).status).toBe('succeeded');
      const removal = await service().removeResource(env.id, first.resource.id, () => true, undefined, new Set(['permanent_delete']));
      const removing = await settled(removal.change.id);
      expect(removing.status).toBe('succeeded');
      const teardown = await cloudAuditsAndTeardown(harness.pool, harness.boss, ORG).requestTeardown(env.id, undefined, new Set(['permanent_delete']));
      expect(teardown.status).toBe('planning');
    });

    it('removes from Soldeck a resource the discarded change would have created, and keeps a delete from happening', async () => {
      const env = await environment('discard-new', { reviewChanges: true });
      const created = await service().upsertService(env.id, serviceSpec);
      const waiting = await settled(created.change.id);
      expect(waiting.status).toBe('awaiting_confirmation');
      const discarded = await service().discardChange(created.change.id, await approvalOf(service(), created.change.id));
      expect(discarded).toMatchObject({ status: 'discarded', removedFromSoldeck: ['checkout'] });
      expect(await resourceRow(created.resource.id)).toBeUndefined();
      expect(await service().listForEnvironment(env.id)).toEqual([]);
      expect(await audits(env.id, 'structural_change_discarded')).toEqual([expect.objectContaining({
        details: expect.objectContaining({ removedFromSoldeck: ['checkout'] }),
      })]);

      // A delete that waits is discarded the same way: the resource stays as it is.
      const again = await service().upsertService(env.id, serviceSpec);
      await settled(again.change.id);
      await service().confirmChange(again.change.id, await approvalOf(service(), again.change.id));
      expect((await settled(again.change.id)).status).toBe('succeeded');
      const removal = await service().removeResource(env.id, again.resource.id, () => true, undefined, new Set(['permanent_delete']));
      expect((await settled(removal.change.id)).status).toBe('awaiting_confirmation');
      await service().discardChange(removal.change.id, await approvalOf(service(), removal.change.id));
      expect(tofu.applies).not.toContain(removal.change.id);
      expect(await resourceRow(again.resource.id)).toMatchObject({ status: 'healthy', appliedSpec: expect.objectContaining({ name: 'checkout' }) });
    });

    it('discards the records-bucket step of a project that has none, without creating anything', async () => {
      const env = await environment('discard-setup', { reviewChanges: true });
      tofu.withoutBucket.add(env.projectId);
      const { change } = await service().upsertService(env.id, serviceSpec);
      const setup = await settled(change.id);
      expect(setup).toMatchObject({ status: 'awaiting_confirmation', awaitingSetup: true });
      const approval = await approvalOf(service(), change.id);
      expect(approval.step).toBe('records_bucket');
      await service().discardChange(change.id, approval);
      expect(tofu.withoutBucket.has(env.projectId)).toBe(true);
      expect(tofu.applies).not.toContain(change.id);
      tofu.withoutBucket.delete(env.projectId);
    });

    it('is answered 404 for an account that cannot reach the project, like approving it', async () => {
      const env = await environment('discard-hidden', { reviewChanges: true });
      const { change } = await service().upsertService(env.id, serviceSpec);
      await settled(change.id);
      const approval = await approvalOf(service(), change.id);
      const hidden = { ...actor, hiddenCloudTargetIds: [env.targetId] };
      const other = async () => managedResources(harness.pool, harness.boss, hidden);
      expect((await discardStructuralChange(change.id, json(approval), other)).status).toBe(404);
      expect((await confirmStructuralChange(change.id, json(approval), other)).status).toBe(404);
      expect((await service().getChange(change.id)).status).toBe('awaiting_confirmation');
    });
  });

  describe('approving it', () => {
    it('approves the records-bucket step and the change as two requests, and refuses the first one sent again', async () => {
      const env = await environment('two-steps', { reviewChanges: true });
      tofu.withoutBucket.add(env.projectId);
      const { change } = await service().upsertService(env.id, serviceSpec);
      expect(await settled(change.id)).toMatchObject({ status: 'awaiting_confirmation', awaitingSetup: true });
      const bucketStep = await approvalOf(service(), change.id);
      // The page shows the bucket step: approving "the change" with its token is refused.
      await expect(service().confirmChange(change.id, { ...bucketStep, step: 'change' })).rejects.toBeInstanceOf(StalePreviewError);
      await service().confirmChange(change.id, bucketStep);
      const preview = await settled(change.id);
      expect(preview).toMatchObject({ status: 'awaiting_confirmation', awaitingSetup: false });
      expect(preview.previewToken).not.toBe(bucketStep.previewToken);

      // A second tab still showing the bucket step sends the same request: refused, nothing applied.
      const stale = await confirmStructuralChange(change.id, json(bucketStep), asActor);
      expect(stale.status).toBe(409);
      expect((await stale.json()).error).toBe('The records bucket step was already approved. The change now has its own preview: refresh the page and review it.');
      expect(tofu.applies).not.toContain(change.id);
      // So is the real step with the old token.
      await expect(service().confirmChange(change.id, { step: 'change', previewToken: bucketStep.previewToken }))
        .rejects.toBeInstanceOf(StalePreviewError);
      expect((await service().getChange(change.id)).status).toBe('awaiting_confirmation');

      await service().confirmChange(change.id, await approvalOf(service(), change.id));
      expect((await settled(change.id)).status).toBe('succeeded');
      expect(tofu.applies).toContain(change.id);
    });

    it('refuses a request that does not say which preview it approves', async () => {
      const env = await environment('unnamed', { reviewChanges: true });
      const { change } = await service().upsertService(env.id, serviceSpec);
      await settled(change.id);
      const response = await confirmStructuralChange(change.id, json({ confirmationText: env.name }), asActor);
      expect(response.status).toBe(400);
      expect((await response.json()).error).toContain('Say which preview you are answering');
      expect((await service().getChange(change.id)).status).toBe('awaiting_confirmation');
    });
  });

  describe('a preview that no longer describes Google Cloud', () => {
    it('is not applied: the change is previewed again and waits again', async () => {
      const env = await environment('outdated', { reviewChanges: true });
      const { change } = await service().upsertService(env.id, serviceSpec);
      const first = await settled(change.id);
      tofu.outdatedOnce.add(change.id);
      await service().confirmChange(change.id, await approvalOf(service(), change.id));
      const again = await settled(change.id);
      expect(again.status).toBe('awaiting_confirmation');
      expect(again.confirmedAt).toBeNull();
      expect(again.errorMessage).toBeNull();
      expect(again.previewToken).not.toBe(first.previewToken);
      expect(again.planOutput).toMatch(new RegExp(`^${PREVIEWED_AGAIN_NOTE} Service checkout changed in Google Cloud after the preview was made`));
      expect(tofu.applies).not.toContain(change.id);
      expect(tofu.planned.filter(id => id === change.id)).toHaveLength(2);
      expect(await audits(env.id, 'structural_preview_outdated')).toHaveLength(1);
      await service().confirmChange(change.id, await approvalOf(service(), change.id));
      expect((await settled(change.id)).status).toBe('succeeded');
    });
  });

  describe('a teardown that waits for approval', () => {
    const teardowns = (scope = actor as { actor: string; organizationId: string; hiddenCloudTargetIds?: string[] }) =>
      cloudAuditsAndTeardown(harness.pool, harness.boss, scope);
    async function waitingTeardown(name: string) {
      const env = await environment(name, { reviewChanges: true });
      const created = await service().upsertService(env.id, serviceSpec);
      await settled(created.change.id);
      await service().confirmChange(created.change.id, await approvalOf(service(), created.change.id));
      expect((await settled(created.change.id)).status).toBe('succeeded');
      const run = await teardowns().requestTeardown(env.id, undefined, new Set(['permanent_delete']));
      await expect.poll(async () => (await teardowns().getTeardown(run.id)).status, { timeout: WAIT_TIME_MS, interval: 100 })
        .toBe('awaiting_confirmation');
      return { env, run: await teardowns().getTeardown(run.id), resourceId: created.resource.id };
    }

    it('can be discarded: nothing is destroyed, Activity records it, and the environment is free again', async () => {
      const { env, run, resourceId } = await waitingTeardown('teardown-discard');
      const hidden = async () => teardowns({ ...actor, hiddenCloudTargetIds: [env.targetId] });
      expect((await discardEnvironmentTeardown(run.id, json({ planDigest: run.planDigest }), hidden)).status).toBe(404);
      const old = await discardEnvironmentTeardown(run.id, json({ planDigest: 'another-preview' }), async () => teardowns());
      expect(old.status).toBe(409);
      expect((await old.json()).error).toBe('The destroy preview changed since this page showed it. Refresh the page and review the new preview.');

      const response = await discardEnvironmentTeardown(run.id, json({ planDigest: run.planDigest }), async () => teardowns());
      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({ id: run.id, status: 'discarded' });
      expect(destroyer.destroyCalls.some(call => call.teardownId === run.id)).toBe(false);
      expect(await resourceRow(resourceId)).toMatchObject({ status: 'healthy' });
      expect(await audits(env.id, 'environment_teardown_discarded')).toEqual([expect.objectContaining({
        actor: actor.actor, details: expect.objectContaining({ teardownId: run.id, planDigest: run.planDigest }),
      })]);
      // Approving it afterwards, or discarding it again, is refused.
      const again = await discardEnvironmentTeardown(run.id, json({ planDigest: run.planDigest }), async () => teardowns());
      expect(again.status).toBe(409);
      expect((await again.json()).error).toBe('This teardown was discarded. Nothing was destroyed.');
      expect((await confirmEnvironmentTeardown(run.id, json({ confirmationText: env.name, planDigest: run.planDigest }),
        async () => teardowns())).status).toBe(400);
      // The environment is free: an edit starts.
      const edit = await service().upsertService(env.id, { ...serviceSpec, maxInstances: 6 });
      expect((await settled(edit.change.id)).status).toBe('awaiting_confirmation');
    });

    it('is not destroyed with a destroy preview that no longer describes Google Cloud: it is previewed again and waits again', async () => {
      const { env, run } = await waitingTeardown('teardown-outdated');
      destroyer.outdatedOnce.add(run.id);
      const confirmed = await confirmEnvironmentTeardown(run.id, json({ confirmationText: env.name, planDigest: run.planDigest }),
        async () => teardowns());
      expect(confirmed.status).toBe(202);
      await expect.poll(async () => {
        const now = await teardowns().getTeardown(run.id);
        return now.status === 'awaiting_confirmation' && now.planDigest !== run.planDigest;
      }, { timeout: WAIT_TIME_MS, interval: 100 }).toBe(true);
      const again = await teardowns().getTeardown(run.id);
      expect(again.destroyPreview).toMatch(new RegExp(`^${PREVIEWED_AGAIN_NOTE} Bucket uploads changed in Google Cloud`));
      expect(again.errorMessage).toBeNull();
      expect(destroyer.destroyCalls.some(call => call.teardownId === run.id)).toBe(false);
      expect(await audits(env.id, 'environment_teardown_preview_outdated')).toHaveLength(1);
      await confirmEnvironmentTeardown(run.id, json({ confirmationText: env.name, planDigest: again.planDigest }), async () => teardowns());
      await expect.poll(async () => (await teardowns().getTeardown(run.id)).status, { timeout: WAIT_TIME_MS, interval: 100 }).toBe('destroyed');
    });
  });

  it('holds at apply a change whose environment started reviewing after its plan queued the apply', async () => {
    const env = await environment('rehold', { reviewChanges: true });
    const { rows: [resource] } = await harness.pool.query<{ id: string }>(`INSERT INTO managed_resources
      (organization_id, environment_id, resource_type, name, compute_driver, spec, status)
      VALUES ($1, $2, 'service', 'checkout', 'cloud_run', $3, 'pending') RETURNING id`, [ORG, env.id, serviceSpec]);
    // Planned while review was off: the plan queued the apply, with no approval.
    const { rows: [change] } = await harness.pool.query<{ id: string }>(`INSERT INTO structural_changes
      (organization_id, environment_id, resource_id, action, status, plan_ref, diff_summary, plan_output)
      VALUES ($1, $2, $3, 'plan_apply', 'applying', $4, '{"toAdd":1,"toChange":0,"toDestroy":0}', '+ Create Service checkout')
      RETURNING id`, [ORG, env.id, resource.id, randomUUID()]);
    await harness.boss.send(STRUCTURAL_CHANGE_QUEUE, { organizationId: ORG, changeId: change.id, phase: 'apply' });
    await expect.poll(async () => (await service().getChange(change.id)).status, { timeout: WAIT_TIME_MS, interval: 100 })
      .toBe('awaiting_confirmation');
    expect(tofu.applies).not.toContain(change.id);
    expect((await service().getChange(change.id)).previewToken).toMatch(/^[0-9a-f-]{36}$/);
  });

  describe('the review setting', () => {
    const request = (body: unknown) => new Request('http://localhost/api', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const get = async () => applications(harness.pool, ORG);
    const stored = async (id: string) => (await harness.pool.query(
      `SELECT protection_tier AS tier, review_changes AS review FROM environments WHERE id = $1`, [id])).rows[0];

    it('asks every question of a request with both fields before saving either', async () => {
      const env = await environment('both', { protectionTier: 'protected', reviewChanges: true });
      const refused = await setProtectionTier(env.id, request({ protectionTier: 'standard', reviewChanges: false,
        confirmOverrides: ['protected_environment'] }), get);
      expect(refused.status).toBe(409);
      expect((await refused.json()).warnings.map((warning: { code: string }) => warning.code)).toEqual(['review_changes_off']);
      expect(await stored(env.id)).toEqual({ tier: 'protected', review: true });
      const unasked = await setProtectionTier(env.id, request({ protectionTier: 'standard', reviewChanges: false }), get);
      expect((await unasked.json()).warnings.map((warning: { code: string }) => warning.code))
        .toEqual(['protected_environment', 'review_changes_off']);
      const invalid = await setProtectionTier(env.id, request({ protectionTier: 'standard', reviewChanges: 'no',
        confirmOverrides: ['protected_environment', 'review_changes_off'] }), get);
      expect(invalid.status).toBe(400);
      expect(await stored(env.id)).toEqual({ tier: 'protected', review: true });
      const accepted = await setProtectionTier(env.id, request({ protectionTier: 'standard', reviewChanges: false,
        confirmOverrides: ['protected_environment', 'review_changes_off'] }), get);
      expect(accepted.status).toBe(200);
      expect(await stored(env.id)).toEqual({ tier: 'standard', review: false });
    });

    it('keeps reviewing on when a Protected environment that never stored it is lowered, and says so', async () => {
      const env = await environment('old-protected', { protectionTier: 'protected' });
      // A row from before Protected environments stored it.
      await harness.pool.query('UPDATE environments SET review_changes = false WHERE id = $1', [env.id]);
      expect((await stored(env.id)).review).toBe(false);
      const asked = await setProtectionTier(env.id, request({ protectionTier: 'standard' }), get);
      const [warning] = (await asked.json()).warnings;
      expect(warning).toMatchObject({ code: 'protected_environment' });
      expect(warning.message).toContain('Its changes still wait for you to review them');
      await setProtectionTier(env.id, request({ protectionTier: 'standard', confirmOverrides: ['protected_environment'] }), get);
      expect(await stored(env.id)).toEqual({ tier: 'standard', review: true });
      const { change } = await service().upsertService(env.id, serviceSpec);
      expect((await settled(change.id)).status).toBe('awaiting_confirmation');
      expect(tofu.applies).not.toContain(change.id);
    });
  });

  it('asks before writing a secret value in a Standard environment that reviews its changes', async () => {
    const env = await environment('secret-review', { reviewChanges: true });
    const created = await extras().upsertSecret(env.id, { name: 'api-token', boundWorkloads: [] });
    await settled(created.change!.id);
    await service().confirmChange(created.change!.id, await approvalOf(service(), created.change!.id));
    expect((await settled(created.change!.id)).status).toBe('succeeded');
    const before = secrets.versions.length;
    await expect(extras().upsertSecret(env.id, { name: 'api-token', boundWorkloads: [], value: 's3cret' }))
      .rejects.toMatchObject({ warnings: [expect.objectContaining({ code: 'runs_before_review',
        message: expect.stringContaining('writes a new value for the secret api-token to Google Cloud right away') })] });
    expect(secrets.versions.length).toBe(before);
    const rotated = await extras().upsertSecret(env.id, { name: 'api-token', boundWorkloads: [], value: 's3cret' },
      new Set(['runs_before_review']));
    expect(secrets.versions.length).toBe(before + 1);
    // Nothing uses the secret yet, so no change follows the value and none waits for approval.
    expect(rotated.change).toBeNull();
  });

  it('deletes an application with a Standard environment that reviews changes in one go, and says so first', async () => {
    const apps = applications(harness.pool, ORG);
    const project = await harness.targets.register({ projectId: 'wait-appdel', displayName: 'appdel', defaultRegion: 'us-central1' });
    const app = await apps.createApplication({ name: `Shop ${randomUUID().slice(0, 6)}` });
    const env = await apps.createEnvironment(app.id, { name: 'dev', cloudTargetId: project.id, protectionTier: 'standard', reviewChanges: true });
    await harness.pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, 'service', 'api', '{}', '{}', 'healthy')`, [ORG, env.id]);
    const getDeletions = async () => applicationDeletions(harness.pool, harness.boss, { organizationId: ORG, actor: 'dana@example.com' }, {
      bucketObjects: async () => ({ count: 0, more: false }),
    });
    const seen = await (await previewApplicationDeletion(app.id, getDeletions)).json();
    const [warning] = seen.warnings;
    expect(warning.code).toBe('permanent_delete');
    expect(warning.message).toContain('dev reviews its changes before they are applied; deleting the application deletes it without a separate approval.');
    const response = await requestApplicationDeletion(app.id, new Request('http://localhost/api/applications/x/deletion', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ applicationName: app.name, previewDigest: seen.digest, confirmOverrides: ['permanent_delete'] }),
    }), getDeletions);
    expect(response.status).toBe(202);
    const { deletion: run } = await response.json();
    const deletions = await getDeletions();
    await expect.poll(async () => (await deletions.get(run.id)).status, { timeout: 40_000, interval: 250 }).not.toBe('running');
    const ended = await deletions.get(run.id);
    expect(ended.status, JSON.stringify(ended)).toBe('completed');
  });
});
