/**
 * The signed-in Google account sees, and the worker works on, only the stored projects that account
 * can reach in Google Cloud. Two and three accounts with different projects, against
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
  cloudTargetsOfEntities, collectStrings, collectUuids, expireProjectReach, hiddenEntityIds, PROJECT_REACH_TTL_MS, PROJECT_SCOPED_ID_TABLES,
  resolveProjectReach,
} from '../packages/db/src/project-reach';
import { FakeProjectLifecycleAdapter } from '../packages/core/src/fakes/project-deletion';
import { forgetAccountLocalState } from '../apps/web/src/lib/account-local-state';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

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
});
afterAll(async () => { await harness?.close(); });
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
      (await cloudTargets(harness.pool, harness.boss, actor).list()).map(target => target.projectId).sort();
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
      // `default`: the environment the shared project got when it was added.
      expect(names.sort()).toEqual(['default', 'dev']);
      const all = (await applications(harness.pool, await actorOf(A)).listEnvironments(shared.applicationId)).map(environment => environment.name);
      expect(all.sort()).toEqual(['default', 'dev', 'elsewhere']);
    } finally {
      await harness.pool.query('DELETE FROM environments WHERE id = $1', [mixedEnvironment]);
    }
  });

  test('ids are found wherever a request or a job carries them, and unknown ids name nothing', async () => {
    const unknown = randomUUID();
    expect([...collectUuids({ a: [`x/${onlyA.id}/y`], b: { c: onlyB.environmentId.toUpperCase() }, d: 7 })].sort())
      .toEqual([onlyA.id, onlyB.environmentId].sort());
    // Every spelling PostgreSQL reads as the same id is found, and answered in the usual spelling.
    const id = onlyA.environmentId;
    const digits = id.replace(/-/g, '');
    const everyFour = digits.match(/.{4}/g)!.join('-');
    const spellings = [
      digits, digits.toUpperCase(), everyFour, `{${id}}`, `{${digits}}`, `${digits.slice(0, 12)}-${digits.slice(12)}`,
      `x=${digits}&y`, `"${everyFour.toUpperCase()}"`,
    ];
    for (const spelling of spellings) {
      expect([...collectUuids(spelling)], spelling).toEqual([id]);
      expect([...collectUuids({ nested: [{ deep: spelling }] })], spelling).toEqual([id]);
      // PostgreSQL agrees that it is the same id (the reason the guard must find it).
      const bare = spelling.replace(/^x=|&y$|"/g, '');
      const { rows: [row] } = await harness.pool.query<{ same: boolean }>('SELECT $1::uuid = $2::uuid AS same', [bare, id]);
      expect(row.same, spelling).toBe(true);
    }
    // A longer run of hexadecimal digits is not an id: a commit SHA, a SHA-256.
    expect([...collectUuids(`${digits}abcdef12`)]).toEqual([]);
    expect([...collectUuids('a'.repeat(64))]).toEqual([]);
    expect([...collectUuids(digits.slice(0, 31))]).toEqual([]);
    const targets = await cloudTargetsOfEntities(harness.pool, ORG, [onlyA.environmentId, onlyA.applicationId, unknown]);
    expect(targets.get(onlyA.environmentId)).toEqual([onlyA.id]);
    expect(targets.get(onlyA.applicationId)).toEqual([onlyA.id]);
    expect(targets.has(unknown)).toBe(false);
  });

  test('an id of every kind of row that belongs to a project is traced to that project', async () => {
    const pool = harness.pool;
    const one = async (sql: string, values: unknown[]) => String((await pool.query<{ id: string }>(sql, values)).rows[0]!.id);
    /** One row in every table the guard looks ids up in, all belonging to `project`. Table name → id. */
    const seed = async (project: Project): Promise<Record<string, string>> => {
      const tag = randomUUID().slice(0, 8);
      const resource = await one(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, status)
        VALUES ($1, $2, 'service', $3, '{}'::jsonb, 'healthy') RETURNING id`, [ORG, project.environmentId, `svc-${tag}`]);
      const operation = await one(`INSERT INTO operations
          (organization_id, operation_type, ownership, resource_id, resource_name, cloud_target_id, environment_id, status)
        VALUES ($1, 'db_backup', 'managed', $2, $3, $4, $5, 'succeeded') RETURNING id`,
      [ORG, resource, `svc-${tag}`, project.id, project.environmentId]);
      const change = await one(`INSERT INTO structural_changes (organization_id, environment_id, resource_id, action, status)
        VALUES ($1, $2, $3, 'plan_apply', 'succeeded') RETURNING id`, [ORG, project.environmentId, resource]);
      const discovery = randomUUID();
      await pool.query(`INSERT INTO discovery_runs (organization_id, cloud_target_id, discovery_id, inventory, architecture)
        VALUES ($1, $2, $3, '{}'::jsonb, '{}'::jsonb)`, [ORG, project.id, discovery]);
      await pool.query(`INSERT INTO discovery_snapshots (organization_id, cloud_target_id, discovery_id, project_id, requested_at,
          completed_at, inventory_status, coverage, resources, correlations)
        VALUES ($1, $2, $3, $4, clock_timestamp(), clock_timestamp(), 'succeeded', '[]'::jsonb, '[]'::jsonb, '[]'::jsonb)`,
      [ORG, project.id, discovery, project.projectId]);
      await pool.query(`INSERT INTO discovery_comparisons (organization_id, cloud_target_id, discovery_id, scope_results, changes)
        VALUES ($1, $2, $3, '[]'::jsonb, '[]'::jsonb)`, [ORG, project.id, discovery]);
      return {
        cloud_targets: project.id,
        environments: project.environmentId,
        applications: project.applicationId,
        managed_resources: resource,
        operations: operation,
        structural_changes: change,
        discovery_runs: discovery,
        external_resources: await one(`INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region)
          VALUES ($1, $2, 'service', $3, 'europe-west1') RETURNING id`, [ORG, project.id, `ext-${tag}`]),
        operation_transfer_grants: await one(`INSERT INTO operation_transfer_grants
            (organization_id, operation_id, id, project_id, bucket, member, role, added_by_soldeck, state)
          VALUES ($1, $2, gen_random_uuid(), $3, 'a-bucket', 'user:someone@example.com', 'roles/storage.objectViewer', false, 'cleaned')
          RETURNING id`, [ORG, operation, project.projectId]),
        deployments: await one(`INSERT INTO deployments (organization_id, environment_id, managed_resource_id, source_config, commit_sha, actor, status)
          VALUES ($1, $2, $3, '{}'::jsonb, 'abc1234', 'someone@example.com', 'succeeded') RETURNING id`,
        [ORG, project.environmentId, resource]),
        environment_teardowns: await one(`INSERT INTO environment_teardowns (organization_id, environment_id, status)
          VALUES ($1, $2, 'failed') RETURNING id`, [ORG, project.environmentId]),
        blueprint_launches: await one(`INSERT INTO blueprint_launches
            (organization_id, environment_id, blueprint_id, blueprint_version, request_id, params_hash, structural_change_id, actor)
          VALUES ($1, $2, 'web-app', 1, gen_random_uuid(), 'hash', $3, 'someone@example.com') RETURNING id`,
        [ORG, project.environmentId, change]),
        resource_ownership_changes: await one(`INSERT INTO resource_ownership_changes
            (organization_id, cloud_target_id, actor, request_id, request_digest, action, status, project_id, region, native_name, managed_resource_id)
          VALUES ($1, $2, 'someone@example.com', $3, 'digest', 'adopt', 'failed', $4, 'europe-west1', $5, $6) RETURNING id`,
        [ORG, project.id, randomUUID(), project.projectId, `ext-${tag}`, randomUUID()]),
        database_admin_mutations: await one(`INSERT INTO database_admin_mutations
            (organization_id, id, database_id, cloud_target_id, project_id, instance_name, region, kind, object_name,
             requested_by, requested_role, status, stage)
          VALUES ($1, gen_random_uuid(), gen_random_uuid(), $2, $3, 'db', 'europe-west1', 'user', 'app',
            'someone@example.com', 'owner', 'failed', 'complete') RETURNING id`, [ORG, project.id, project.projectId]),
        database_backups: await one(`INSERT INTO database_backups
            (organization_id, ownership, database_id, database_name, cloud_target_id, external_backup_id, status)
          VALUES ($1, 'managed', gen_random_uuid(), 'db', $2, $3, 'succeeded') RETURNING id`, [ORG, project.id, `backup-${tag}`]),
        drift_review_items: await one(`INSERT INTO drift_review_items
            (organization_id, cloud_target_id, discovery_id, change_key, resource_type, scope, region, native_name, kind, classification, observed_at)
          VALUES ($1, $2, $3, $4, 'service', 'region', 'europe-west1', 'svc', 'added', 'out_of_band', clock_timestamp()) RETURNING id`,
        [ORG, project.id, discovery, `key-${tag}`]),
        cloud_audits: await one(`INSERT INTO cloud_audits (organization_id, cloud_target_id, status)
          VALUES ($1, $2, 'succeeded') RETURNING id`, [ORG, project.id]),
        iam_mutation_requests: await one(`INSERT INTO iam_mutation_requests
            (id, organization_id, cloud_target_id, request_id, payload_hash, action, status, actor, execution_principal,
             protected_confirmations, correlation_id, created_at)
          VALUES (gen_random_uuid(), $1, $2, gen_random_uuid(), 'hash', 'grant', 'failed', 'someone@example.com', 'someone@example.com',
            '[]'::jsonb, gen_random_uuid(), clock_timestamp()) RETURNING id`, [ORG, project.id]),
        agent_proposals: await one(`INSERT INTO agent_proposals
            (organization_id, agent_key_id, agent_name, cloud_target_id, environment_id, service_name, settings, note, status)
          VALUES ($1, $4, 'Claude Code', $2, $3, 'api', '{"name":"api"}'::jsonb, '', 'waiting') RETURNING id`,
        [ORG, project.id, project.environmentId, `key-${tag}`]),
      };
    };
    const inHidden = await seed(onlyA);
    const inVisible = await seed(shared);
    const { hiddenCloudTargetIds } = await actorOf(B);
    for (const [table, id] of Object.entries(inHidden)) {
      expect((await cloudTargetsOfEntities(pool, ORG, [id])).get(id), table).toEqual([onlyA.id]);
      expect(await hiddenEntityIds(pool, ORG, [id], hiddenCloudTargetIds!), table).toEqual([id]);
    }
    for (const [table, id] of Object.entries(inVisible)) {
      expect(await hiddenEntityIds(pool, ORG, [id], hiddenCloudTargetIds!), table).toEqual([]);
    }
    // Every table the guard is said to know has a row above. Left out: deletion runs (their own
    // tests in project-visibility-applications), and the two tables keyed by a sync's id, which
    // `discovery_runs` answers for.
    expect(PROJECT_SCOPED_ID_TABLES.filter(table => !(table in inHidden)))
      .toEqual(['application_deletions', 'discovery_snapshots', 'discovery_comparisons']);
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
    await expect.poll(() => ran, { timeout: WAIT_TIME_MS }).toEqual([shared.environmentId]);
    await pause(2_500);
    expect(ran).toEqual([shared.environmentId]);
    // Put back every time the worker takes it: waiting, with no attempt used and no failure.
    await expect.poll(() => jobState(queue, forOnlyA), { timeout: WAIT_TIME_MS, interval: 50 }).toEqual({ state: 'created', retry_count: 0 });
    expect((await jobState(queue, forShared)).state).toBe('completed');
    const skipped = await backgroundHiddenTargets(harness.boss);
    expect(skipped).toContain(onlyA.id);
    expect(skipped).not.toContain(shared.id);
    expect(skipped).not.toContain(onlyB.id);

    await saveSoldeckSession(harness.pool, A);
    await expect.poll(() => ran, { timeout: WAIT_TIME_MS }).toEqual([shared.environmentId, onlyA.environmentId]);
    await expect.poll(() => jobState(queue, forOnlyA), { timeout: WAIT_TIME_MS }).toEqual({ state: 'completed', retry_count: 0 });
  });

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
    await expect.poll(() => jobState(queue, id), { timeout: WAIT_TIME_MS, interval: 50 }).toEqual({ state: 'created', retry_count: 0 });
    await saveSoldeckSession(harness.pool, B);
    await expect.poll(() => ran, { timeout: WAIT_TIME_MS }).toEqual([onlyB.projectId]);
  });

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
  });
});

describe('the browser', () => {
  test('keys that carry a project are forgotten when the account changes; preferences stay', () => {
    const data = new Map<string, string>([
      ['soldeck-theme', 'dark'], ['soldeck-default-region', 'europe-west1'], ['soldeck-sensitive', '{}'],
      ['soldeck-project-creation-dismissed', randomUUID()],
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

describe('what is read out of a request body or a job', () => {
  const id = '0b5c2f4e-7a1d-4c3b-9e8f-1a2b3c4d5e6f';
  /** `value` inside `levels` containers, objects and lists in turn. */
  const nested = (value: unknown, levels: number): unknown => {
    let out = value;
    for (let level = 0; level < levels; level++) out = level % 2 ? { inner: out } : [out];
    return out;
  };

  test('an id that is an object key is found, at the top and inside', () => {
    expect([...collectUuids({ [id]: true })]).toEqual([id]);
    expect([...collectUuids({ list: [{ [id.toUpperCase()]: { x: 1 } }] })]).toEqual([id]);
    expect([...collectUuids({ [`env/${id.replaceAll('-', '')}`]: 1 })]).toEqual([id]);
  });

  test('an id is found however deep it lies, as a value and as a key', () => {
    for (const levels of [1, 7, 8, 9, 10, 20, 60]) {
      expect([...collectUuids(nested(`x ${id} y`, levels))], `value at ${levels}`).toEqual([id]);
      expect([...collectUuids(nested({ [id]: 1 }, levels))], `key at ${levels}`).toEqual([id]);
    }
  });

  test('a name is found however deep it lies, as a value and as a key', () => {
    const named = (strings: Set<string>) => [...strings].some(text => /(^|[^a-z0-9_-])example-hidden-project($|[^a-z0-9_-])/.test(text));
    for (const levels of [1, 7, 8, 9, 10, 20, 60]) {
      expect(named(collectStrings(nested('example-hidden-project', levels))), `value at ${levels}`).toBe(true);
      expect(named(collectStrings(nested({ 'example-hidden-project': 1 }, levels))), `key at ${levels}`).toBe(true);
      expect(named(collectStrings(nested({ other: 'example-hidden-projects' }, levels))), `another name at ${levels}`).toBe(false);
    }
    // A key of a plain object counts; the positions of a list do not become names.
    expect([...collectStrings({ staging: { a: ['x', 'y'] } })].sort()).toEqual(['a', 'staging', 'x', 'y']);
  });

  test('a value that cannot be written out is read as far as it can be walked', () => {
    const loop: Record<string, unknown> = { name: `outer ${id}` };
    loop.self = loop;
    expect([...collectUuids(loop)]).toEqual([id]);
    expect(collectStrings(loop).has(`outer ${id}`)).toBe(true);
  });
});
