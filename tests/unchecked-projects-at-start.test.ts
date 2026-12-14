/**
 * Projects an older version of Soldeck added without a connection check show "Not checked yet".
 * When the worker starts it queues the check once, only for such projects the signed-in account's
 * reach row says it reaches. A check is stored on the shared project record, so a project the
 * account does not reach (or has no answer for) is never checked as that account, and nothing
 * happens while nobody is signed in.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CONNECTION_CHECK_QUEUE, DEFAULT_ORGANIZATION_ID, queueChecksForUncheckedProjects, STARTUP_CHECK_ACTOR, type BackgroundWorkGate,
} from '../packages/db/src/index';
import { createHarness } from './harness';

const ACCOUNT = 'you@example.com';
const OTHER = 'colleague@example.com';

describe('projects not checked yet, at worker start', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;

  beforeAll(async () => { harness = await createHarness(); });
  afterAll(async () => { await harness?.close(); });

  /** A stored project left as an older version left it: "Not checked yet", and how each account last saw it. */
  async function project(name: string, reach: Record<string, boolean>, extra = '') {
    const target = await harness.targets.register({ projectId: `start-${name}`, displayName: name, defaultRegion: 'us-central1' });
    await harness.pool.query(`UPDATE cloud_targets SET status = 'unverified', verification_id = NULL ${extra} WHERE id = $1`, [target.id]);
    await harness.pool.query(`DELETE FROM pgboss.job WHERE data->>'targetId' = $1`, [target.id]);
    for (const [account, reachable] of Object.entries(reach)) {
      await harness.pool.query(`INSERT INTO account_project_reach (account, project_id, reachable, checked_at, seen_at)
        VALUES ($1, $2, $3, clock_timestamp(), CASE WHEN $3 THEN clock_timestamp() END)`, [account, target.projectId, reachable]);
    }
    return target.id;
  }

  const gate = (paused: boolean, hiddenCloudTargetIds: string[] = []): BackgroundWorkGate => ({
    check: async () => paused ? { paused: true, reason: 'signed_out' } : { paused: false, reason: null },
    hidden: async () => paused ? null : { organizationId: DEFAULT_ORGANIZATION_ID, account: ACCOUNT, hiddenCloudTargetIds, hiddenProjectIds: [] },
  });
  const statusOf = async (id: string) => (await harness.pool.query<{ status: string }>(
    'SELECT status FROM cloud_targets WHERE id = $1', [id])).rows[0]!.status;

  it('queues one check for each project this account reaches, and leaves every other project as it is', async () => {
    const reached = await project('reached', { [ACCOUNT]: true });
    const notReached = await project('not-reached', { [ACCOUNT]: false, [OTHER]: true });
    const noAnswer = await project('no-answer', {});
    const othersOnly = await project('others-only', { [OTHER]: true });
    const disconnected = await project('disconnected', { [ACCOUNT]: true }, `, disconnected_at = clock_timestamp()`);
    const checked = await project('checked', { [ACCOUNT]: true });
    await harness.pool.query(`UPDATE cloud_targets SET status = 'failed' WHERE id = $1`, [checked]);

    // Signed out: nothing.
    expect(await queueChecksForUncheckedProjects(harness.pool, harness.boss, gate(true))).toBe(0);
    expect(await statusOf(reached)).toBe('unverified');

    expect(await queueChecksForUncheckedProjects(harness.pool, harness.boss, gate(false, [notReached, othersOnly, noAnswer]))).toBe(1);
    expect(await statusOf(reached)).toBe('verifying');
    for (const id of [notReached, noAnswer, othersOnly, disconnected]) expect(await statusOf(id)).toBe('unverified');
    expect(await statusOf(checked)).toBe('failed');
    const { rows: jobs } = await harness.pool.query<{ targetId: string }>(
      `SELECT data->>'targetId' AS "targetId" FROM pgboss.job WHERE name = $1`, [CONNECTION_CHECK_QUEUE]);
    expect(jobs.map(job => job.targetId).filter(id => [reached, notReached, noAnswer, othersOnly, disconnected, checked].includes(id)))
      .toEqual([reached]);
    const { rows: activity } = await harness.pool.query<{ actor: string; action: string }>(
      `SELECT actor, action FROM audit_log WHERE cloud_target_id = $1 AND action = 'verification_requested' ORDER BY id DESC LIMIT 1`, [reached]);
    expect(activity).toEqual([{ actor: STARTUP_CHECK_ACTOR, action: 'verification_requested' }]);

    // A second start finds nothing left to check.
    expect(await queueChecksForUncheckedProjects(harness.pool, harness.boss, gate(false, [notReached, othersOnly, noAnswer]))).toBe(0);
  });

  it('needs the reach row itself to say "reachable", even when the hidden list misses the project', async () => {
    const stale = await project('said-no', { [ACCOUNT]: false });
    const unknown = await project('never-asked', {});
    expect(await queueChecksForUncheckedProjects(harness.pool, harness.boss, gate(false, []))).toBe(0);
    expect(await statusOf(stale)).toBe('unverified');
    expect(await statusOf(unknown)).toBe('unverified');
  });
});
