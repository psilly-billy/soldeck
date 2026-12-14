import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as detailRoute } from '../apps/web/src/app/api/cloud-targets/[id]/state-location/route';
import { POST as moveRoute } from '../apps/web/src/app/api/cloud-targets/[id]/state-location/move/route';
import { createMemoryGoogleSessionStore, setGoogleSessionDependencies } from '../apps/web/src/google-session';
import { stateLocationRoute } from '../apps/web/src/state-location-api';
import type { ActorContext } from '../packages/core/src/actor';
import { FakeAccountAccessAdapter } from '../packages/core/src/fakes/gcp-permissions';
import { applications, DEFAULT_ORGANIZATION_ID as org } from '../packages/db/src';
import { stateLocations } from '../packages/db/src/state-location';
import { createHarness } from './harness';
import { linkedRequest } from './access-cookie';

/**
 * Route level: GET /api/cloud-targets/[id]/state-location and POST .../move. Reading and moving need
 * a signed-in Google account (no Soldeck role); a move is refused while anything runs in the project.
 */
let harness: Awaited<ReturnType<typeof createHarness>>;
const enqueue = vi.fn(async () => {});

beforeAll(async () => { harness = await createHarness(); }, 30_000);
afterAll(async () => { await harness?.close(); }, 20_000);
beforeEach(() => { enqueue.mockClear(); });
afterEach(() => setGoogleSessionDependencies(null));

function request(id: string, body?: object) {
  return linkedRequest(`http://localhost/api/cloud-targets/${id}/state-location${body ? '/move' : ''}`, {
    method: body ? 'POST' : 'GET',
    body: body && JSON.stringify(body),
    headers: body ? { 'content-type': 'application/json' } : {},
  });
}

const context = (id: string) => ({ params: Promise.resolve({ id }) });
const get = vi.fn(async (actor: ActorContext) => stateLocations(harness.pool, harness.boss, actor, enqueue));
const route = () => stateLocationRoute(get as unknown as Parameters<typeof stateLocationRoute>[0]);

async function legacyTarget(suffix: string) {
  const projectId = `route-${suffix}-${randomUUID().slice(0, 6)}`;
  const target = await harness.targets.register({ projectId, displayName: projectId, defaultRegion: 'europe-west1' });
  await harness.pool.query(`UPDATE cloud_targets SET state_bucket = 'route-legacy-bucket', state_bucket_source = 'legacy' WHERE id = $1`,
    [target.id]);
  const apps = applications(harness.pool, org);
  const app = await apps.createApplication({ name: `route-${suffix}-${randomUUID().slice(0, 4)}` });
  const environment = await apps.createEnvironment(app.id, { name: `env-${suffix}`, cloudTargetId: target.id, protectionTier: 'standard' });
  return { id: target.id, projectId, environmentId: environment.id };
}

const moves = (targetId: string) => harness.pool.query(
  `SELECT status FROM operations WHERE cloud_target_id = $1 AND operation_type = 'state_bucket_move'`, [targetId]).then(({ rows }) => rows);

describe('state location routes', () => {
  it('the route files refuse a signed-out caller before touching the database', async () => {
    setGoogleSessionDependencies({ store: createMemoryGoogleSessionStore(null), accounts: new FakeAccountAccessAdapter() });
    const id = randomUUID();
    expect((await detailRoute(request(id), context(id))).status).toBe(401);
    const response = await moveRoute(request(id, { requestId: randomUUID() }), context(id));
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: 'sign_in_required' });
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('the signed-in account can read the location and request a move (no Soldeck role)', async () => {
    const { id } = await legacyTarget('roles');
    const response = await route().detail(request(id), context(id));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ cloudTargetId: id, bucket: 'route-legacy-bucket', source: 'legacy', move: null });
    expect(body).not.toHaveProperty('capabilityGroup');
    const accepted = await route().move(request(id, { requestId: randomUUID() }), context(id));
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toMatchObject({ source: 'legacy', move: { status: 'queued' } });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(await moves(id)).toEqual([{ status: 'queued' }]);
  });

  it('refuses a move while an operation is active for the project, and queues nothing', async () => {
    const { id, environmentId } = await legacyTarget('busy');
    await harness.pool.query(`INSERT INTO operations (organization_id, resource_id, resource_name, operation_type, ownership,
        cloud_target_id, environment_id, status, parameters)
      VALUES ($1, $2, 'job', 'job_run', 'managed', $3, $4, 'running', '{}')`, [org, randomUUID(), id, environmentId]);
    const response = await route().move(request(id, { requestId: randomUUID() }), context(id));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'resource_busy', error: expect.stringContaining('an operation') });
    expect(enqueue).not.toHaveBeenCalled();
    expect(await moves(id)).toEqual([]);
  });

  it('refuses a second move while one is already queued', async () => {
    const { id } = await legacyTarget('twice');
    expect((await route().move(request(id, { requestId: randomUUID() }), context(id))).status).toBe(202);
    const second = await route().move(request(id, { requestId: randomUUID() }), context(id));
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ code: 'state_move_active' });
    expect(await moves(id)).toEqual([{ status: 'queued' }]);
  });
});
