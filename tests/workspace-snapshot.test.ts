/**
 * `GET /api/environments/{id}/workspace` answers what the ten lists the workspace used to poll
 * answered, under the same access rules, in one request; and the found-resources list no longer
 * carries the architecture map (it has its own address).
 *
 * Runs the real routes on a throw-away database with the in-memory cloud adapters.
 */
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, inject, test, vi } from 'vitest';
import type { GoogleProjectLifecycle } from '../packages/core/src/project-deletion';
import { accessCookie } from './access-cookie';
import { createTestDatabase, type TestDatabase } from './test-database';
import { seedWorkspaceWorld, type WorkspaceWorld } from './workspace-payload-fixtures';
import { snapshotFromWire } from '../apps/web/src/components/workspace/workspace-snapshot';

const BASE = 'http://127.0.0.1:3999';
const VISIBLE = 'example-visible-0001';
const HIDDEN = 'example-hidden-0001';
const BUSY = 'example-busy-0001';

let database: TestDatabase;
let pool: Pool;
let stop: () => Promise<void>;
let organizationId: string;
let visible: WorkspaceWorld;
let hidden: WorkspaceWorld;
let busy: WorkspaceWorld;
const googleStates = new Map<string, GoogleProjectLifecycle['state']>();
/** Statements run against the database, for counting the reach checks of one poll. */
const statements: string[] = [];

type Params = Record<string, string>;
type RouteModule = { GET: (...args: never[]) => Promise<Response> };
type Get = (request: Request, context: { params: Promise<Params> }) => Promise<Response>;

const ROUTES = {
  workspace: () => import('../apps/web/src/app/api/environments/[id]/workspace/route'),
  services: () => import('../apps/web/src/app/api/environments/[id]/services/route'),
  jobs: () => import('../apps/web/src/app/api/environments/[id]/jobs/route'),
  databases: () => import('../apps/web/src/app/api/environments/[id]/databases/route'),
  secrets: () => import('../apps/web/src/app/api/environments/[id]/secrets/route'),
  buckets: () => import('../apps/web/src/app/api/environments/[id]/buckets/route'),
  changes: () => import('../apps/web/src/app/api/environments/[id]/changes/route'),
  'ownership-changes': () => import('../apps/web/src/app/api/environments/[id]/ownership-changes/route'),
  deployments: () => import('../apps/web/src/app/api/environments/[id]/deployments/route'),
  teardown: () => import('../apps/web/src/app/api/environments/[id]/teardown/route'),
} satisfies Record<string, () => Promise<RouteModule>>;
type RouteName = keyof typeof ROUTES;

async function call(load: () => Promise<RouteModule>, path: string, params: Params, headers: Record<string, string> = {}) {
  const route = await load();
  const response = await (route.GET as unknown as Get)(new Request(`${BASE}${path}`, { headers: { cookie: accessCookie(), ...headers } }), { params: Promise.resolve(params) });
  const text = await response.text();
  return { status: response.status, text, etag: response.headers.get('etag'), json: text ? JSON.parse(text) as unknown : null };
}

const envRoute = (name: RouteName, environmentId: string, headers?: Record<string, string>) =>
  call(ROUTES[name], `/api/environments/${environmentId}/${name}`, { id: environmentId }, headers);
const workspace = (environmentId: string, headers?: Record<string, string>) => envRoute('workspace', environmentId, headers);
const operationsRoute = () => call(() => import('../apps/web/src/app/api/operations/route'), '/api/operations?limit=100', {});

beforeAll(async () => {
  database = await createTestDatabase({ template: inject('soldeckTemplateDatabase') });
  vi.stubEnv('DATABASE_URL', database.url);
  vi.stubEnv('SOLDECK_USE_FAKE_CLOUD', 'true');
  const { getRuntime } = await import('../apps/web/src/runtime');
  const runtime = await getRuntime();
  pool = runtime.pool;
  stop = async () => {
    await runtime.boss.stop({ close: true }).catch(() => {});
    await pool.end().catch(() => {});
  };
  const db = await import('../packages/db/src/index');
  organizationId = db.DEFAULT_ORGANIZATION_ID;
  const register = async (projectId: string, label: string) => {
    const target = await db.cloudTargets(pool, runtime.boss, organizationId).register({ projectId, displayName: `${label} Project`, defaultRegion: 'europe-west1' });
    const environment = await db.applications(pool, organizationId).createProjectEnvironment(target.id, { name: `${label}-env`, protectionTier: 'standard' });
    return { targetId: target.id, environmentId: environment.id };
  };
  visible = await seedWorkspaceWorld(pool, organizationId, { projectId: VISIBLE, label: 'visible', externalCount: 7, register });
  hidden = await seedWorkspaceWorld(pool, organizationId, { projectId: HIDDEN, label: 'hidden', externalCount: 3, register });
  busy = await seedWorkspaceWorld(pool, organizationId, { projectId: BUSY, label: 'busy', externalCount: 0, register });
  // A busy neighbour: 150 newer Operations in another project of the same install.
  await pool.query(
    `INSERT INTO operations (organization_id, operation_type, ownership, resource_id, resource_name, cloud_target_id, environment_id, status, created_at)
     SELECT $1, 'db_backup', 'managed', gen_random_uuid(), 'busy-database', $2, $3, 'succeeded', now() + (n || ' seconds')::interval
     FROM generate_series(1, 150) n`, [organizationId, busy.targetId, busy.environmentId]);
  googleStates.set(VISIBLE, 'ACTIVE');
  googleStates.set(BUSY, 'ACTIVE');
  googleStates.set(HIDDEN, 'NOT_VISIBLE');
  const { setProjectScopeDependencies } = await import('../apps/web/src/project-scope');
  const counting = new Proxy(pool, {
    get(target, key, receiver) {
      if (key === 'query') {
        return (...args: unknown[]) => {
          const sql = typeof args[0] === 'string' ? args[0] : String((args[0] as { text?: string })?.text ?? '');
          statements.push(sql);
          return (target.query as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return Reflect.get(target, key, receiver);
    },
  });
  setProjectScopeDependencies(async () => ({
    pool: counting,
    probe: { readProject: async projectId => ({ state: googleStates.get(projectId) ?? 'NOT_VISIBLE', deleteTime: null }) },
  }));
}, 120_000);

afterAll(async () => {
  const { setProjectScopeDependencies } = await import('../apps/web/src/project-scope');
  setProjectScopeDependencies(null);
  await stop?.();
  await database?.drop();
  vi.unstubAllEnvs();
});

describe('the workspace snapshot answers what the ten lists answered', () => {
  test('every section is the answer of its own route', async () => {
    const snapshot = await workspace(visible.environmentId);
    expect(snapshot.status).toBe(200);
    // What the page makes of the sections as they travel.
    const body = snapshotFromWire(snapshot.json as never) as unknown as Record<string, unknown>;
    expect(body).not.toBeNull();

    const managedOfOneKind = await Promise.all((['services', 'jobs', 'databases', 'secrets', 'buckets'] as const)
      .map(async name => (await envRoute(name, visible.environmentId)).json as { id: string; resourceType: string }[]));
    const byId = (list: { id: string }[]) => [...list].sort((a, b) => a.id.localeCompare(b.id));
    expect(byId(body.managed as { id: string }[])).toEqual(byId(managedOfOneKind.flat()));
    expect((body.managed as unknown[]).length).toBe(27);

    expect(body.changes).toEqual((await envRoute('changes', visible.environmentId)).json);
    expect(body.ownershipChanges).toEqual(((await envRoute('ownership-changes', visible.environmentId)).json as { changes: unknown }).changes);
    expect(body.teardowns).toEqual((await envRoute('teardown', visible.environmentId)).json);
    const deployments = (await envRoute('deployments', visible.environmentId)).json as Record<string, unknown>;
    expect(body.deployments).toEqual({
      deployments: deployments.deployments, sources: deployments.sources, protectionNames: deployments.protectionNames,
      ...(deployments.nextCursor ? { nextCursor: deployments.nextCursor } : {}),
    });

    // The newest 40 of this project: what the page took from the newest 100 of every project.
    const all = ((await operationsRoute()).json as { operations: { cloudTargetId: string }[] }).operations;
    const ofProject = all.filter(operation => operation.cloudTargetId === visible.targetId);
    const sent = body.operations as { id: string; cloudTargetId: string }[];
    expect(sent).toHaveLength(40);
    expect(sent.every(operation => operation.cloudTargetId === visible.targetId)).toBe(true);
    // The busy neighbour's 150 newer Operations pushed every one of this project's out of the old read.
    expect(ofProject).toHaveLength(0);
  });

  test("this project's Operations are read in the database, so a busy project elsewhere does not push them out", async () => {
    const { json } = await workspace(visible.environmentId);
    const operations = (json as { operations: { resourceName: string }[] }).operations;
    expect(operations.map(operation => operation.resourceName)).toEqual(Array(40).fill('visible-database-2'));
  });
});

describe('the same access rules', () => {
  test('a hidden project and an Environment that does not exist get the same answer, as from each of the ten', async () => {
    const missing = randomUUID();
    const forHidden = await workspace(hidden.environmentId);
    const forMissing = await workspace(missing);
    expect(forHidden.status).toBe(404);
    expect({ status: forHidden.status, text: forHidden.text }).toEqual({ status: forMissing.status, text: forMissing.text });
    for (const name of Object.keys(ROUTES).filter(name => name !== 'workspace') as RouteName[]) {
      const before = await envRoute(name, hidden.environmentId);
      expect({ name, status: before.status, text: before.text }).toEqual({ name, status: forHidden.status, text: forHidden.text });
    }
  });

  test('an id that is no UUID is "not found", as from the lists', async () => {
    const answer = await workspace('not-an-id');
    expect(answer.status).toBe(404);
    expect(answer.status).toBe((await envRoute('services', 'not-an-id')).status);
  });

  test('nothing of the hidden project is in the answer for the visible one', async () => {
    const { text } = await workspace(visible.environmentId);
    for (const marker of [HIDDEN, hidden.targetId, hidden.environmentId, 'hidden-']) expect(text).not.toContain(marker);
  });

  test('one poll checks the account once: one reach read instead of ten', async () => {
    statements.length = 0;
    await workspace(visible.environmentId);
    const reachReads = statements.filter(sql => sql.includes('account_project_reach') && /^\s*SELECT/i.test(sql));
    expect(reachReads).toHaveLength(1);
  });
});

describe('only what changed is sent', () => {
  test('an unchanged poll is 304 with no body; known sections are left out', async () => {
    const first = await workspace(visible.environmentId);
    expect(first.etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
    const again = await workspace(visible.environmentId, { 'if-none-match': first.etag! });
    expect(again.status).toBe(304);
    expect(again.text).toBe('');

    const digests = (first.json as { digests: Record<string, string> }).digests;
    const known = Object.entries(digests).map(([section, digest]) => `${section}=${digest}`).join(',');
    const lean = await workspace(visible.environmentId, { 'x-soldeck-known': known });
    expect(lean.status).toBe(200);
    expect(Object.keys(lean.json as object)).toEqual(['digests']);
  });

  test('a new structural change changes the ETag and sends only that section', async () => {
    const first = await workspace(visible.environmentId);
    const digests = (first.json as { digests: Record<string, string> }).digests;
    const known = Object.entries(digests).map(([section, digest]) => `${section}=${digest}`).join(',');
    const { rows: [resource] } = await pool.query<{ id: string }>(
      `SELECT id FROM managed_resources WHERE environment_id = $1 LIMIT 1`, [visible.environmentId]);
    await pool.query(`INSERT INTO structural_changes (organization_id, environment_id, resource_id, action, status)
      VALUES ($1, $2, $3, 'plan_apply', 'discarded')`, [organizationId, visible.environmentId, resource!.id]);
    const next = await workspace(visible.environmentId, { 'if-none-match': first.etag!, 'x-soldeck-known': known });
    expect(next.status).toBe(200);
    expect(next.etag).not.toBe(first.etag);
    // A settled change is part of the history.
    expect(Object.keys(next.json as object).sort()).toEqual(['changes', 'digests']);
  });

  test('while a change is in flight, a poll carries that change and not the history', async () => {
    const { rows: [resource] } = await pool.query<{ id: string }>(
      `SELECT id FROM managed_resources WHERE environment_id = $1 LIMIT 1`, [visible.environmentId]);
    const { rows: [change] } = await pool.query<{ id: string }>(`INSERT INTO structural_changes
      (organization_id, environment_id, resource_id, action, status, plan_output)
      VALUES ($1, $2, $3, 'plan_apply', 'applying', 'step 1') RETURNING id`, [organizationId, visible.environmentId, resource!.id]);
    try {
      const first = await workspace(visible.environmentId);
      const wire = first.json as { digests: Record<string, string>; changes: { id: string; inFlight?: boolean }[]; changesInFlight: { id: string }[] };
      expect(wire.changes.find(item => item.id === change!.id)).toEqual({ id: change!.id, inFlight: true });
      expect(wire.changesInFlight.map(item => item.id)).toEqual([change!.id]);
      const known = Object.entries(wire.digests).map(([section, digest]) => `${section}=${digest}`).join(',');
      await pool.query(`UPDATE structural_changes SET plan_output = 'step 1
step 2' WHERE id = $1`, [change!.id]);
      const next = await workspace(visible.environmentId, { 'if-none-match': first.etag!, 'x-soldeck-known': known });
      expect(Object.keys(next.json as object).sort()).toEqual(['changesInFlight', 'digests']);
      expect(next.text.length).toBeLessThan(3_000);
    } finally {
      await pool.query(`UPDATE structural_changes SET status = 'discarded' WHERE id = $1`, [change!.id]);
    }
  });

  test('a malformed known-sections header is ignored: everything is sent', async () => {
    const answer = await workspace(visible.environmentId, { 'x-soldeck-known': 'managed=<script>,changes' });
    expect(Object.keys(answer.json as object).sort()).toEqual(['changes', 'changesInFlight', 'deployments', 'deploymentsInFlight',
      'digests', 'managed', 'operations', 'operationsInFlight', 'ownershipChanges', 'recordsCopy', 'teardowns', 'worker']);
  });
});

describe("the worker's status travels with the poll", () => {
  test('the section says what GET /api/health says, and changes only when the status does', async () => {
    const db = await import('../packages/db/src/index');
    const { checkHealth } = await import('../apps/web/src/health-api');
    const healthWorker = async () => ((await (await checkHealth(pool, process.env, async () => true)).json()) as { worker: { status: string } }).worker.status;
    await pool.query('DELETE FROM worker_heartbeats WHERE organization_id = $1', [organizationId]);
    const missing = await workspace(visible.environmentId);
    expect((missing.json as { worker: unknown }).worker).toEqual({ status: 'missing' });
    expect(await healthWorker()).toBe('missing');

    const workerId = randomUUID();
    await db.startWorkerHeartbeat(pool, organizationId, workerId);
    try {
      const fresh = await workspace(visible.environmentId);
      expect((fresh.json as { worker: unknown }).worker).toEqual({ status: 'fresh' });
      expect(await healthWorker()).toBe('fresh');
      // A heartbeat that renews changes nothing the page holds: the next poll is 304.
      await db.renewWorkerHeartbeat(pool, organizationId, workerId);
      expect((await workspace(visible.environmentId, { 'if-none-match': fresh.etag! })).status).toBe(304);
      // The worker stops: the next poll says so, and sends only that section.
      const digests = (fresh.json as { digests: Record<string, string> }).digests;
      const known = Object.entries(digests).map(([section, digest]) => `${section}=${digest}`).join(',');
      await pool.query(`UPDATE worker_heartbeats SET last_seen_at = clock_timestamp() - interval '5 minutes' WHERE worker_id = $1`, [workerId]);
      const stale = await workspace(visible.environmentId, { 'if-none-match': fresh.etag!, 'x-soldeck-known': known });
      expect(stale.json).toEqual({ digests: expect.any(Object), worker: { status: 'stale' } });
      expect(await healthWorker()).toBe('stale');
    } finally {
      await db.stopWorkerHeartbeat(pool, organizationId, workerId);
    }
  });
});

describe('the "Records copy" line travels with the poll', () => {
  test('a save by the worker reaches an open page on its next poll, in that section only', async () => {
    const db = await import('../packages/db/src/index');
    const first = await workspace(visible.environmentId);
    const before = (first.json as { recordsCopy: { state: string } }).recordsCopy;
    expect(before).toEqual(await db.readRecordsCopyStatus(pool, organizationId, visible.environmentId, { fake: true }));
    expect(before.state).not.toBe('saved');
    const digests = (first.json as { digests: Record<string, string> }).digests;
    const known = Object.entries(digests).map(([section, digest]) => `${section}=${digest}`).join(',');
    await db.recordRecordsCopySaved(pool, { organizationId, environmentId: visible.environmentId },
      { bucket: 'example-records', generation: '1', contentHash: 'a'.repeat(64), writtenAt: new Date('2026-12-20T10:00:00.000Z') });
    const next = await workspace(visible.environmentId, { 'if-none-match': first.etag!, 'x-soldeck-known': known });
    expect(next.status).toBe(200);
    expect(Object.keys(next.json as object).sort()).toEqual(['digests', 'recordsCopy']);
    expect((next.json as { recordsCopy: unknown }).recordsCopy).toMatchObject({
      state: 'saved', writtenAt: '2026-12-20T10:00:00.000Z', location: expect.stringContaining('gs://example-records/'),
    });
    // A later save moves the time on the open page too.
    await db.recordRecordsCopySaved(pool, { organizationId, environmentId: visible.environmentId },
      { bucket: 'example-records', generation: '2', contentHash: 'b'.repeat(64), writtenAt: new Date('2026-12-20T10:05:00.000Z') });
    const later = await workspace(visible.environmentId, { 'if-none-match': next.etag! });
    expect((later.json as { recordsCopy: { writtenAt: string } }).recordsCopy.writtenAt).toBe('2026-12-20T10:05:00.000Z');
  });
});

describe('the found-resources list without the architecture map', () => {
  const list = (targetId: string, headers?: Record<string, string>) =>
    call(() => import('../apps/web/src/app/api/external-resources/route'), `/api/external-resources?cloudTargetId=${targetId}`, {}, headers);
  const architecture = (targetId: string) =>
    call(() => import('../apps/web/src/app/api/cloud-targets/[id]/architecture/route'), `/api/cloud-targets/${targetId}/architecture`, { id: targetId });

  test('the list carries a summary of the map; the map has its own address', async () => {
    const answer = await list(visible.targetId);
    const body = answer.json as Record<string, unknown>;
    expect(body).not.toHaveProperty('architecture');
    expect(body.architectureSummary).toEqual({
      projectId: VISIBLE, discoveredAt: '2026-12-01T09:00:00.000Z', nodeCount: 94,
      coverageGaps: ['source-0', 'source-9', 'source-18', 'source-27'],
    });
    // Seven resources and a 94-node map: the list was about 118 KB with the map inside.
    expect(answer.text.length).toBeLessThan(8_000);
    const map = await architecture(visible.targetId);
    expect(map.status).toBe(200);
    expect((map.json as { architecture: { nodes: unknown[] } }).architecture.nodes).toHaveLength(94);
  });

  test('the list says what the last finished sync could not read, and why; never for a hidden project', async () => {
    const phase = (status: string, coverage: unknown[] = []) => JSON.stringify({
      status, startedAt: null, completedAt: '2026-12-01T09:00:00.000Z', errorMessage: null, coverage,
    });
    const run = (targetId: string, at: string, inventory: string) => pool.query(
      `INSERT INTO discovery_runs (organization_id, cloud_target_id, discovery_id, requested_at, inventory, architecture)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)`,
      [organizationId, targetId, randomUUID(), at, inventory, phase('succeeded')]);
    const apiOff = 'The sqladmin.googleapis.com API is turned off in this project, so this was not read. Turn it on in APIs & Services '
      + `(or: gcloud services enable sqladmin.googleapis.com --project=${VISIBLE}), then sync again.`;
    await run(visible.targetId, '2026-12-01T09:00:00Z', phase('partial', [
      { resourceType: 'service', scope: '*', status: 'complete', count: 2, message: null },
      { resourceType: 'database', scope: '*', status: 'unavailable', count: 0, message: apiOff },
      { resourceType: 'job', scope: 'me-central2', status: 'denied', count: 0, message: 'Not read: closed to this project by a location policy.' },
    ]));
    // A newer run a later one superseded, and one still running, are not the answer.
    await run(visible.targetId, '2026-12-01T10:00:00Z', phase('skipped'));
    await run(visible.targetId, '2026-12-01T11:00:00Z', phase('running'));
    await run(hidden.targetId, '2026-12-01T09:00:00Z', phase('partial', [
      { resourceType: 'secret', scope: '*', status: 'denied', count: 0, message: `hidden-marker ${HIDDEN}` },
    ]));

    const body = (await list(visible.targetId)).json as { inventoryCoverage: { status: string; gaps: { resourceType: string; status: string; message: string | null }[] } };
    expect(body.inventoryCoverage.status).toBe('partial');
    expect(body.inventoryCoverage.gaps.map(gap => `${gap.resourceType}:${gap.status}`)).toEqual(['database:unavailable', 'job:denied']);
    expect(body.inventoryCoverage.gaps[0]!.message).toBe(apiOff);

    const forHidden = await list(hidden.targetId);
    const forMissing = await list(randomUUID());
    expect(forHidden.status).toBe(404);
    expect({ status: forHidden.status, text: forHidden.text }).toEqual({ status: forMissing.status, text: forMissing.text });
    expect(forHidden.text).not.toContain('hidden-marker');
    // The list of every project leaves coverage out entirely.
    const all = await call(() => import('../apps/web/src/app/api/external-resources/route'), '/api/external-resources', {});
    expect(all.text).not.toContain('hidden-marker');
  });

  test('an unchanged list and map answer 304', async () => {
    const first = await list(visible.targetId);
    expect((await list(visible.targetId, { 'if-none-match': first.etag! })).status).toBe(304);
  });

  test('the map of a hidden project is "not found", like one that does not exist', async () => {
    const forHidden = await architecture(hidden.targetId);
    const forMissing = await architecture(randomUUID());
    expect(forHidden.status).toBe(404);
    expect({ status: forHidden.status, text: forHidden.text }).toEqual({ status: forMissing.status, text: forMissing.text });
  });
});
