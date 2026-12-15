/**
 * A deployment that stops with "try again later" before anything reached Cloud Run (no Service
 * checkpoint, no submitted Job update): for example a ghcr.io image whose Artifact Registry remote
 * repository could not be read or created because Google did not answer. The queue tries it again; the
 * last try ends it as failed, and until then it can be tried again now or marked failed. It must never
 * stay open with no way to end it (open deployments block deleting their environment).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ActorContext } from '../packages/core/src/actor';
import { JobRolloutPending, ServiceRolloutPending } from '../packages/core/src/deployments';
import { FakeDeploymentExecutionAdapter } from '../packages/core/src/fakes/deployments';
import { FakeImageRegistry } from '../packages/gcp/src/fakes/image-registry';
import { applications, DEFAULT_ORGANIZATION_ID, deployments, runDeploymentWorker } from '../packages/db/src/index';
import { findEnvironmentBlockingWork } from '../packages/db/src/applications';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

const MESSAGE = 'Artifact Registry did not answer while Soldeck looked for the Artifact Registry repository soldeck-ghcr '
  + 'in us-central1 of project retry-checkpoint. Try again in a minute.';
const DIGEST = 'sha256:' + 'c'.repeat(64);

/** Throws "try again" before any checkpoint is saved, as the adapter's repository step does when Google does not answer. */
class RepositoryUnreachable extends FakeDeploymentExecutionAdapter {
  tries = 0;
  override async rolloutService(): Promise<never> {
    this.tries += 1;
    throw new ServiceRolloutPending(MESSAGE);
  }
  override async rollout(): Promise<never> {
    this.tries += 1;
    throw new JobRolloutPending(MESSAGE);
  }
}

describe('a deploy that must be tried again before anything reached Cloud Run', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  const actor: ActorContext = { organizationId: DEFAULT_ORGANIZATION_ID, actor: 'you@example.com', googleEmail: 'you@example.com' };
  const registry = new FakeImageRegistry().withMeasuredImages();
  const port = new RepositoryUnreachable();
  let projectCount = 0;

  beforeAll(async () => { harness = await createHarness(); });
  afterAll(async () => { await harness?.close(); });

  async function fixture(type: 'service' | 'job') {
    projectCount += 1;
    const projectId = `retry-checkpoint-${projectCount}`;
    const target = await harness.targets.register({ projectId, displayName: projectId, defaultRegion: 'us-central1' });
    const workspace = applications(harness.pool, actor);
    const app = await workspace.createApplication({ name: `retry${projectCount}` });
    const environment = await workspace.createEnvironment(app.id,
      { name: 'env', protectionTier: 'standard', cloudTargetId: target.id, reviewChanges: false }, new Set(['review_changes_off']));
    const { rows: [resource] } = await harness.pool.query<{ id: string }>(`INSERT INTO managed_resources
      (organization_id, environment_id, resource_type, name, spec, applied_spec, status, compute_driver)
      VALUES ($1, $2, $3, 'web', '{}', '{}', 'healthy', 'cloud_run') RETURNING id`, [DEFAULT_ORGANIZATION_ID, environment.id, type]);
    registry.withPullThroughRepository(projectId, 'us-central1', 'soldeck-ghcr');
    const store = deployments(harness.pool, harness.boss, actor, { imageResolver: registry.resolver() });
    const image = `us-central1-docker.pkg.dev/${projectId}/app/web@${DIGEST}`;
    const queued = await store.stageImage(resource.id, image, image, environment.id, type === 'service');
    return { store, environmentId: environment.id, resourceId: resource.id, deploymentId: queued.id };
  }

  /** Puts the deployment's queue job on its last try, as after the earlier tries ran out. */
  async function lastTry(deploymentId: string) {
    const { rowCount } = await harness.pool.query(`UPDATE pgboss.job SET retry_count = retry_limit
      WHERE name = 'run-deployment' AND data->>'deploymentId' = $1 AND state = 'created'`, [deploymentId]);
    expect(rowCount).toBe(1);
  }

  const row = async (id: string) => (await harness.pool.query(
    'SELECT status, error_message, completed_at IS NOT NULL AS ended, service_rollout, job_rollout FROM deployments WHERE id = $1', [id])).rows[0];

  it('stays queued between tries and can be marked failed; the last try ends it as failed (Service and Job)', async () => {
    // Made before the worker runs, so the last-try jobs are set up before anything picks them up.
    const waiting = await fixture('service');
    const service = await fixture('service');
    const job = await fixture('job');
    await lastTry(service.deploymentId);
    await lastTry(job.deploymentId);
    await runDeploymentWorker(harness.pool, harness.boss, port);

    // Last try: failed with the reason, and the environment is free again.
    for (const ended of [service, job]) {
      await expect.poll(async () => (await row(ended.deploymentId)).status, { timeout: WAIT_TIME_MS }).toBe('failed');
      const final = await row(ended.deploymentId);
      expect(final).toMatchObject({ ended: true, service_rollout: null });
      expect(final.error_message).toBe(`${MESSAGE} Soldeck tried 9 times and stopped. Nothing was sent to Cloud Run. Deploy again once the problem has cleared.`);
      expect(await findEnvironmentBlockingWork(harness.pool, DEFAULT_ORGANIZATION_ID, [ended.environmentId])).not.toBe('active');
    }
    // The Job was never shown as "rolling out" with nothing to recover.
    const audit = await harness.pool.query(`SELECT action FROM audit_log WHERE details->>'deploymentId' = $1 AND action = 'deployment_failed'`,
      [job.deploymentId]);
    expect(audit.rowCount).toBe(1);

    // An earlier try: still open, waiting for the queue's next try, with the reason; it can be ended now.
    await expect.poll(async () => (await row(waiting.deploymentId)).error_message, { timeout: WAIT_TIME_MS }).toBe(MESSAGE);
    expect(await row(waiting.deploymentId)).toMatchObject({ status: 'queued', ended: false, service_rollout: null });
    await expect(waiting.store.recoverRollout(waiting.resourceId, waiting.deploymentId, 'mark_failed', 'wrong', waiting.environmentId))
      .rejects.toThrow('Enter the exact confirmation name');
    const failed = await waiting.store.recoverRollout(waiting.resourceId, waiting.deploymentId, 'mark_failed', 'web', waiting.environmentId);
    expect(failed).toMatchObject({ status: 'failed' });
    expect(await findEnvironmentBlockingWork(harness.pool, DEFAULT_ORGANIZATION_ID, [waiting.environmentId])).not.toBe('active');
    expect(port.tries).toBeGreaterThanOrEqual(3);
  });
});
