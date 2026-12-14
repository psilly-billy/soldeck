/**
 * Ownership changes (adopt, release, "This is mine") whose background job died, and previews whose
 * time to confirm ran out, are recorded by the ownership worker every minute, not by whoever opens a
 * page (tests/project-registration-read-only-views.test.ts checks that reads write nothing).
 * Projects the signed-in account cannot reach are left alone.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeResourceAdoptionAdapter } from '../apps/worker/src/fakes/resource-adoption-adapter';
import { runResourceAdoptionWorker } from '../apps/worker/src/resource-adoption-worker';
import { applications, DEFAULT_ORGANIZATION_ID, reconcileOwnershipChangesEverywhere } from '../packages/db/src/index';
import { createHarness } from './harness';

describe('dead and expired ownership changes are recorded by the worker', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;

  beforeAll(async () => { harness = await createHarness(); });
  afterAll(async () => { await harness?.close(); });

  /** A project with a planning change (no job), an executing change that started changing Google Cloud (no job), and an expired preview. */
  async function deadWork(name: string) {
    const target = await harness.targets.register({ projectId: `own-${name}`, displayName: name, defaultRegion: 'us-central1' });
    // One active ownership change per environment, so each gets its own.
    const insert = async (service: string, status: string, extra: { metadata?: object; expired?: boolean } = {}) =>
      (await harness.pool.query<{ id: string }>(`INSERT INTO resource_ownership_changes
          (organization_id, environment_id, cloud_target_id, actor, request_id, request_digest, action, status, project_id, region,
           native_name, managed_resource_id, execution_metadata, expires_at)
        VALUES ($1, $8, $2, 'you@example.com', gen_random_uuid()::text, 'digest', 'adopt', $3, $4, 'us-central1', $5,
          gen_random_uuid(), $6::jsonb, CASE WHEN $7 THEN clock_timestamp() - interval '1 minute' END) RETURNING id`,
      [DEFAULT_ORGANIZATION_ID, target.id, status, target.projectId, service, extra.metadata ? JSON.stringify(extra.metadata) : null,
        extra.expired ?? false,
        (await applications(harness.pool, DEFAULT_ORGANIZATION_ID).createProjectEnvironment(target.id, { name: service, protectionTier: 'standard' })).id,
      ])).rows[0]!.id;
    return {
      planning: await insert('planning-svc', 'planning'),
      executing: await insert('executing-svc', 'executing', { metadata: { mutationStarted: true } }),
      preview: await insert('preview-svc', 'awaiting_confirmation', { expired: true }),
    };
  }

  const statusOf = async (id: string) => (await harness.pool.query<{ status: string }>(
    'SELECT status FROM resource_ownership_changes WHERE id = $1', [id])).rows[0]!.status;

  it('records dead changes as failed or needing recovery and expired previews as expired; leaves a hidden project alone', async () => {
    const seen = await deadWork('seen');
    const hidden = await deadWork('hidden');
    const hiddenTarget = (await harness.pool.query<{ id: string }>(
      `SELECT id FROM cloud_targets WHERE project_id = 'own-hidden'`)).rows[0]!.id;
    await reconcileOwnershipChangesEverywhere(harness.pool, [hiddenTarget]);
    expect(await statusOf(seen.planning)).toBe('failed');
    expect(await statusOf(seen.executing)).toBe('recovery_required');
    expect(await statusOf(seen.preview)).toBe('expired');
    expect(await statusOf(hidden.planning)).toBe('planning');
    expect(await statusOf(hidden.executing)).toBe('executing');
    expect(await statusOf(hidden.preview)).toBe('awaiting_confirmation');
  });

  it('runs when the ownership worker starts (and then every minute)', async () => {
    const work = await deadWork('started');
    await runResourceAdoptionWorker(harness.pool, harness.boss, new FakeResourceAdoptionAdapter());
    expect(await statusOf(work.planning)).toBe('failed');
    expect(await statusOf(work.preview)).toBe('expired');
    const { rows } = await harness.pool.query(`SELECT name FROM pgboss.schedule WHERE name = 'resource-ownership-reconciliation'`);
    expect(rows).toHaveLength(1);
  }, 30000);
});
