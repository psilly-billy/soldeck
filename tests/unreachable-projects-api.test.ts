/**
 * "Projects you can no longer reach" (Settings): a stored project Google no longer shows to the
 * signed-in account is hidden from every list (docs/adr/0006), so before this the account could
 * neither see nor disconnect it. Now the account sees them and ends one by typing its project ID.
 *
 * - Counted and disconnectable: projects this account reached once (their IDs are listed: the
 *   account saw them), and records no account ever reached (added without access by an older
 *   Soldeck; counted only).
 * - Not counted, and answered like a project ID Soldeck never stored: a project only another
 *   account reaches or reached.
 * - Google is asked again, in the request, before anything changes: a project whose access came
 *   back is not touched, and when Google cannot be asked nothing changes.
 * - A project another account still reaches is only removed from this account's list: Soldeck
 *   keeps managing it for the other account.
 *
 * Google's answer comes from the fake project lifecycle adapter (Resource Manager `projects.get`:
 * ACTIVE, 403/404 read as NOT_VISIBLE, and UNKNOWN for a 429, a 5xx, a timeout or no network). The
 * signed-in account is the test default, you@example.com.
 */
import { afterAll, beforeAll, describe, expect, inject, test, vi } from 'vitest';
import type { Pool } from 'pg';
import type { FakeProjectLifecycleAdapter } from '../packages/core/src/fakes/project-deletion';
import { accessCookie } from './access-cookie';
import { createTestDatabase, type TestDatabase } from './test-database';

const BASE = 'http://127.0.0.1:3999';
const ME = 'you@example.com';
const MINE = 'example-mine-lost-0001';
const ORPHAN = 'example-orphan-0001';
const THEIRS = 'example-theirs-0002';
const SHARED = 'example-shared-0003';
const OTHER = 'other@example.com';
let database: TestDatabase;
let pool: Pool;
let lifecycle: FakeProjectLifecycleAdapter;
let stop: () => Promise<void>;
const ids: Record<string, string> = {};

async function unreachable(): Promise<{ count: number; projectIds: string[]; neverReached: number }> {
  const { GET } = await import('../apps/web/src/app/api/cloud-targets/unreachable/route');
  const response = await GET(new Request(`${BASE}/api/cloud-targets/unreachable`, { headers: { cookie: accessCookie() } }));
  expect(response.status).toBe(200);
  return response.json();
}

async function count() {
  return (await unreachable()).count;
}

async function disconnect(body: unknown) {
  const { POST } = await import('../apps/web/src/app/api/cloud-targets/unreachable/disconnect/route');
  return POST(new Request(`${BASE}/api/cloud-targets/unreachable/disconnect`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: accessCookie() }, body: JSON.stringify(body),
  }));
}

async function listedProjectIds(): Promise<string[]> {
  const { GET } = await import('../apps/web/src/app/api/cloud-targets/route');
  const response = await GET(new Request(`${BASE}/api/cloud-targets`, { headers: { cookie: accessCookie() } }));
  return (await response.json()).map((target: { projectId: string }) => target.projectId);
}

async function connected(projectId: string): Promise<boolean> {
  const { rows } = await pool.query('SELECT 1 FROM cloud_targets WHERE project_id = $1 AND disconnected_at IS NULL', [projectId]);
  return rows.length > 0;
}

/** Google's answer for `projectId` changes; what Soldeck remembered about this account's reach counts as old. */
async function google(projectId: string, state: 'ACTIVE' | 'NOT_VISIBLE' | 'UNKNOWN') {
  lifecycle.states.set(projectId, { state, deleteTime: null });
  const { expireProjectReach } = await import('../packages/db/src/project-reach');
  await expireProjectReach(pool, ME);
  (await import('../apps/web/src/project-scope')).resetProjectScopeRechecks();
}

beforeAll(async () => {
  database = await createTestDatabase({ template: inject('soldeckTemplateDatabase') });
  vi.stubEnv('DATABASE_URL', database.url);
  vi.stubEnv('SOLDECK_USE_FAKE_CLOUD', 'true');
  const runtime = await import('../apps/web/src/runtime');
  const started = await runtime.getRuntime();
  pool = started.pool;
  lifecycle = runtime.getProjectLifecyclePort() as FakeProjectLifecycleAdapter;
  const scope = await import('../apps/web/src/project-scope');
  scope.setProjectScopeDependencies(async () => ({ pool, probe: lifecycle }));
  stop = async () => {
    scope.setProjectScopeDependencies(null);
    await started.boss.stop({ close: true }).catch(() => {});
    await pool.end().catch(() => {});
  };

  const { cloudTargets, DEFAULT_ORGANIZATION_ID } = await import('../packages/db/src/index');
  const store = cloudTargets(pool, started.boss, DEFAULT_ORGANIZATION_ID);
  for (const projectId of [MINE, ORPHAN, THEIRS, SHARED]) {
    ids[projectId] = (await store.register({ projectId, displayName: `Name of ${projectId}`, defaultRegion: 'europe-west1' })).id;
  }
  // This account reached MINE once; another account reaches THEIRS; nobody ever reached ORPHAN;
  // both accounts reached SHARED, and the other account still does (its last answer).
  await pool.query(`INSERT INTO account_project_reach (account, project_id, reachable, checked_at, seen_at)
    VALUES ($1, $2, true, clock_timestamp(), clock_timestamp()), ($4, $3, true, clock_timestamp(), clock_timestamp()),
      ($1, $5, true, clock_timestamp(), clock_timestamp()), ($4, $5, true, clock_timestamp(), clock_timestamp())`,
  [ME, MINE, THEIRS, OTHER, SHARED]);
  lifecycle.states.set(ORPHAN, { state: 'NOT_VISIBLE', deleteTime: null });
  lifecycle.states.set(THEIRS, { state: 'NOT_VISIBLE', deleteTime: null });
  lifecycle.states.set(SHARED, { state: 'NOT_VISIBLE', deleteTime: null });
  await google(MINE, 'NOT_VISIBLE');
});

afterAll(async () => {
  await stop?.();
  await database?.drop();
  vi.unstubAllEnvs();
});

describe('projects this account can no longer reach', () => {
  test('are listed by ID when this account reached them, counted only when no account ever did, and are not listed as projects', async () => {
    expect(await unreachable()).toEqual({ count: 3, projectIds: [MINE, SHARED], neverReached: 1 });
    const listed = await listedProjectIds();
    for (const projectId of [MINE, ORPHAN, THEIRS, SHARED]) expect(listed).not.toContain(projectId);
  });

  test("another account's project is answered like a project ID Soldeck never stored, and stays connected", async () => {
    const theirs = await disconnect({ projectId: THEIRS });
    const never = await disconnect({ projectId: 'example-never-0001' });
    expect(theirs.status).toBe(404);
    expect(never.status).toBe(404);
    const theirsBody = await theirs.json();
    expect(theirsBody).toEqual(await never.json());
    expect(theirsBody.code).toBe('unreachable_project_not_found');
    expect(await connected(THEIRS)).toBe(true);
  });

  test('a body that is not one project ID is refused', async () => {
    expect((await disconnect({ projectId: 'Not An ID' })).status).toBe(400);
    expect((await disconnect({ projectId: MINE, extra: true })).status).toBe(400);
    expect((await disconnect([MINE])).status).toBe(400);
    expect(await connected(MINE)).toBe(true);
  });

  test('a project whose access came back is not disconnected, and is listed again', async () => {
    // Soldeck still holds a fresh "no" for this account; Google now says yes. The answer given now wins.
    expect((await unreachable()).projectIds).toContain(MINE);
    lifecycle.states.set(MINE, { state: 'ACTIVE', deleteTime: null });
    const response = await disconnect({ projectId: MINE });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'project_reachable_again' });
    expect(await connected(MINE)).toBe(true);
    expect(await listedProjectIds()).toContain(MINE);
    await google(MINE, 'NOT_VISIBLE');
  });

  test('when Google cannot be asked now, nothing is disconnected: the last "no" is never acted on', async () => {
    // The last answer Soldeck holds for this account is "no", and it is fresh: still, only an answer given now counts.
    expect((await unreachable()).projectIds).toContain(MINE);
    lifecycle.states.set(MINE, { state: 'UNKNOWN', deleteTime: null });
    const response = await disconnect({ projectId: MINE });
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.code).toBe('project_not_reachable');
    expect(body.error).toMatch(/could not ask Google Cloud about the project example-mine-lost-0001 just now, so nothing was disconnected/);
    expect(await connected(MINE)).toBe(true);
    lifecycle.states.set(MINE, { state: 'NOT_VISIBLE', deleteTime: null });
  });

  test('a project another account still reaches is only removed from this account\'s list', async () => {
    const response = await disconnect({ projectId: SHARED });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ outcome: 'removed_from_your_list', message: expect.stringMatching(/keeps managing it/) });
    // Still connected for the other account, nothing recorded as disconnected, and gone from this account's list.
    expect(await connected(SHARED)).toBe(true);
    const { rowCount } = await pool.query(`SELECT 1 FROM audit_log WHERE cloud_target_id = $1 AND action = 'disconnected'`, [ids[SHARED]]);
    expect(rowCount).toBe(0);
    expect((await unreachable()).projectIds).not.toContain(SHARED);
    const { cloudTargets, DEFAULT_ORGANIZATION_ID } = await import('../packages/db/src/index');
    const runtime = await import('../apps/web/src/runtime');
    const asOther = cloudTargets(pool, (await runtime.getRuntime()).boss, {
      organizationId: DEFAULT_ORGANIZATION_ID, actor: OTHER, googleEmail: OTHER, hiddenCloudTargetIds: [],
    });
    expect((await asOther.list()).map(target => target.projectId)).toContain(SHARED);
    // If access comes back for this account, the project shows again as before.
    lifecycle.states.set(SHARED, { state: 'ACTIVE', deleteTime: null });
    await google(SHARED, 'ACTIVE');
    expect(await listedProjectIds()).toContain(SHARED);
  });

  test('one is disconnected by its typed project ID, and recorded in Activity', async () => {
    const response = await disconnect({ projectId: MINE });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ outcome: 'disconnected' });
    expect(await connected(MINE)).toBe(false);
    const { rows: [entry] } = await pool.query<{ actor: string; details: Record<string, unknown> }>(
      `SELECT actor, details FROM audit_log WHERE cloud_target_id = $1 AND action = 'disconnected'`, [ids[MINE]]);
    expect(entry!.actor).toBe(ME);
    expect(entry!.details).toMatchObject({ projectId: MINE, reason: 'no_longer_reachable', confirmedByProjectId: true });
    expect(await unreachable()).toEqual({ count: 1, projectIds: [], neverReached: 1 });

    // A record nobody ever reached goes the same way.
    const orphan = await disconnect({ projectId: ORPHAN });
    expect(orphan.status).toBe(200);
    expect(await orphan.json()).toMatchObject({ outcome: 'disconnected' });
    expect(await count()).toBe(0);
    expect(await connected(THEIRS)).toBe(true);
  });
});
