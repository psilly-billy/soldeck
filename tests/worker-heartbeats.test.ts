import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import {
  DATABASE_SCHEMA_VERSION, DEFAULT_ORGANIZATION_ID, workerHeartbeatStatus, pruneWorkerHeartbeats,
  renewWorkerHeartbeat, startWorkerHeartbeat, stopWorkerHeartbeat,
} from '../packages/db/src';
import { createHarness } from './harness';

test('heartbeats use DB time and require matching organization, worker, schema and freshness', async () => {
  const { pool, close } = await createHarness();
  const organization = DEFAULT_ORGANIZATION_ID;
  const workerId = randomUUID();
  try {
    expect(await workerHeartbeatStatus(pool, organization)).toBe('missing');
    await startWorkerHeartbeat(pool, organization, workerId);
    expect(await workerHeartbeatStatus(pool, organization, workerId)).toBe('fresh');
    expect(await workerHeartbeatStatus(pool, organization, randomUUID())).toBe('missing');
    expect(await workerHeartbeatStatus(pool, randomUUID())).toBe('missing');
    await pool.query("UPDATE worker_heartbeats SET last_seen_at = clock_timestamp() + interval '1 minute'");
    expect(await workerHeartbeatStatus(pool, organization)).toBe('stale');
    await pool.query("UPDATE worker_heartbeats SET last_seen_at = clock_timestamp() - interval '61 seconds'");
    expect(await workerHeartbeatStatus(pool, organization)).toBe('stale');
    await renewWorkerHeartbeat(pool, organization, workerId);
    expect(await workerHeartbeatStatus(pool, organization)).toBe('fresh');
    await pool.query('UPDATE worker_heartbeats SET schema_version = 34');
    expect(await workerHeartbeatStatus(pool, organization)).toBe('stale');
    await pool.query('UPDATE worker_heartbeats SET schema_version = $1', [DATABASE_SCHEMA_VERSION]);
    await stopWorkerHeartbeat(pool, organization, workerId);
    expect(await workerHeartbeatStatus(pool, organization)).toBe('stale');
    expect((await renewWorkerHeartbeat(pool, organization, workerId)).rowCount).toBe(0);
    expect((await pruneWorkerHeartbeats(pool, organization)).rowCount).toBe(0);
    await pool.query("UPDATE worker_heartbeats SET stopped_at = clock_timestamp() - interval '8 days'");
    const expiredId = randomUUID();
    await startWorkerHeartbeat(pool, organization, expiredId);
    await pool.query("UPDATE worker_heartbeats SET last_seen_at = clock_timestamp() - interval '8 days' WHERE worker_id = $1", [expiredId]);
    expect((await pruneWorkerHeartbeats(pool, organization)).rowCount).toBe(2);
  } finally {
    await close();
  }
}, 30_000);
