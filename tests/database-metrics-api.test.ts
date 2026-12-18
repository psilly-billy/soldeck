import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, test, vi } from 'vitest';
import {
  applications,
  cloudTargets,
  createDatabase,
  DEFAULT_ORGANIZATION_ID,
  migrate,
} from '../packages/db/src/index';
import { createTestDatabase, type TestDatabase } from './test-database';
import type { ActorContext } from '../packages/core/src/actor';
import {
  DatabaseMetricsError,
  type DatabaseMetricsPort,
} from '../packages/core/src/database-metrics';
import { databaseMetrics } from '../packages/db/src/database-metrics';
import { FakeDatabaseMetricsAdapter } from '../packages/gcp/src/fakes/gcp-database-metrics';
import { getDatabaseMetricsHandler } from '../apps/web/src/database-metrics-api';

// The signed-in account works in the one Organization; ORG_B holds rows it must never reach.
const ORG_A = DEFAULT_ORGANIZATION_ID;
const ORG_B = randomUUID();

describe('GET /api/databases/[id]/metrics authorization, isolation, and pool non-blocking', () => {
  // A throw-away database: this suite must never write to the dev database.
  let database: TestDatabase;
  let pool: ReturnType<typeof createDatabase>;
  let singleConnPool: ReturnType<typeof createDatabase>;
  const boss = {
    createQueue: vi.fn().mockResolvedValue(undefined),
    send: vi.fn().mockResolvedValue(randomUUID()),
  } as unknown as Parameters<typeof cloudTargets>[1];

  let healthyDbId = '';
  let disconnectedDbId = '';

  beforeAll(async () => {
    const created = await createTestDatabase({ template: inject('soldeckTemplateDatabase') });
    database = created;
    pool = createDatabase(database.url);
    singleConnPool = createDatabase(database.url, { max: 1 });
    if (!created.migrated) await migrate(pool);
    await pool.query(
      `INSERT INTO organizations (id, name) VALUES ($1, 'Metrics Org A'), ($2, 'Metrics Org B') ON CONFLICT (id) DO NOTHING`,
      [ORG_A, ORG_B],
    );

    const targetsA = cloudTargets(pool, boss, ORG_A);
    const targetHealthy = await targetsA.register({
      projectId: `metrics-ok-${randomUUID().slice(0, 8)}`,
      displayName: 'Healthy Target',
      defaultRegion: 'us-central1',
    });
    await pool.query(`UPDATE cloud_targets SET status = 'healthy' WHERE organization_id = $1 AND id = $2`, [ORG_A, targetHealthy.id]);

    const targetDisc = await targetsA.register({
      projectId: `metrics-dc-${randomUUID().slice(0, 8)}`,
      displayName: 'Disconnected Target',
      defaultRegion: 'us-central1',
    });
    await pool.query(
      `UPDATE cloud_targets SET status = 'healthy' WHERE organization_id = $1 AND id = $2`,
      [ORG_A, targetDisc.id],
    );

    const appsA = applications(pool, ORG_A);
    const appA = await appsA.createApplication({ name: `metrics-app-${randomUUID().slice(0, 6)}` });
    const envHealthy = await appsA.createEnvironment(appA.id, {
      name: `env-ok-${randomUUID().slice(0, 6)}`,
      cloudTargetId: targetHealthy.id,
      protectionTier: 'standard',
    });
    const envDisc = await appsA.createEnvironment(appA.id, {
      name: `env-dc-${randomUUID().slice(0, 6)}`,
      cloudTargetId: targetDisc.id,
      protectionTier: 'standard',
    });

    healthyDbId = randomUUID();
    await pool.query(
      `INSERT INTO managed_resources (organization_id, id, environment_id, resource_type, name, spec, applied_spec, status)
       VALUES ($1, $2, $3, 'database', $4, '{"tier":"db-f1-micro"}'::jsonb, '{"tier":"db-f1-micro","region":"us-central1"}'::jsonb, 'healthy')`,
      [ORG_A, healthyDbId, envHealthy.id, `metrics-db-${randomUUID().slice(0, 6)}`],
    );

    disconnectedDbId = randomUUID();
    await pool.query(
      `INSERT INTO managed_resources (organization_id, id, environment_id, resource_type, name, spec, applied_spec, status)
       VALUES ($1, $2, $3, 'database', $4, '{"tier":"db-f1-micro"}'::jsonb, '{"tier":"db-f1-micro","region":"us-central1"}'::jsonb, 'healthy')`,
      [ORG_A, disconnectedDbId, envDisc.id, `metrics-dc-db-${randomUUID().slice(0, 6)}`],
    );
    await targetsA.disconnect(targetDisc.id, { confirmProjectId: targetDisc.projectId });
  });

  afterAll(async () => {
    try {
      await singleConnPool?.end();
      await pool?.end();
    } finally {
      await database?.drop();
    }
  });

  test('enforces cross-org 404, disconnected 409, invalid/repeated windows, and no HTTP before authorized resolution', async () => {
    const fakePort = new FakeDatabaseMetricsAdapter();
    const getService = async (actor: ActorContext) => databaseMetrics(pool, actor, fakePort);

    // 2. Invalid or repeated window -> 400 before port call, with Cache-Control: no-store.
    const badWindow = await getDatabaseMetricsHandler(
      healthyDbId,
      new Request(`http://127.0.0.1/api/databases/${healthyDbId}/metrics?window=99d`),
      getService,
    );
    expect(badWindow.status).toBe(400);
    expect(badWindow.headers.get('cache-control')).toBe('no-store');

    const repeatedWindow = await getDatabaseMetricsHandler(
      healthyDbId,
      new Request(`http://127.0.0.1/api/databases/${healthyDbId}/metrics?window=1h&window=6h`),
      getService,
    );
    expect(repeatedWindow.status).toBe(400);
    expect(repeatedWindow.headers.get('cache-control')).toBe('no-store');
    expect(fakePort.calls).toHaveLength(0);

    // 3. Another Organization's rows -> 404 before port call, with Cache-Control: no-store.
    const crossOrg = await getDatabaseMetricsHandler(
      healthyDbId,
      new Request(`http://127.0.0.1/api/databases/${healthyDbId}/metrics?window=6h`),
      async actor => databaseMetrics(pool, { ...actor, organizationId: ORG_B }, fakePort),
    );
    expect(crossOrg.status).toBe(404);
    expect(crossOrg.headers.get('cache-control')).toBe('no-store');
    expect(fakePort.calls).toHaveLength(0);

    // 4. Disconnected Cloud Target -> 409 before port call, with Cache-Control: no-store.
    const disc = await getDatabaseMetricsHandler(
      disconnectedDbId,
      new Request(`http://127.0.0.1/api/databases/${disconnectedDbId}/metrics?window=1h`),
      getService,
    );
    expect(disc.status).toBe(409);
    expect(disc.headers.get('cache-control')).toBe('no-store');
    expect(fakePort.calls).toHaveLength(0);

    // 5. Viewer in Org A succeeds with 200 and Cache-Control: no-store.
    const ok = await getDatabaseMetricsHandler(
      healthyDbId,
      new Request(`http://127.0.0.1/api/databases/${healthyDbId}/metrics?window=24h`),
      getService,
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-store');
    const body = await ok.json();
    expect(body.databaseId).toBe(healthyDbId);
    expect(body.window).toBe('24h');
    expect(body.series).toHaveLength(5);
    expect(fakePort.calls).toHaveLength(1);

    // 6. Sanitized 403 when Monitoring returns PERMISSION_DENIED, with Cache-Control: no-store.
    fakePort.setScenario('permission_denied', healthyDbId);
    const denied = await getDatabaseMetricsHandler(
      healthyDbId,
      new Request(`http://127.0.0.1/api/databases/${healthyDbId}/metrics`),
      getService,
    );
    expect(denied.status).toBe(403);
    expect(denied.headers.get('cache-control')).toBe('no-store');
    expect((await denied.json()).code).toBe('PERMISSION_DENIED');

    // 7. Unexpected provider throw returns sanitized 502 with Cache-Control: no-store and no secret leakage.
    const throwingPort: DatabaseMetricsPort = {
      async read() {
        throw new Error('Bearer super-secret-token https://monitoring.googleapis.com/raw');
      },
    };
    const failed = await getDatabaseMetricsHandler(
      healthyDbId,
      new Request(`http://127.0.0.1/api/databases/${healthyDbId}/metrics?window=7d`),
      async actor => databaseMetrics(pool, actor, throwingPort),
    );
    expect(failed.status).toBe(502);
    expect(failed.headers.get('cache-control')).toBe('no-store');
    const failedText = await failed.text();
    expect(failedText).not.toContain('super-secret-token');
    expect(failedText).not.toContain('monitoring.googleapis.com');
  });

  test('does not hold a database client or transaction during Cloud Monitoring HTTP calls (pool max=1)', async () => {

    let enteredMonitoring!: () => void;
    let releaseMonitoring!: () => void;
    const enteredPromise = new Promise<void>(resolve => { enteredMonitoring = resolve; });
    const releasePromise = new Promise<void>(resolve => { releaseMonitoring = resolve; });

    const blockingPort: DatabaseMetricsPort = {
      async read(target, window) {
        enteredMonitoring();
        await releasePromise;
        return new FakeDatabaseMetricsAdapter().read(target, window);
      },
    };

    const getSinglePoolService = async (actor: ActorContext) =>
      databaseMetrics(singleConnPool, actor, blockingPort);

    const requestPromise = getDatabaseMetricsHandler(
      healthyDbId,
      new Request(`http://127.0.0.1/api/databases/${healthyDbId}/metrics?window=1h`),
      getSinglePoolService,
    );

    await enteredPromise;

    // While Monitoring HTTP call is blocked, the single pool connection MUST be free for an unrelated query!
    const { rows } = await singleConnPool.query<{ ok: number }>('SELECT 1 AS ok');
    expect(rows[0]?.ok).toBe(1);

    releaseMonitoring();
    const res = await requestPromise;
    expect(res.status).toBe(200);
    expect(DatabaseMetricsError).toBeDefined();
  });
});
