import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { checkHealth } from '../apps/web/src/health-api';
import { DATABASE_SCHEMA_VERSION, DEFAULT_ORGANIZATION_ID, startWorkerHeartbeat } from '../packages/db/src';
import { createHarness } from './harness';

const env = { NODE_ENV: 'test' } satisfies NodeJS.ProcessEnv;

test('readiness requires a contiguous schema, fresh worker and valid auth while exposing only statuses', async () => {
  const { pool, close } = await createHarness();
  try {
    const signedOut = async () => false;
    const noWorker = await checkHealth(pool, env, signedOut);
    expect(noWorker.status).toBe(503);
    expect(await noWorker.json()).toMatchObject({ worker: { status: 'missing' } });

    await startWorkerHeartbeat(pool, DEFAULT_ORGANIZATION_ID, randomUUID());
    const ready = await checkHealth(pool, env, signedOut);
    expect(ready.status).toBe(200);
    expect(ready.headers.get('cache-control')).toBe('no-store');
    expect(await ready.json()).toEqual({
      status: 'ready',
      database: { status: 'up' },
      schema: { status: 'current', expectedVersion: DATABASE_SCHEMA_VERSION, actualVersion: DATABASE_SCHEMA_VERSION },
      worker: { status: 'fresh', freshnessThresholdSeconds: 60 },
      authentication: { status: 'configured' },
      provisioning: { status: 'unconfigured' },
    });

    // Provisioning is configured when a Google account is signed in (Vitest's default session is).
    expect(await (await checkHealth(pool, env)).json()).toMatchObject({ provisioning: { status: 'configured' } });

    const badAuth = await checkHealth(pool, { NODE_ENV: 'test', SOLDECK_LOCAL_BIND_ADDRESS: '0.0.0.0' });
    expect(badAuth.status).toBe(503);
    expect(await badAuth.json()).toMatchObject({ authentication: { status: 'misconfigured' } });

    await pool.query('DELETE FROM soldeck_migrations WHERE version = 22');
    const gap = await checkHealth(pool, env);
    expect(gap.status).toBe(503);
    expect(await gap.json()).toMatchObject({ schema: { status: 'mismatch', actualVersion: DATABASE_SCHEMA_VERSION }, worker: { status: 'unknown' } });

    await pool.query('INSERT INTO soldeck_migrations (version) VALUES (22), ($1)', [DATABASE_SCHEMA_VERSION + 1]);
    const newer = await checkHealth(pool, env);
    expect(newer.status).toBe(503);
    expect(await newer.json()).toMatchObject({ schema: { actualVersion: DATABASE_SCHEMA_VERSION + 1 } });

    await pool.query('DROP TABLE soldeck_migrations');
    const missing = await checkHealth(pool, env);
    expect(missing.status).toBe(503);
    expect(await missing.json()).toMatchObject({ database: { status: 'up' }, schema: { actualVersion: 0 } });
  } finally {
    await close();
  }
  // The sign-in is kept in the database: while it is down, nobody is claimed to be signed out.
  const offline = await checkHealth(pool, env, async () => false);
  expect(offline.status).toBe(503);
  expect(await offline.json()).toEqual({
    status: 'not_ready',
    database: { status: 'down' },
    schema: { status: 'unknown', expectedVersion: DATABASE_SCHEMA_VERSION, actualVersion: null },
    worker: { status: 'unknown', freshnessThresholdSeconds: 60 },
    authentication: { status: 'configured' },
    provisioning: { status: 'unknown' },
  });
});
