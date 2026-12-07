/**
 * The signed-in Google account sees, and the worker works on, only the stored projects that account
 * can reach in Google Cloud (round 21). Two and three accounts with different projects, against
 * simulated Google answers: no real second account is signed in anywhere.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ActorContext } from '../packages/core/src/actor';
import type { GoogleProjectLifecycle } from '../packages/core/src/project-deletion';
import {
  applications, backgroundHiddenTargets, cloudTargets, createBackgroundWorkGate, DEFAULT_ORGANIZATION_ID, gateBackgroundWork,
  projectDeletions, readSoldeckSession, runDiscoverySchedulerTick, saveSoldeckSession,
} from '../packages/db/src/index';
import { auditLogExplorer } from '../packages/db/src/audit-log';
import {
  cloudTargetsOfEntities, collectUuids, expireProjectReach, hiddenEntityIds, PROJECT_REACH_TTL_MS, resolveProjectReach,
} from '../packages/db/src/project-reach';
import { FakeProjectLifecycleAdapter } from '../packages/core/src/project-deletion';
import { forgetAccountLocalState } from '../apps/web/src/lib/account-local-state';
import { createHarness } from './harness';

const A = 'a@example.com';
const B = 'b@example.com';
const C = 'c@example.com';
const ORG = DEFAULT_ORGANIZATION_ID;

let harness: Awaited<ReturnType<typeof createHarness>>;
/** Which projects Google shows each account. */
const sees: Record<string, Set<string>> = { [A]: new Set(), [B]: new Set(), [C]: new Set() };
/** The account Google is asked as: the probe has no account of its own, like the real adapter. */
let asking = A;
let offline = false;
const asked: string[] = [];
const probe = {
  async readProject(projectId: string): Promise<GoogleProjectLifecycle> {
    asked.push(`${asking} ${projectId}`);
    if (offline) return { state: 'UNKNOWN', deleteTime: null };
    return { state: sees[asking]!.has(projectId) ? 'ACTIVE' : 'NOT_VISIBLE', deleteTime: null };
  },
};
const reachOf = (account: string, options: { refresh?: boolean; now?: number } = {}) => {
  asking = account;
  return resolveProjectReach(harness.pool, probe, ORG, account, options);
};
const actorOf = async (account: string): Promise<ActorContext> => ({
  actor: account, googleEmail: account, organizationId: ORG, hiddenCloudTargetIds: (await reachOf(account)).hiddenCloudTargetIds,
});

interface Project { id: string; projectId: string; environmentId: string; applicationId: string }
let onlyA: Project;
let shared: Project;
let onlyB: Project;

async function connect(projectId: string, name: string): Promise<Project> {
  const target = await harness.targets.register({ projectId, displayName: name, defaultRegion: 'europe-west1' });
  const environment = await applications(harness.pool, ORG).createProjectEnvironment(target.id, { name: 'dev', protectionTier: 'standard' });
  return { id: target.id, projectId, environmentId: environment.id, applicationId: environment.applicationId };
}

beforeAll(async () => {
  harness = await createHarness();
  onlyA = await connect('example-only-a', 'Only A');
  shared = await connect('example-shared', 'Shared');
  onlyB = await connect('example-only-b', 'Only B');
  sees[A] = new Set([onlyA.projectId, shared.projectId]);
  sees[B] = new Set([shared.projectId, onlyB.projectId]);
}, 60_000);
afterAll(async () => { await harness?.close(); }, 30_000);
beforeEach(() => { offline = false; });

describe('what each account can reach', () => {
  test('two accounts with overlapping projects each see their own, and an account with none sees nothing', async () => {
    expect((await reachOf(A)).hiddenCloudTargetIds).toEqual([onlyB.id]);
    expect((await reachOf(A)).hiddenProjectIds).toEqual([onlyB.projectId]);
    expect((await reachOf(B)).hiddenCloudTargetIds).toEqual([onlyA.id]);
    expect((await reachOf(C)).hiddenCloudTargetIds.sort()).toEqual([onlyA.id, shared.id, onlyB.id].sort());
    // Nothing was deleted or changed in what Soldeck stores.
    const { rows: [{ count }] } = await harness.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM cloud_targets');
    expect(count).toBe(3);
  });

  test('Google is asked once per account and project, then again after 15 minutes or on refresh', async () => {
    await reachOf(A);
    asked.length = 0;
    await reachOf(A);
    await reachOf(A, { now: Date.now() + PROJECT_REACH_TTL_MS - 1_000 });
    expect(asked).toEqual([]);
    await reachOf(A, { now: Date.now() + PROJECT_REACH_TTL_MS + 1_000 });
    expect(asked.sort()).toEqual([`${A} ${onlyA.projectId}`, `${A} ${onlyB.projectId}`, `${A} ${shared.projectId}`]);
    asked.length = 0;
    await reachOf(A, { refresh: true });
    expect(asked).toHaveLength(3);
  });

  test('an account that loses its access stops seeing the project; one that gains it sees it', async () => {
    sees[A]!.delete(shared.projectId);
    sees[C]!.add(onlyA.projectId);
    try {
      expect((await reachOf(A, { refresh: true })).hiddenCloudTargetIds.sort()).toEqual([shared.id, onlyB.id].sort());
      expect((await reachOf(C, { refresh: true })).hiddenCloudTargetIds.sort()).toEqual([shared.id, onlyB.id].sort());
    } finally {
      sees[A]!.add(shared.projectId);
      sees[C]!.delete(onlyA.projectId);
      await reachOf(A, { refresh: true });
      await reachOf(C, { refresh: true });
    }
  });

  test('when Google cannot be asked the last answer stands, and a project never asked about stays hidden', async () => {
    await reachOf(A, { refresh: true });
    offline = true;
    expect((await reachOf(A, { refresh: true })).hiddenCloudTargetIds).toEqual([onlyB.id]);
    const stranger = 'd@example.com';
    sees[stranger] = new Set([shared.projectId]);
    expect((await reachOf(stranger)).hiddenCloudTargetIds).toHaveLength(3);
    offline = false;
    // Asked again at the next call: nothing was remembered for it.
    expect((await reachOf(stranger)).hiddenCloudTargetIds.sort()).toEqual([onlyA.id, onlyB.id].sort());
  });

  test('signing out makes Soldeck ask Google again at the next sign-in', async () => {
    await reachOf(B);
    await expireProjectReach(harness.pool, B);
    asked.length = 0;
    await reachOf(B);
    expect(asked).toHaveLength(3);
    expect(asked.every(line => line.startsWith(B))).toBe(true);
  });

  test('a project deleted in Google Cloud stays listed for accounts that could reach it, and for nobody else', async () => {
    const gone = await connect('example-deleted', 'Deleted');
    sees[A]!.add(gone.projectId);
    await reachOf(A, { refresh: true });
    await reachOf(B, { refresh: true });
    // Deleted from Soldeck by A, and Google has since removed it for good: it shows it to nobody.
    await harness.pool.query(`UPDATE cloud_targets SET disconnected_at = now(), google_deleted_at = now() - interval '31 days',
      google_deleted_from = 'soldeck', google_deleted_by = $2, google_purged_at = now() WHERE id = $1`, [gone.id, A]);
    sees[A]!.delete(gone.projectId);
    const deletedFor = async (account: string) => (await projectDeletions(harness.pool, harness.boss, await actorOf(account),
      { lifecycle: new FakeProjectLifecycleAdapter() }).listDeleted()).map(project => project.projectId);
    await reachOf(A, { refresh: true });
    expect(await deletedFor(A)).toEqual([gone.projectId]);
    expect(await deletedFor(B)).toEqual([]);
    expect((await reachOf(B)).hiddenProjectIds).toContain(gone.projectId);
    await harness.pool.query('DELETE FROM cloud_targets WHERE id = $1', [gone.id]).catch(async () => {
      await harness.pool.query('UPDATE cloud_targets SET deleted_dismissed_at = now() WHERE id = $1', [gone.id]);
    });
  });
});

describe('what the lists show', () => {
  test('projects, groupings, Environments and Activity leave out what the account cannot reach', async () => {
    const [a, b, c] = await Promise.all([actorOf(A), actorOf(B), actorOf(C)]);
    const projects = async (actor: ActorContext) =>
      (await cloudTargets(harness.pool, harness.boss, actor).list({ readOnly: true })).map(target => target.projectId).sort();
    expect(await projects(a)).toEqual([onlyA.projectId, shared.projectId].sort());
    expect(await projects(b)).toEqual([onlyB.projectId, shared.projectId].sort());
    expect(await projects(c)).toEqual([]);

    // (The grouping of the project the earlier test deleted is not part of this comparison.)
    const groupings = async (actor: ActorContext) => (await applications(harness.pool, actor).listApplications())
      .map(app => app.name).filter(name => name !== 'example-deleted').sort();
    expect(await groupings(a)).toEqual([onlyA.projectId, shared.projectId].sort());
    expect(await groupings(c)).toEqual([]);

    const activity = async (actor: ActorContext) =>
      JSON.stringify(await auditLogExplorer(harness.pool, ORG, actor.hiddenCloudTargetIds).query({ limit: 100 }));
    expect(await activity(a)).toContain(onlyA.projectId);
    expect(await activity(a)).not.toContain(onlyB.projectId);
    expect(await activity(b)).not.toContain(onlyA.projectId);
    expect(await activity(b)).toContain(shared.projectId);
    expect(JSON.parse(await activity(c)).entries).toEqual([]);
    const options = JSON.stringify(await auditLogExplorer(harness.pool, ORG, b.hiddenCloudTargetIds).listFilterOptions());
    expect(options).not.toContain(onlyA.projectId);
    expect(options).not.toContain(onlyA.id);
    expect(options).toContain(onlyB.projectId);
  });

  test('a grouping with Environments in two projects stays, without the Environments in the hidden project', async () => {
    // An Environment of the shared grouping that lives in A's own project.
    const { rows: [{ id: mixedEnvironment }] } = await harness.pool.query<{ id: string }>(
      `INSERT INTO environments (organization_id, application_id, cloud_target_id, name, protection_tier)
       VALUES ($1, $2, $3, 'elsewhere', 'standard') RETURNING id`, [ORG, shared.applicationId, onlyA.id]);
    try {
      const b = await actorOf(B);
      expect(await hiddenEntityIds(harness.pool, ORG, [shared.applicationId, mixedEnvironment, onlyA.applicationId], b.hiddenCloudTargetIds!))
        .toEqual(expect.arrayContaining([mixedEnvironment, onlyA.applicationId]));
      expect(await hiddenEntityIds(harness.pool, ORG, [shared.applicationId], b.hiddenCloudTargetIds!)).toEqual([]);
      const names = (await applications(harness.pool, b).listEnvironments(shared.applicationId)).map(environment => environment.name);
      expect(names).toEqual(['dev']);
      const all = (await applications(harness.pool, await actorOf(A)).listEnvironments(shared.applicationId)).map(environment => environment.name);
      expect(all.sort()).toEqual(['dev', 'elsewhere']);
    } finally {
      await harness.pool.query('DELETE FROM environments WHERE id = $1', [mixedEnvironment]);
    }
  });

  test('ids are found wherever a request or a job carries them, and unknown ids name nothing', async () => {
    const unknown = randomUUID();
    expect([...collectUuids({ a: [`x/${onlyA.id}/y`], b: { c: onlyB.environmentId.toUpperCase() }, d: 7 })].sort())
      .toEqual([onlyA.id, onlyB.environmentId].sort());
    const targets = await cloudTargetsOfEntities(harness.pool, ORG, [onlyA.environmentId, onlyA.applicationId, unknown]);
    expect(targets.get(onlyA.environmentId)).toEqual([onlyA.id]);
    expect(targets.get(onlyA.applicationId)).toEqual([onlyA.id]);
    expect(targets.has(unknown)).toBe(false);
  });
});

describe('the worker', () => {
  const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const jobState = async (queue: string, id: string) => {
    const { rows: [row] } = await harness.pool.query<{ state: string; retry_count: number }>(
      'SELECT state, retry_count FROM pgboss.job WHERE name = $1 AND id = $2', [queue, id]);
    return row;
  };

  beforeAll(async () => {
    const gate = createBackgroundWorkGate({
      readSessionAccount: async () => (await readSoldeckSession(harness.pool))?.account ?? null,
      // The Google account on this computer is whoever is signed in to Soldeck in these tests.
      readGcloudAccount: async () => (await readSoldeckSession(harness.pool))?.account ?? null,
      gcloudCacheMs: 0,
      readHiddenProjects: async account => ({ organizationId: ORG, ...await reachOf(account) }),
    });
    gateBackgroundWork(harness.boss, harness.pool, gate, { holdSeconds: 1, unreachableHoldSeconds: 1 });
  });

  test('a change queued by A for a project B cannot reach waits while B is signed in, and runs when A is back', async () => {
    const queue = `project-reach-${randomUUID()}`;
    await harness.boss.createQueue(queue);
    const ran: string[] = [];
    await harness.boss.work<{ environmentId: string }>(queue, { pollingIntervalSeconds: 0.5 }, async jobs => {
      for (const job of jobs) ran.push(job.data.environmentId);
    });
    await saveSoldeckSession(harness.pool, B);
    const forOnlyA = (await harness.boss.send(queue, { organizationId: ORG, environmentId: onlyA.environmentId }, { retryLimit: 2 }))!;
    const forShared = (await harness.boss.send(queue, { organizationId: ORG, environmentId: shared.environmentId }))!;

    // B can reach the shared project: that job runs as B. The other one is never started.
    await expect.poll(() => ran, { timeout: 10_000 }).toEqual([shared.environmentId]);
    await pause(2_500);
    expect(ran).toEqual([shared.environmentId]);
    // Put back every time the worker takes it: waiting, with no attempt used and no failure.
    await expect.poll(() => jobState(queue, forOnlyA), { timeout: 5_000, interval: 50 }).toEqual({ state: 'created', retry_count: 0 });
    expect((await jobState(queue, forShared)).state).toBe('completed');
    const skipped = await backgroundHiddenTargets(harness.boss);
    expect(skipped).toContain(onlyA.id);
    expect(skipped).not.toContain(shared.id);
    expect(skipped).not.toContain(onlyB.id);

    await saveSoldeckSession(harness.pool, A);
    await expect.poll(() => ran, { timeout: 10_000 }).toEqual([shared.environmentId, onlyA.environmentId]);
    await expect.poll(() => jobState(queue, forOnlyA), { timeout: 5_000 }).toEqual({ state: 'completed', retry_count: 0 });
  }, 40_000);

  test('a job that names a hidden project by its GCP project id waits too', async () => {
    const queue = `project-reach-${randomUUID()}`;
    await harness.boss.createQueue(queue);
    const ran: string[] = [];
    await harness.boss.work<{ projectId: string }>(queue, { pollingIntervalSeconds: 0.5 }, async jobs => {
      for (const job of jobs) ran.push(job.data.projectId);
    });
    await saveSoldeckSession(harness.pool, A);
    const id = (await harness.boss.send(queue, { projectId: onlyB.projectId }))!;
    await pause(2_500);
    expect(ran).toEqual([]);
    await expect.poll(() => jobState(queue, id), { timeout: 5_000, interval: 50 }).toEqual({ state: 'created', retry_count: 0 });
    await saveSoldeckSession(harness.pool, B);
    await expect.poll(() => ran, { timeout: 10_000 }).toEqual([onlyB.projectId]);
  }, 30_000);

  test('the scheduled sync skips projects the signed-in account cannot reach and leaves them due', async () => {
    await harness.pool.query(`UPDATE cloud_targets SET status = 'healthy' WHERE id = ANY($1::uuid[])`, [[onlyA.id, shared.id, onlyB.id]]);
    await harness.pool.query(`UPDATE target_discovery_schedules SET enabled = true, next_run_at = now() - interval '1 minute'
      WHERE cloud_target_id = ANY($1::uuid[])`, [[onlyA.id, shared.id, onlyB.id]]);
    await saveSoldeckSession(harness.pool, A);
    expect(await runDiscoverySchedulerTick(harness.pool, harness.boss)).toBe(2);
    const { rows } = await harness.pool.query<{ cloud_target_id: string; due: boolean }>(
      `SELECT cloud_target_id, next_run_at <= now() AS due FROM target_discovery_schedules WHERE cloud_target_id = ANY($1::uuid[])`,
      [[onlyA.id, shared.id, onlyB.id]]);
    expect(Object.fromEntries(rows.map(row => [row.cloud_target_id, row.due])))
      .toEqual({ [onlyA.id]: false, [shared.id]: false, [onlyB.id]: true });
    // B signs in: its own project is synced now.
    await saveSoldeckSession(harness.pool, B);
    expect(await runDiscoverySchedulerTick(harness.pool, harness.boss)).toBe(1);
  }, 30_000);
});

describe('the browser', () => {
  test('keys that carry a project are forgotten when the account changes; preferences stay', () => {
    const data = new Map<string, string>([
      ['soldeck-theme', 'dark'], ['soldeck-default-region', 'europe-west1'], ['soldeck-sensitive', '{}'],
      ['soldeck-legacy-operator-dismissed:example-only-a', '1'], ['soldeck-project-creation-dismissed', randomUUID()],
    ]);
    const storage = {
      get length() { return data.size; },
      key: (index: number) => [...data.keys()][index] ?? null,
      removeItem: vi.fn((key: string) => { data.delete(key); }),
    };
    forgetAccountLocalState(storage);
    expect([...data.keys()].sort()).toEqual(['soldeck-default-region', 'soldeck-sensitive', 'soldeck-theme']);
    // Storage that throws (private mode) is not an error.
    expect(() => forgetAccountLocalState({ get length(): number { throw new Error('blocked'); }, key: () => null, removeItem: () => {} })).not.toThrow();
  });
});
