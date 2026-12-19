/**
 * A real test database with two stored projects, one of which the signed-in account cannot reach,
 * and the real account check in front of every route and page (docs/adr/0006). Shared by the tests
 * that compare what the account is told about the hidden project with what it is told about
 * something that does not exist.
 */
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { vi } from 'vitest';
import type { GoogleProjectLifecycle } from '../packages/core/src/project-deletion';
import type { TestDatabase } from './test-database';

export const ACCOUNT = 'you@example.com';

/** One stored project and one row of it in every table an id can name a row of. Table name to id. */
export interface SeededProject {
  projectId: string;
  displayName: string;
  /** The row ids, by table (`discovery_runs` by its `discovery_id`). */
  rows: Record<string, string>;
  /** Names given to this project's rows: none of them may be shown to an account that cannot reach it. */
  names: string[];
  /** The number of this project's Activity entry. */
  auditEntry: string;
}

export interface ScopeWorld {
  database: TestDatabase;
  pool: Pool;
  organizationId: string;
  visible: SeededProject;
  hidden: SeededProject;
  /** Calls made to Google ("does this account see the project?") so far. */
  googleCalls: () => number;
  /** Makes the hidden project reachable or not for the signed-in account, from the next request on. */
  setHiddenReachable: (reachable: boolean) => Promise<void>;
  /** Sets exactly which stored projects Google reports as ACTIVE, expiring cached reach for `account`. */
  setReachableProjects: (account: string, projectIds: readonly string[]) => Promise<void>;
  stop: () => Promise<void>;
}

/** One row in every table the account check looks ids up in, all belonging to one project. */
export async function seedProject(pool: Pool, boss: unknown, organizationId: string, projectId: string, label: string): Promise<SeededProject> {
  const db = await import('../packages/db/src/index');
  const one = async (sql: string, values: unknown[]) => String((await pool.query<{ id: string }>(sql, values)).rows[0]!.id);
  const target = await db.cloudTargets(pool, boss as never, organizationId).register({ projectId, displayName: `${label} Project`, defaultRegion: 'europe-west1' });
  const environmentName = `${label.toLowerCase()}-env`;
  const environment = await db.applications(pool, organizationId).createProjectEnvironment(target.id, { name: environmentName, protectionTier: 'standard' });
  const name = (kind: string) => `${label.toLowerCase()}-${kind}`;

  const resource = await one(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, status)
    VALUES ($1, $2, 'service', $3, '{}'::jsonb, 'healthy') RETURNING id`, [organizationId, environment.id, name('svc')]);
  const external = await one(`INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region)
    VALUES ($1, $2, 'service', $3, 'europe-west1') RETURNING id`, [organizationId, target.id, name('ext')]);
  const operation = await one(`INSERT INTO operations
      (organization_id, operation_type, ownership, resource_id, resource_name, cloud_target_id, environment_id, status)
    VALUES ($1, 'db_backup', 'managed', $2, $3, $4, $5, 'succeeded') RETURNING id`,
  [organizationId, resource, name('svc'), target.id, environment.id]);
  const change = await one(`INSERT INTO structural_changes (organization_id, environment_id, resource_id, action, status)
    VALUES ($1, $2, $3, 'plan_apply', 'succeeded') RETURNING id`, [organizationId, environment.id, resource]);
  const discovery = randomUUID();
  await pool.query(`INSERT INTO discovery_runs (organization_id, cloud_target_id, discovery_id, inventory, architecture)
    VALUES ($1, $2, $3, '{}'::jsonb, '{}'::jsonb)`, [organizationId, target.id, discovery]);
  await pool.query(`INSERT INTO discovery_snapshots (organization_id, cloud_target_id, discovery_id, project_id, requested_at,
      completed_at, inventory_status, coverage, resources, correlations)
    VALUES ($1, $2, $3, $4, clock_timestamp(), clock_timestamp(), 'succeeded', '[]'::jsonb, '[]'::jsonb, '[]'::jsonb)`,
  [organizationId, target.id, discovery, projectId]);
  await pool.query(`INSERT INTO discovery_comparisons (organization_id, cloud_target_id, discovery_id, scope_results, changes)
    VALUES ($1, $2, $3, '[]'::jsonb, '[]'::jsonb)`, [organizationId, target.id, discovery]);
  const auditEntry = await one(`INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id, actor, action, outcome, details)
    VALUES ($1, $2, $3, $4, 'someone@example.com', 'environment_created', 'succeeded', $5::jsonb) RETURNING id`,
  [organizationId, environment.applicationId, environment.id, target.id, JSON.stringify({ label: `Created ${environmentName}` })]);

  const rows: Record<string, string> = {
    cloud_targets: target.id,
    environments: environment.id,
    applications: environment.applicationId,
    managed_resources: resource,
    external_resources: external,
    operations: operation,
    structural_changes: change,
    discovery_runs: discovery,
    application_deletions: await one(`INSERT INTO application_deletions
        (id, organization_id, application_id, application_name, status, requested_by, scope_digest, plan)
      VALUES (gen_random_uuid(), $1, $2, $3, 'incomplete', 'someone@example.com', $4, $5::jsonb) RETURNING id`,
    [organizationId, environment.applicationId, name('grouping'), `digest-${randomUUID().slice(0, 8)}`,
      JSON.stringify({ environments: [{ id: environment.id, name: environmentName, cloudTargetId: target.id, projectId, state: 'failed', recordsRemoved: false, items: [] }] })]),
    operation_transfer_grants: await one(`INSERT INTO operation_transfer_grants
        (organization_id, operation_id, id, project_id, bucket, member, role, added_by_soldeck, state)
      VALUES ($1, $2, gen_random_uuid(), $3, $4, 'user:someone@example.com', 'roles/storage.objectViewer', false, 'cleaned')
      RETURNING id`, [organizationId, operation, projectId, name('bucket')]),
    deployments: await one(`INSERT INTO deployments (organization_id, environment_id, managed_resource_id, source_config, commit_sha, actor, status)
      VALUES ($1, $2, $3, '{}'::jsonb, 'abc1234', 'someone@example.com', 'succeeded') RETURNING id`,
    [organizationId, environment.id, resource]),
    environment_teardowns: await one(`INSERT INTO environment_teardowns (organization_id, environment_id, status)
      VALUES ($1, $2, 'failed') RETURNING id`, [organizationId, environment.id]),
    blueprint_launches: await one(`INSERT INTO blueprint_launches
        (organization_id, environment_id, blueprint_id, blueprint_version, request_id, params_hash, structural_change_id, actor)
      VALUES ($1, $2, 'web-app', 1, gen_random_uuid(), 'hash', $3, 'someone@example.com') RETURNING id`,
    [organizationId, environment.id, change]),
    resource_ownership_changes: await one(`INSERT INTO resource_ownership_changes
        (organization_id, cloud_target_id, actor, request_id, request_digest, action, status, project_id, region, native_name, managed_resource_id)
      VALUES ($1, $2, 'someone@example.com', $3, 'digest', 'adopt', 'failed', $4, 'europe-west1', $5, $6) RETURNING id`,
    [organizationId, target.id, randomUUID(), projectId, name('adopted'), randomUUID()]),
    database_admin_mutations: await one(`INSERT INTO database_admin_mutations
        (organization_id, id, database_id, cloud_target_id, project_id, instance_name, region, kind, object_name,
         requested_by, requested_role, status, stage)
      VALUES ($1, gen_random_uuid(), gen_random_uuid(), $2, $3, $4, 'europe-west1', 'user', 'app',
        'someone@example.com', 'owner', 'failed', 'complete') RETURNING id`, [organizationId, target.id, projectId, name('db')]),
    database_backups: await one(`INSERT INTO database_backups
        (organization_id, ownership, database_id, database_name, cloud_target_id, external_backup_id, status)
      VALUES ($1, 'managed', gen_random_uuid(), $3, $2, $4, 'succeeded') RETURNING id`,
    [organizationId, target.id, name('db'), `backup-${randomUUID().slice(0, 8)}`]),
    drift_review_items: await one(`INSERT INTO drift_review_items
        (organization_id, cloud_target_id, discovery_id, change_key, resource_type, scope, region, native_name, kind, classification, observed_at)
      VALUES ($1, $2, $3, $4, 'service', 'region', 'europe-west1', $5, 'added', 'out_of_band', clock_timestamp()) RETURNING id`,
    [organizationId, target.id, discovery, `key-${randomUUID().slice(0, 8)}`, name('drift')]),
    cloud_audits: await one(`INSERT INTO cloud_audits (organization_id, cloud_target_id, status)
      VALUES ($1, $2, 'succeeded') RETURNING id`, [organizationId, target.id]),
    agent_proposals: await one(`INSERT INTO agent_proposals
        (organization_id, agent_key_id, agent_name, cloud_target_id, environment_id, service_name, settings, status)
      VALUES ($1, 'walk-key', 'walk agent', $2, $3, $4, '{}'::jsonb, 'waiting') RETURNING id`,
    [organizationId, target.id, environment.id, name('svc')]),
    iam_mutation_requests: await one(`INSERT INTO iam_mutation_requests
        (id, organization_id, cloud_target_id, request_id, payload_hash, action, status, actor, execution_principal,
         protected_confirmations, correlation_id, created_at)
      VALUES (gen_random_uuid(), $1, $2, gen_random_uuid(), 'hash', 'grant', 'failed', 'someone@example.com', 'someone@example.com',
        '[]'::jsonb, gen_random_uuid(), clock_timestamp()) RETURNING id`, [organizationId, target.id]),
  };
  return {
    projectId, displayName: `${label} Project`, rows, auditEntry,
    names: [environmentName, ...['svc', 'ext', 'grouping', 'bucket', 'adopted', 'db', 'drift'].map(name)],
  };
}

/**
 * Starts the app's runtime on a fresh database (`createTestDatabase()`, made by the test file so
 * that it runs with the other database tests) in fake cloud mode, stores a project the account
 * reaches and one it does not, and puts the real account check in front of every route and page.
 */
export async function startScopeWorld(tag: string, database: TestDatabase): Promise<ScopeWorld> {
  vi.stubEnv('DATABASE_URL', database.url);
  vi.stubEnv('SOLDECK_USE_FAKE_CLOUD', 'true');
  const { getRuntime } = await import('../apps/web/src/runtime');
  const runtime = await getRuntime();
  const pool = runtime.pool;
  const { DEFAULT_ORGANIZATION_ID } = await import('../packages/db/src/index');
  const visible = await seedProject(pool, runtime.boss, DEFAULT_ORGANIZATION_ID, `example-${tag}-seen-0001`, 'Seen');
  const hidden = await seedProject(pool, runtime.boss, DEFAULT_ORGANIZATION_ID, `example-${tag}-veiled-0001`, 'Veiled');
  const states = new Map<string, GoogleProjectLifecycle['state']>([[visible.projectId, 'ACTIVE'], [hidden.projectId, 'NOT_VISIBLE']]);
  let calls = 0;
  const scope = await import('../apps/web/src/project-scope');
  scope.setProjectScopeDependencies(async () => ({
    pool,
    probe: { readProject: async projectId => { calls += 1; return { state: states.get(projectId) ?? 'NOT_VISIBLE', deleteTime: null }; } },
  }));
  return {
    database, pool, organizationId: DEFAULT_ORGANIZATION_ID, visible, hidden,
    googleCalls: () => calls,
    setHiddenReachable: async reachable => {
      states.set(hidden.projectId, reachable ? 'ACTIVE' : 'NOT_VISIBLE');
      const { expireProjectReach } = await import('../packages/db/src/project-reach');
      await expireProjectReach(pool, ACCOUNT);
      scope.resetProjectScopeRechecks();
    },
    setReachableProjects: async (account, projectIds) => {
      for (const projectId of [visible.projectId, hidden.projectId]) {
        states.set(projectId, projectIds.includes(projectId) ? 'ACTIVE' : 'NOT_VISIBLE');
      }
      const { expireProjectReach } = await import('../packages/db/src/project-reach');
      await expireProjectReach(pool, account);
      scope.resetProjectScopeRechecks();
    },
    stop: async () => {
      scope.setProjectScopeDependencies(null);
      await runtime.boss.stop({ close: true }).catch(() => {});
      await pool.end().catch(() => {});
      await database.drop();
      vi.unstubAllEnvs();
    },
  };
}

/** Everything of a project that must not be shown to an account that cannot reach it: its ids and its names. */
export function marksOf(project: SeededProject): string[] {
  return [project.projectId, project.displayName, ...Object.values(project.rows), ...project.names];
}
