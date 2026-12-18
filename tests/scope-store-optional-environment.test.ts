/**
 * A store's own check of hidden projects (docs/adr/0006) when the Environment is left out.
 *
 * configureGitSource and triggerDeployment take the Environment as an optional last argument.
 * tests/scope-store-walk.test.ts always fills it in, and then a hidden Managed Service is never
 * found, because the query also asks for that Environment. Without it (the store allows that,
 * though today its one route always passes it), only the check on the
 * Managed Service itself stops a hidden one from being found. This calls both without it.
 */
import { randomUUID } from 'node:crypto';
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
  visible = await seedProject(pool, runtime.boss, organizationId, 'example-optenv-seen-0001', 'Seen');
  hidden = await seedProject(pool, runtime.boss, organizationId, 'example-optenv-veiled-0001', 'Veiled');
  restricted = { actor: 'you@example.com', googleEmail: 'you@example.com', organizationId, hiddenCloudTargetIds: [hidden.rows.cloud_targets!] };
}, 120_000);

afterAll(async () => {
  await stop?.();
  await database?.drop();
  vi.unstubAllEnvs();
});

async function ending(call: () => Promise<unknown>): Promise<string> {
  try {
    return `returned ${JSON.stringify(await call())}`;
  } catch (error) {
    return `threw ${(error as Error).constructor.name} ${(error as Error).message}`;
  }
}

describe('Deployments: a hidden Managed Service named without its Environment', () => {
  test('triggerDeployment answers it like a Managed Service that does not exist', async () => {
    const { deployments } = await import('../packages/db/src/deployments');
    const store = deployments(pool, boss as never, restricted);
    const forNothing = await ending(() => store.triggerDeployment(randomUUID(), {}));
    expect(forNothing).toMatch(/not found/);
    expect(await ending(() => store.triggerDeployment(hidden.rows.managed_resources!, {}))).toBe(forNothing);
    // The control: a Managed Service of the project the account reaches is found and gets further.
    expect(await ending(() => store.triggerDeployment(visible.rows.managed_resources!, {}))).not.toBe(forNothing);
  });

  test('configureGitSource answers it like a Managed Service that does not exist, and changes nothing', async () => {
    const { deployments } = await import('../packages/db/src/deployments');
    const store = deployments(pool, boss as never, restricted);
    const input = { sourceType: 'git_cloud_build', repo: 'example/app', branch: 'main', buildStrategy: 'dockerfile' };
    const sources = async () => (await pool.query('SELECT count(*)::int AS n FROM deployment_sources')).rows[0].n as number;
    const before = await sources();
    const forNothing = await ending(() => store.configureGitSource(randomUUID(), input));
    const forHidden = await ending(() => store.configureGitSource(hidden.rows.managed_resources!, input));
    expect(forHidden).toBe(forNothing);
    expect(await sources()).toBe(before);
    expect(await ending(() => store.configureGitSource(visible.rows.managed_resources!, input))).not.toBe(forNothing);
  });
});
