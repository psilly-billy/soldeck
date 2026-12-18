/**
 * Adding a project leaves no wrong or stuck state:
 * - A project Google does not show to the signed-in account is refused with what to check, and
 *   nothing is stored (before, it was stored and then hidden from every list: a record nobody
 *   signed in as that account could see or remove).
 * - The answer is the same whether or not Soldeck already stores that project for another account.
 * - An added project has its read-only connection check queued (it never stays "Not checked yet")
 *   and its default environment created (so opening it writes nothing).
 *
 * The routes run against the real web runtime on a throw-away database in fake cloud mode. Google's
 * answer comes from the fake project lifecycle adapter, modelled on Resource Manager
 * `projects.get`: 200 with `state: ACTIVE` or `DELETE_REQUESTED`, and 403/404 (both read as
 * `NOT_VISIBLE`) for a project that does not exist or that the account may not see.
 */
import { afterAll, beforeAll, describe, expect, inject, test, vi } from 'vitest';
import type { Pool } from 'pg';
import type { FakeProjectLifecycleAdapter } from '../packages/core/src/fakes/project-deletion';
import { accessCookie } from './access-cookie';
import { createTestDatabase, type TestDatabase } from './test-database';

const BASE = 'http://127.0.0.1:3999';
let database: TestDatabase;
let pool: Pool;
let lifecycle: FakeProjectLifecycleAdapter;
let stop: () => Promise<void>;

function post(body: unknown) {
  return new Request(`${BASE}/api/cloud-targets`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: accessCookie() }, body: JSON.stringify(body),
  });
}

async function register(projectId: string) {
  const { POST } = await import('../apps/web/src/app/api/cloud-targets/route');
  return POST(post({ projectId, displayName: 'Shop', defaultRegion: 'us-central1' }));
}

async function count(sql: string, values: unknown[] = []): Promise<number> {
  return Number((await pool.query<{ n: string }>(sql, values)).rows[0]!.n);
}

beforeAll(async () => {
  database = await createTestDatabase({ template: inject('soldeckTemplateDatabase') });
  vi.stubEnv('DATABASE_URL', database.url);
  vi.stubEnv('SOLDECK_USE_FAKE_CLOUD', 'true');
  const runtime = await import('../apps/web/src/runtime');
  const started = await runtime.getRuntime();
  pool = started.pool;
  lifecycle = runtime.getProjectLifecyclePort() as FakeProjectLifecycleAdapter;
  // The account check asks the same fake Google as registration does.
  const scope = await import('../apps/web/src/project-scope');
  scope.setProjectScopeDependencies(async () => ({ pool, probe: lifecycle }));
  stop = async () => {
    scope.setProjectScopeDependencies(null);
    await started.boss.stop({ close: true }).catch(() => {});
    await pool.end().catch(() => {});
  };
});

afterAll(async () => {
  await stop?.();
  await database?.drop();
  vi.unstubAllEnvs();
});

describe('a project Google does not show is not added', () => {
  test('refused with what to check, and nothing is stored', async () => {
    lifecycle.states.set('example-nobody-0001', { state: 'NOT_VISIBLE', deleteTime: null });
    const before = await count('SELECT count(*) AS n FROM audit_log');
    const response = await register('example-nobody-0001');
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.code).toBe('project_not_reachable');
    expect(body.error).toMatch(/does not show the project example-nobody-0001 to your Google account/);
    expect(body.error).toMatch(/has a role in the project/);
    // Google answers a missing project and one this account may not see alike: the sentence does not guess which.
    expect(body.error).toMatch(/Soldeck cannot tell which/);
    expect(await count(`SELECT count(*) AS n FROM cloud_targets WHERE project_id = 'example-nobody-0001'`)).toBe(0);
    expect(await count('SELECT count(*) AS n FROM audit_log')).toBe(before);
  });

  test('a project being deleted, and a Google that cannot be asked, are refused too', async () => {
    lifecycle.states.set('example-leaving-0001', { state: 'DELETE_REQUESTED', deleteTime: new Date().toISOString() });
    const leaving = await register('example-leaving-0001');
    expect(leaving.status).toBe(400);
    expect((await leaving.json()).error).toMatch(/is being deleted in Google Cloud/);

    lifecycle.states.set('example-offline-0001', { state: 'UNKNOWN', deleteTime: null });
    const offline = await register('example-offline-0001');
    expect(offline.status).toBe(503);
    expect((await offline.json()).error).toMatch(/could not ask Google Cloud/);
    expect(await count(`SELECT count(*) AS n FROM cloud_targets WHERE project_id IN ('example-leaving-0001', 'example-offline-0001')`)).toBe(0);
  });

  test('the answer for a project stored for another account is the answer for one never stored', async () => {
    // Stored by an account that could reach it; this account cannot.
    const { cloudTargets, DEFAULT_ORGANIZATION_ID } = await import('../packages/db/src/index');
    const { getRuntime } = await import('../apps/web/src/runtime');
    await cloudTargets(pool, (await getRuntime()).boss, DEFAULT_ORGANIZATION_ID)
      .register({ projectId: 'example-theirs-0001', displayName: 'Theirs', defaultRegion: 'europe-west1' });
    lifecycle.states.set('example-theirs-0001', { state: 'NOT_VISIBLE', deleteTime: null });
    lifecycle.states.set('example-unknown-0001', { state: 'NOT_VISIBLE', deleteTime: null });

    const stored = await register('example-theirs-0001');
    const never = await register('example-unknown-0001');
    expect(stored.status).toBe(never.status);
    const storedBody = await stored.json();
    const neverBody = await never.json();
    expect(storedBody.code).toBe(neverBody.code);
    expect(storedBody.error.replace('example-theirs-0001', 'X')).toBe(neverBody.error.replace('example-unknown-0001', 'X'));
  });
});

describe('an added project is checked and has its environment', () => {
  test('the connection check is queued with the project, and the default environment exists', async () => {
    lifecycle.states.set('example-shop-0001', { state: 'ACTIVE', deleteTime: null });
    const response = await register('example-shop-0001');
    expect(response.status).toBe(201);
    const target = await response.json();
    expect(target.status).toBe('verifying');

    const { rows: [row] } = await pool.query<{ status: string; verification_id: string | null }>(
      'SELECT status, verification_id FROM cloud_targets WHERE id = $1', [target.id]);
    expect(row!.status).toBe('verifying');
    expect(row!.verification_id).toBeTruthy();
    expect(await count(`SELECT count(*) AS n FROM pgboss.job WHERE id = $1`, [row!.verification_id])).toBe(1);

    const { rows: environments } = await pool.query<{ name: string; protection_tier: string; review_changes: boolean }>(
      'SELECT name, protection_tier, review_changes FROM environments WHERE cloud_target_id = $1', [target.id]);
    expect(environments).toEqual([{ name: 'default', protection_tier: 'standard', review_changes: true }]);

    // Reachable for this account at once: listed without asking Google again.
    const { rows: [reach] } = await pool.query<{ reachable: boolean; seen: boolean }>(
      `SELECT reachable, seen_at IS NOT NULL AS seen FROM account_project_reach WHERE account = 'you@example.com' AND project_id = $1`,
      ['example-shop-0001']);
    expect(reach).toEqual({ reachable: true, seen: true });
    const { GET } = await import('../apps/web/src/app/api/cloud-targets/route');
    const listed = await (await GET(new Request(`${BASE}/api/cloud-targets`, { headers: { cookie: accessCookie() } }))).json();
    expect(listed.map((entry: { id: string }) => entry.id)).toContain(target.id);
  });

  test('every way in queues the check: the store itself (also used by "Create project")', async () => {
    const { cloudTargets, DEFAULT_ORGANIZATION_ID } = await import('../packages/db/src/index');
    const { getRuntime } = await import('../apps/web/src/runtime');
    const target = await cloudTargets(pool, (await getRuntime()).boss, DEFAULT_ORGANIZATION_ID)
      .register({ projectId: 'example-created-0001', displayName: 'Created', defaultRegion: 'europe-west1' });
    expect(target.status).toBe('verifying');
    expect(await count(`SELECT count(*) AS n FROM environments WHERE cloud_target_id = $1 AND name = 'default'`, [target.id])).toBe(1);
    const { rows: actions } = await pool.query<{ action: string }>(
      'SELECT action FROM audit_log WHERE cloud_target_id = $1 ORDER BY id', [target.id]);
    expect(actions.map(entry => entry.action)).toEqual(['registered', 'verification_requested', 'environment_created']);
  });

  test('listing writes nothing: a check that died in the queue is shown as failed, and recorded at the next check', async () => {
    lifecycle.states.set('example-stuck-0001', { state: 'ACTIVE', deleteTime: null });
    const target = await (await register('example-stuck-0001')).json();
    // Its check job is gone (every attempt failed and the queue dropped it).
    await pool.query(`DELETE FROM pgboss.job WHERE id = (SELECT verification_id FROM cloud_targets WHERE id = $1)`, [target.id]);
    const entries = () => count('SELECT count(*) AS n FROM audit_log WHERE cloud_target_id = $1', [target.id]);
    const before = await entries();
    const { GET } = await import('../apps/web/src/app/api/cloud-targets/route');
    const listed = await (await GET(new Request(`${BASE}/api/cloud-targets`, { headers: { cookie: accessCookie() } }))).json();
    expect(listed.find((entry: { id: string }) => entry.id === target.id))
      .toMatchObject({ status: 'failed', diagnostics: ['Verification job failed after retries. Try verifying again.'] });
    expect(await entries()).toBe(before);
    expect((await pool.query('SELECT status FROM cloud_targets WHERE id = $1', [target.id])).rows[0]).toEqual({ status: 'verifying' });

    // The views that list with `readOnly` (home page, External resources, blueprints) say the same, not "Checking…".
    const { getCloudTargets } = await import('../apps/web/src/runtime');
    const { DEFAULT_ORGANIZATION_ID } = await import('../packages/db/src/index');
    const store = await getCloudTargets({
      organizationId: DEFAULT_ORGANIZATION_ID, actor: 'you@example.com', googleEmail: 'you@example.com', hiddenCloudTargetIds: [],
    });
    expect((await store.list()).find(entry => entry.id === target.id)).toMatchObject({ status: 'failed' });
    expect(await entries()).toBe(before);
  });

  test('a region is required: Soldeck never picks one', async () => {
    const { POST } = await import('../apps/web/src/app/api/cloud-targets/route');
    const response = await POST(post({ projectId: 'example-noregion-0001', displayName: 'No region' }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/region/);
  });
});
