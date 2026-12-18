/**
 * A store's own check of hidden projects (docs/adr/0006) on an edit that changes nothing.
 *
 * Saving a Bucket or a Job with exactly what is stored and applied creates no change: the store
 * finds the resource by its Environment and name and answers "unchanged" with it. That lookup
 * comes before the store hands the request on, so it needs the Environment check of its own. The
 * walk (tests/scope-store-walk.test.ts) sends an input that is refused first and so never gets
 * here; this sends the stored Bucket's own spec.
 */
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, inject, test, vi } from 'vitest';
import type { ActorContext } from '../packages/core/src/actor';
import { parseBucketSpec } from '../packages/core/src/managed-extras';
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
const BUCKET = { name: 'kept-bucket', storageClass: 'STANDARD' };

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
  visible = await seedProject(pool, runtime.boss, organizationId, 'example-unchanged-seen-0001', 'Seen');
  hidden = await seedProject(pool, runtime.boss, organizationId, 'example-unchanged-veiled-0001', 'Veiled');
  restricted = { actor: 'you@example.com', googleEmail: 'you@example.com', organizationId, hiddenCloudTargetIds: [hidden.rows.cloud_targets!] };
  const spec = parseBucketSpec(BUCKET);
  for (const project of [visible, hidden]) {
    await pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, 'bucket', $3, $4, $4, 'healthy')`, [organizationId, project.rows.environments, BUCKET.name, spec]);
  }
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
    const failure = error as Error & { status?: unknown; code?: unknown };
    return `threw ${failure.constructor.name} ${String(failure.status ?? '')} ${String(failure.code ?? '')} ${failure.message}`;
  }
}

describe('an edit that changes nothing, in a project the account cannot reach', () => {
  test('ends like an edit in an Environment that does not exist', async () => {
    const { managedExtras } = await import('../packages/db/src/managed-extras');
    const store = managedExtras(pool, boss as never, restricted);
    // The control: in the Environment the account reaches, the stored Bucket is answered unchanged.
    expect(await ending(() => store.upsertBucket(visible.rows.environments!, BUCKET))).toContain('"unchanged":true');
    const forNothing = await ending(() => store.upsertBucket(randomUUID(), BUCKET));
    const forHidden = await ending(() => store.upsertBucket(hidden.rows.environments!, BUCKET));
    expect(forHidden).toBe(forNothing);
    expect(forHidden).not.toContain(hidden.rows.environments!);
  });
});
