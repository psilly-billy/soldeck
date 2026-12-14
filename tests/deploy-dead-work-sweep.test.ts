/**
 * Work whose background job died is recorded by the worker, not by whoever opens a page: a change
 * stuck in "planning" with no job is marked failed, a rollback left "rolling out" by a web process
 * that stopped is marked failed, each with an Activity entry. Reads show both as stored
 * (tests/project-registration-read-only-views.test.ts). Projects the signed-in account cannot reach
 * are left alone.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ActorContext } from '../packages/core/src/actor';
import { FakeDeploymentExecutionAdapter } from '../packages/core/src/fakes/deployments';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import {
  applications, DEFAULT_ORGANIZATION_ID, reconcileOrphanedRollbacksEverywhere, reconcileStuckChangesEverywhere,
  runDeploymentWorker, runStructuralWorker,
} from '../packages/db/src/index';
import { createHarness } from './harness';

describe('dead background work is recorded by the worker', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  const actor: ActorContext = { organizationId: DEFAULT_ORGANIZATION_ID, actor: 'you@example.com', googleEmail: 'you@example.com' };

  beforeAll(async () => { harness = await createHarness(); });
  afterAll(async () => { await harness?.close(); });

  /** An environment with a service, a change stuck in "planning" without a job, and an orphaned rollback. */
  async function deadWork(name: string) {
    const target = await harness.targets.register({ projectId: `dead-work-${name}`, displayName: name, defaultRegion: 'us-central1' });
    const workspace = applications(harness.pool, actor);
    const app = await workspace.createApplication({ name });
    const env = await workspace.createEnvironment(app.id, { name, protectionTier: 'standard', cloudTargetId: target.id });
    const one = async (sql: string, values: unknown[]) => (await harness.pool.query<{ id: string }>(sql, values)).rows[0]!.id;
    const resource = await one(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, status)
      VALUES ($1, $2, 'service', 'web', '{}'::jsonb, 'pending') RETURNING id`, [DEFAULT_ORGANIZATION_ID, env.id]);
    const change = await one(`INSERT INTO structural_changes (organization_id, environment_id, resource_id, action, status, created_at)
      VALUES ($1, $2, $3, 'plan_apply', 'planning', clock_timestamp() - interval '1 hour') RETURNING id`,
    [DEFAULT_ORGANIZATION_ID, env.id, resource]);
    const rollback = await one(`INSERT INTO deployments (organization_id, environment_id, managed_resource_id, source_config,
        commit_sha, actor, status, revision_name)
      VALUES ($1, $2, $3, '{}'::jsonb, 'abc1234', 'you@example.com', 'rolling_out', 'web-00001-abc') RETURNING id`,
    [DEFAULT_ORGANIZATION_ID, env.id, resource]);
    return { target, env, change, rollback };
  }

  const statusOf = async (table: 'structural_changes' | 'deployments', id: string) =>
    (await harness.pool.query<{ status: string }>(`SELECT status FROM ${table} WHERE id = $1`, [id])).rows[0]!.status;
  const activity = async (environmentId: string) => (await harness.pool.query<{ action: string }>(
    `SELECT action FROM audit_log WHERE environment_id = $1 AND action IN ('structural_change_failed', 'deployment_failed') ORDER BY id`,
    [environmentId])).rows.map(row => row.action);

  it('records both as failed with an Activity entry, and leaves a project the account cannot reach alone', async () => {
    const seen = await deadWork('seen');
    const hidden = await deadWork('hidden');
    await reconcileStuckChangesEverywhere(harness.pool, [hidden.target.id]);
    await reconcileOrphanedRollbacksEverywhere(harness.pool, [hidden.target.id]);
    expect(await statusOf('structural_changes', seen.change)).toBe('failed');
    expect(await statusOf('deployments', seen.rollback)).toBe('failed');
    expect(await activity(seen.env.id)).toEqual(['structural_change_failed', 'deployment_failed']);
    expect(await statusOf('structural_changes', hidden.change)).toBe('planning');
    expect(await statusOf('deployments', hidden.rollback)).toBe('rolling_out');
    expect(await activity(hidden.env.id)).toEqual([]);
  });

  it('runs when the workers start (and then every minute)', async () => {
    const work = await deadWork('started');
    await runStructuralWorker(harness.pool, harness.boss, new FakeOpenTofuExecutionAdapter(), async () => {});
    await runDeploymentWorker(harness.pool, harness.boss, new FakeDeploymentExecutionAdapter());
    expect(await statusOf('structural_changes', work.change)).toBe('failed');
    expect(await statusOf('deployments', work.rollback)).toBe('failed');
    const { rows } = await harness.pool.query<{ name: string }>(`SELECT name FROM pgboss.schedule
      WHERE name IN ('structural-change-reconciliation', 'deployment-rollback-reconciliation') ORDER BY name`);
    expect(rows.map(row => row.name)).toEqual(['deployment-rollback-reconciliation', 'structural-change-reconciliation']);
  }, 30000);
});
