/**
 * A store's own check of hidden projects (docs/adr/0006) on a repeated request.
 *
 * Several requests carry a request ID, so that sending the same request twice does the work once:
 * the second time the store finds the earlier request and answers with what it did then. That
 * earlier request may have been made while the project was still reachable, or by another account.
 * tests/scope-store-walk.test.ts never repeats a request ID, so this tries each store that looks up
 * an earlier request: a repeat of a request for a row of a hidden project must end exactly like a
 * request for an id that names nothing. A control repeats the same kind of request for the project
 * the account reaches, to show the earlier request is found at all.
 *
 * The last test reads packages/db/src for lookups of an earlier request, so a new one cannot be
 * added without being tried here (or named with the test that tries it).
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, inject, test, vi } from 'vitest';
import type { ActorContext } from '../packages/core/src/actor';
import { seedProject, type SeededProject } from './scope-fixtures';
import { createTestDatabase, type TestDatabase } from './test-database';

let database: TestDatabase;
let pool: Pool;
let boss: unknown;
let stop: () => Promise<void>;
let organizationId: string;
let visible: SeededProject;
let hidden: SeededProject;
let restricted: ActorContext;

/** A port, queue or callback: every call fails, so nothing reaches Google. */
const noCloud: unknown = new Proxy(function noCloud() {}, {
  get: (_target, property) => (property === 'then' ? undefined : noCloud),
  apply: () => {
    const refused = Promise.reject(new Error('This test reaches no cloud.'));
    refused.catch(() => {});
    return refused;
  },
});
const noQueue = async () => {};

beforeAll(async () => {
  database = await createTestDatabase({ template: inject('soldeckTemplateDatabase') });
  vi.stubEnv('DATABASE_URL', database.url);
  vi.stubEnv('SOLDECK_USE_FAKE_CLOUD', 'true');
  const { getRuntime } = await import('../apps/web/src/runtime');
  const runtime = await getRuntime();
  pool = runtime.pool;
  boss = runtime.boss;
  stop = async () => {
    await runtime.boss.stop({ close: true }).catch(() => {});
    await pool.end().catch(() => {});
  };
  organizationId = (await import('../packages/db/src/index')).DEFAULT_ORGANIZATION_ID;
  visible = await seedProject(pool, runtime.boss, organizationId, 'example-replay-seen-0001', 'Seen');
  hidden = await seedProject(pool, runtime.boss, organizationId, 'example-replay-veiled-0001', 'Veiled');
  restricted = { actor: 'you@example.com', googleEmail: 'you@example.com', organizationId, hiddenCloudTargetIds: [hidden.rows.cloud_targets!] };
  for (const project of [visible, hidden]) {
    const { rows: [bucket] } = await pool.query<{ id: string }>(`INSERT INTO external_resources
        (organization_id, cloud_target_id, resource_type, native_name, region)
      VALUES ($1, $2, 'bucket', $3, 'europe-west1') RETURNING id`, [organizationId, project.rows.cloud_targets, `${project.projectId}-bucket`]);
    project.rows['external_resources: bucket'] = bucket!.id;
    const { rows: [job] } = await pool.query<{ id: string }>(`INSERT INTO managed_resources
        (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, 'job', $3, '{}'::jsonb, '{}'::jsonb, 'healthy') RETURNING id`, [organizationId, project.rows.environments, `${project.projectId}-job`]);
    project.rows['managed_resources: job'] = job!.id;
  }
}, 120_000);

afterAll(async () => {
  await stop?.();
  await database?.drop();
  vi.unstubAllEnvs();
});

/** How a call ended, as text that can be compared. */
async function ending(call: () => Promise<unknown>): Promise<string> {
  try {
    return `returned ${JSON.stringify(await call())}`;
  } catch (error) {
    const failure = error as Error & { status?: unknown; code?: unknown };
    return `threw ${failure.constructor.name} ${String(failure.status ?? '')} ${String(failure.code ?? '')} ${failure.message}`;
  }
}

/** Nothing of the hidden project may be in an answer. */
function expectNothingShown(text: string) {
  for (const mark of [hidden.projectId, hidden.displayName, ...hidden.names, ...Object.values(hidden.rows)]) expect(text).not.toContain(mark);
}

describe('a repeated request for a row of a project the account cannot reach ends like one for an id that names nothing', () => {
  test('deleting a bucket found in Google', async () => {
    const { admitExternalBucketDelete } = await import('../packages/db/src/bucket-operations');
    const { parseExternalBucketDeleteRequest } = await import('../packages/core/src/buckets');
    const body = (project: SeededProject, requestId: string) => ({
      bucketNameConfirmation: `${project.projectId}-bucket`, requestId, expectedMetageneration: '1', externalWriteConfirmed: true,
      emptyBeforeDelete: false, protectedEnvironmentConfirmations: [],
      expectedIdentity: { projectId: project.projectId, projectNumber: '1', bucketName: `${project.projectId}-bucket`, timeCreated: '2026-01-01T00:00:00Z' },
    });
    // The earlier request, as admitting it records it.
    const earlier = async (project: SeededProject, requestId: string) => (await pool.query<{ id: string }>(`INSERT INTO operations
        (organization_id, operation_type, ownership, resource_id, resource_name, cloud_target_id, status, parameters)
      VALUES ($1, 'bucket_delete', 'external', $2, $3, $4, 'failed', $5) RETURNING id`,
    [organizationId, project.rows['external_resources: bucket'], `${project.projectId}-bucket`, project.rows.cloud_targets,
      { ...parseExternalBucketDeleteRequest(body(project, requestId)), projectId: project.projectId, authorization: { actor: 'someone@example.com' } }])).rows[0]!.id;
    const admit = (id: string, raw: unknown) => admitExternalBucketDelete(pool, boss as never, restricted, noCloud as never, id, raw, noQueue as never);

    const seenRequest = randomUUID();
    const seenOperation = await earlier(visible, seenRequest);
    // The control: the earlier request is found and answered.
    expect(await ending(() => admit(visible.rows['external_resources: bucket']!, body(visible, seenRequest)))).toBe(`returned ${JSON.stringify(seenOperation)}`);

    const hiddenRequest = randomUUID();
    await earlier(hidden, hiddenRequest);
    const forNothing = await ending(() => admit(randomUUID(), body(hidden, randomUUID())));
    const forHidden = await ending(() => admit(hidden.rows['external_resources: bucket']!, body(hidden, hiddenRequest)));
    expect(forHidden).toBe(forNothing);
    expectNothingShown(forHidden);
  });

  test('moving the state of a project', async () => {
    const { stateLocations } = await import('../packages/db/src/state-location');
    const { STATE_BUCKET_MOVE_OPERATION } = await import('../packages/core/src/state-location');
    const earlier = (project: SeededProject, requestId: string) => pool.query(`INSERT INTO operations
        (organization_id, operation_type, ownership, resource_id, resource_name, cloud_target_id, status, parameters)
      VALUES ($1, $2, 'managed', $3, $4, $3, 'failed', $5)`,
    [organizationId, STATE_BUCKET_MOVE_OPERATION, project.rows.cloud_targets, project.projectId,
      { requestId, projectId: project.projectId, sourceBucket: 'example-state', authorization: { actor: 'someone@example.com' } }]);
    const store = stateLocations(pool, boss as never, restricted, noQueue as never);

    const seenRequest = randomUUID();
    await earlier(visible, seenRequest);
    expect(await ending(() => store.requestMove(visible.rows.cloud_targets!, { requestId: seenRequest }))).toMatch(/^returned /);

    const hiddenRequest = randomUUID();
    await earlier(hidden, hiddenRequest);
    const forNothing = await ending(() => store.requestMove(randomUUID(), { requestId: randomUUID() }));
    const forHidden = await ending(() => store.requestMove(hidden.rows.cloud_targets!, { requestId: hiddenRequest }));
    expect(forHidden).toBe(forNothing);
    expectNothingShown(forHidden);
  });

  test('changing who has access to a project', async () => {
    const { iam } = await import('../packages/db/src/iam');
    // The fixture stores one earlier IAM request per project (with another payload): it is given the request ID.
    const earlier = async (project: SeededProject, requestId: string) => pool.query(`UPDATE iam_mutation_requests SET request_id = $2
      WHERE organization_id = $1 AND id = $3`, [organizationId, requestId, project.rows.iam_mutation_requests]);
    const raw = (requestId: string) => ({
      requestId, action: 'grant', member: 'user:walked@example.com', role: 'roles/viewer', expectedEtag: 'walked-etag',
      confirmation: { member: 'user:walked@example.com', role: 'roles/viewer' },
    });
    const store = iam(pool, restricted, noCloud as never);

    const seenRequest = randomUUID();
    await earlier(visible, seenRequest);
    expect(await ending(() => store.mutateBinding(visible.rows.cloud_targets!, raw(seenRequest)))).toMatch(/request_conflict/);

    const hiddenRequest = randomUUID();
    await earlier(hidden, hiddenRequest);
    const forNothing = await ending(() => store.mutateBinding(randomUUID(), raw(randomUUID())));
    const forHidden = await ending(() => store.mutateBinding(hidden.rows.cloud_targets!, raw(hiddenRequest)));
    expect(forHidden).toBe(forNothing);
    expectNothingShown(forHidden);
  });

  test('launching a Blueprint', async () => {
    const { managedResources } = await import('../packages/db/src/managed-resources');
    // The fixture stores one earlier launch per Environment (of another Blueprint): it is given the request ID.
    const earlier = async (project: SeededProject, requestId: string) => pool.query(`UPDATE blueprint_launches SET request_id = $2
      WHERE organization_id = $1 AND id = $3`, [organizationId, requestId, project.rows.blueprint_launches]);
    const input = (requestId: string) => ({ blueprintId: 'scheduled-etl', params: { stackPrefix: 'walked' }, requestId });
    const store = managedResources(pool, boss as never, restricted);

    const seenRequest = randomUUID();
    await earlier(visible, seenRequest);
    expect(await ending(() => store.launchBlueprint(visible.rows.environments!, input(seenRequest)))).toMatch(/request_conflict/);

    const hiddenRequest = randomUUID();
    await earlier(hidden, hiddenRequest);
    const forNothing = await ending(() => store.launchBlueprint(randomUUID(), input(randomUUID())));
    const forHidden = await ending(() => store.launchBlueprint(hidden.rows.environments!, input(hiddenRequest)));
    expect(forHidden).toBe(forNothing);
    expectNothingShown(forHidden);
  });

  test('deploying a Service from GitHub', async () => {
    const { managedResources } = await import('../packages/db/src/managed-resources');
    // The earlier request is kept on the change it queued.
    const earlier = async (project: SeededProject, requestId: string) => pool.query(`UPDATE structural_changes SET github_deploy = $2
      WHERE organization_id = $1 AND id = $3`, [organizationId, { requestId, name: 'another-service', config: {} }, project.rows.structural_changes]);
    const raw = (requestId: string) => ({
      requestId, name: 'walked-service', repository: 'example/walked', branch: 'main', installationId: '1', repositoryId: '1',
      buildStrategy: 'dockerfile', automaticDeploy: false,
    });
    const store = managedResources(pool, boss as never, restricted);
    // No control: the account has no GitHub connection here, and that is asked before the earlier
    // request is looked up. The Environment is checked before both.
    const hiddenRequest = randomUUID();
    await earlier(hidden, hiddenRequest);
    const forNothing = await ending(() => store.createServiceFromGitHub(randomUUID(), raw(randomUUID()), noCloud as never));
    const forHidden = await ending(() => store.createServiceFromGitHub(hidden.rows.environments!, raw(hiddenRequest), noCloud as never));
    expect(forHidden).toBe(forNothing);
    expectNothingShown(forHidden);
  });

  test('running a Job', async () => {
    const { jobs } = await import('../packages/db/src/jobs');
    const earlier = (project: SeededProject, requestId: string) => pool.query(`INSERT INTO job_run_requests
        (organization_id, origin, resource_id, request_id, request_hash, status, correlation_id)
      VALUES ($1, 'managed', $2, $3, 'another request', 'failed', gen_random_uuid())`,
    [organizationId, project.rows['managed_resources: job'], requestId]);
    const store = jobs(pool, restricted, noCloud as never);

    const seenRequest = randomUUID();
    await earlier(visible, seenRequest);
    expect(await ending(() => store.run('managed', visible.rows['managed_resources: job']!, { requestId: seenRequest }))).toMatch(/idempotency_conflict/);

    const hiddenRequest = randomUUID();
    await earlier(hidden, hiddenRequest);
    const forNothing = await ending(() => store.run('managed', randomUUID(), { requestId: randomUUID() }));
    const forHidden = await ending(() => store.run('managed', hidden.rows['managed_resources: job']!, { requestId: hiddenRequest }));
    expect(forHidden).toBe(forNothing);
    expectNothingShown(forHidden);
  });
});

/**
 * Every lookup of an earlier request in packages/db/src, by file, with how many there are and the
 * test that repeats a request for a hidden row there. A new lookup changes a count and fails below.
 */
const LOOKUPS_OF_AN_EARLIER_REQUEST: Record<string, { count: number; triedBy: string }> = {
  'bucket-operations.ts': { count: 1, triedBy: 'this file: deleting a bucket found in Google' },
  'state-location.ts': { count: 1, triedBy: 'this file: moving the state of a project' },
  'iam.ts': { count: 1, triedBy: 'this file: changing who has access to a project' },
  'managed-resources.ts': { count: 1, triedBy: 'this file: deploying a Service from GitHub' },
  'internal/blueprint-launch.ts': { count: 1, triedBy: 'this file: launching a Blueprint' },
  'jobs.ts': { count: 2, triedBy: 'this file: running a Job (the lookup and the update of the same request)' },
  'resource-adoption.ts': { count: 1, triedBy: 'tests/scope-resource-adoption.test.ts ("An idempotent replay by the same actor after the project becomes hidden")' },
};

test('every lookup of an earlier request in the stores is tried here or by a named test', () => {
  const folder = path.join(__dirname, '..', 'packages', 'db', 'src');
  const found: Record<string, number> = {};
  // Every folder below too: the parts of a store split by concern live in packages/db/src/internal.
  const files = (fs.readdirSync(folder, { recursive: true }) as string[]).map(name => name.split(path.sep).join('/')).filter(name => name.endsWith('.ts'));
  for (const file of files) {
    const source = fs.readFileSync(path.join(folder, file), 'utf8');
    const count = (source.match(/request_id\s*=\s*\$\d|request_id\)\s*=\s*\(|>>\s*'requestId'\s*=\s*\$\d/g) ?? []).length;
    if (count) found[file] = count;
  }
  expect(found).toEqual(Object.fromEntries(Object.entries(LOOKUPS_OF_AN_EARLIER_REQUEST).map(([file, { count }]) => [file, count])));
});
