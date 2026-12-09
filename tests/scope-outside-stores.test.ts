/**
 * The second check of hidden projects (docs/adr/0006) where the web app reads the database itself,
 * outside the stores of packages/db: what the account may do in a project, the old operator
 * account of a project, a resource's live view, a Deployment's diagnostics and a Service's logs and
 * metrics.
 *
 * In front of each of these the request check refuses an id of a project the account cannot reach.
 * Here that check is taken away (the sign-in answers with the actor and looks at nothing), so only
 * the code's own check is left: a row of the hidden project must be answered exactly like an id
 * that names nothing, and Google must not be asked about it.
 */
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { ActorContext } from '../packages/core/src/actor';
import { seedProject, type SeededProject } from './scope-fixtures';
import { createTestDatabase, type TestDatabase } from './test-database';

const signedIn = vi.hoisted(() => ({ actor: null as unknown }));
vi.mock('../apps/web/src/auth', async original => ({
  ...await original<typeof import('../apps/web/src/auth')>(),
  // The sign-in without the request check: the actor, whatever the request names.
  authorizeRequest: async () => signedIn.actor,
}));
vi.mock('../apps/web/src/local-access', async original => ({
  ...await original<typeof import('../apps/web/src/local-access')>(),
  // A request from this computer with the access key: the route's own steps before the handler let it through.
  checkThisComputerAndUser: () => null,
}));

let database: TestDatabase;
let pool: Pool;
let stop: () => Promise<void>;
let organizationId: string;
let visible: SeededProject;
let hidden: SeededProject;
let restricted: ActorContext;

beforeAll(async () => {
  database = await createTestDatabase();
  vi.stubEnv('DATABASE_URL', database.url);
  vi.stubEnv('SOLDECK_USE_FAKE_CLOUD', 'true');
  const { getRuntime } = await import('../apps/web/src/runtime');
  const runtime = await getRuntime();
  pool = runtime.pool;
  stop = async () => {
    await runtime.boss.stop({ close: true }).catch(() => {});
    await pool.end().catch(() => {});
  };
  organizationId = (await import('../packages/db/src/index')).DEFAULT_ORGANIZATION_ID;
  visible = await seedProject(pool, runtime.boss, organizationId, 'example-outside-seen-0001', 'Seen');
  hidden = await seedProject(pool, runtime.boss, organizationId, 'example-outside-veiled-0001', 'Veiled');
  restricted = { actor: 'you@example.com', googleEmail: 'you@example.com', organizationId, hiddenCloudTargetIds: [hidden.rows.cloud_targets!] };
  signedIn.actor = restricted;
  // Provisioned, so that a found row would get as far as reading it from Google.
  await pool.query(`UPDATE managed_resources SET applied_spec = '{}'::jsonb WHERE organization_id = $1`, [organizationId]);
}, 120_000);

afterAll(async () => {
  await stop?.();
  await database?.drop();
  vi.unstubAllEnvs();
}, 60_000);

async function ending(call: () => Promise<unknown>): Promise<string> {
  try {
    const value = await call();
    const text = value instanceof Response ? `answered ${value.status} ${await value.text()}` : `returned ${JSON.stringify(value)}`;
    return text.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, '<time>');
  } catch (error) {
    const failure = error as Error & { status?: unknown };
    return `threw ${failure.constructor.name} ${String(failure.status ?? '')} ${failure.message}`;
  }
}

function expectNothingShown(text: string) {
  for (const mark of [hidden.projectId, hidden.displayName, ...hidden.names]) expect(text).not.toContain(mark);
}

const request = (path: string) => new Request(`http://127.0.0.1${path}`);

describe('outside the stores, a row of a project the account cannot reach is answered like an id that names nothing', () => {
  test('what the account may do in a project, by Soldeck id and by project ID', async () => {
    const { getProjectAccess } = await import('../apps/web/src/project-access-api');
    const asked: string[] = [];
    const accounts = {
      checkProject: async (projectId: string) => {
        asked.push(projectId);
        return { projectId, account: 'you@example.com', checkedAt: '2026-01-01T00:00:00.000Z', level: 'none', capabilities: [], granted: [], error: null };
      },
    };
    const dependencies = { pool, accounts } as never;
    const access = (id: string) => ending(() => getProjectAccess(restricted, id, { dependencies, refresh: true }));
    // The control: a project the account reaches is found and named.
    expect(await access(visible.rows.cloud_targets!)).toContain(visible.displayName);

    expect(await access(hidden.rows.cloud_targets!)).toBe(await access(randomUUID()));
    expect(asked).not.toContain(hidden.projectId);
    // By its project ID, the hidden project is a project Soldeck does not know: Soldeck's id and name for it are not given.
    const byProjectId = await access(hidden.projectId);
    expect(byProjectId).toContain('"cloudTargetId":null');
    expectNothingShown(byProjectId.replaceAll(hidden.projectId, ''));
    expect(byProjectId.replaceAll(hidden.projectId, 'the-project')).toBe(
      (await access('example-outside-unknown-1')).replaceAll('example-outside-unknown-1', 'the-project'));
  });

  test('the old operator account of a project', async () => {
    const { legacyOperatorRoutes } = await import('../apps/web/src/legacy-operator-api');
    const asked: string[] = [];
    const routes = legacyOperatorRoutes(async () => ({
      pool,
      describe: async (projectId: string) => { asked.push(projectId); throw new Error('This test reaches no cloud.'); },
      remove: async (projectId: string) => { asked.push(projectId); throw new Error('This test reaches no cloud.'); },
      sharedStateBucket: () => null,
    }));
    const read = (id: string) => ending(() => routes.GET(request(`/api/cloud-targets/${id}/legacy-operator`), { params: Promise.resolve({ id }) }));
    const forNothing = await read(randomUUID());
    const forHidden = await read(hidden.rows.cloud_targets!);
    expect(forHidden).toBe(forNothing);
    expectNothingShown(forHidden);
    expect(asked).toEqual([]);
    // The control: the project the account reaches gets as far as asking Google.
    await read(visible.rows.cloud_targets!);
    expect(asked).toEqual([visible.projectId]);
  });

  test('the live view of a Managed Resource', async () => {
    const { GET } = await import('../apps/web/src/app/api/environments/[id]/observe/route');
    const observe = (environmentId: string, resourceId: string) => ending(() => GET(
      request(`/api/environments/${environmentId}/observe?resourceId=${resourceId}`), { params: Promise.resolve({ id: environmentId }) }));
    const forNothing = await observe(randomUUID(), randomUUID());
    expect(forNothing).toMatch(/^answered 404 /);
    for (const [environmentId, resourceId] of [
      [hidden.rows.environments!, hidden.rows.managed_resources!],
      [randomUUID(), hidden.rows.managed_resources!],
      [hidden.rows.environments!, randomUUID()],
    ]) {
      const forHidden = await observe(environmentId!, resourceId!);
      expect(forHidden).toBe(forNothing);
    }
    expect(await observe(visible.rows.environments!, visible.rows.managed_resources!)).not.toBe(forNothing);
  });

  test('the diagnostics of a Deployment', async () => {
    const { getDeploymentDiagnostics } = await import('../apps/web/src/deployment-diagnostics-api');
    const diagnose = (id: string) => ending(() => getDeploymentDiagnostics(request(`/api/deployments/${id}/diagnostics?phase=build`), id));
    const forNothing = await diagnose(randomUUID());
    expect(forNothing).toMatch(/^answered 404 /);
    expect(await diagnose(hidden.rows.deployments!)).toBe(forNothing);
    expect(await diagnose(hidden.rows.deployments!.toUpperCase())).toBe(forNothing);
    expect(await diagnose(visible.rows.deployments!)).toMatch(/^answered 200 /);
  });

  test('the logs and metrics of a Service', async () => {
    const { getServiceObservability } = await import('../apps/web/src/service-observability-api');
    for (const [origin, table] of [['managed', 'managed_resources'], ['external', 'external_resources']] as const) {
      const observe = (id: string) => ending(() => getServiceObservability(request(`/api/services/${origin}/${id}/metrics?window=1h`), origin, id, 'metrics'));
      const forNothing = await observe(randomUUID());
      expect(forNothing, origin).toMatch(/^answered 404 /);
      expect(await observe(hidden.rows[table]!), origin).toBe(forNothing);
      expect(await observe(visible.rows[table]!), origin).toMatch(/^answered 200 /);
    }
  });
});
