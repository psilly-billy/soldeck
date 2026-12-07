import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createDatabase, DEFAULT_ORGANIZATION_ID, pruneWorkerHeartbeats, renewWorkerHeartbeat,
  startWorkerHeartbeat, stopWorkerHeartbeat,
} from '@soldeck/db';

export async function startHeartbeat(connectionString: string, provisioningConfigured = false) {
  const pool = createDatabase(connectionString, {
    max: 1, connectionTimeoutMillis: 3000, statement_timeout: 3000, query_timeout: 4000,
  });
  const workerId = randomUUID();
  const organizationId = DEFAULT_ORGANIZATION_ID;
  try {
    await startWorkerHeartbeat(pool, organizationId, workerId, provisioningConfigured);
  } catch (error) {
    try {
      await stopWorkerHeartbeat(pool, organizationId, workerId);
    } finally {
      await pool.end();
    }
    throw error;
  }

  const stop = new AbortController();
  const loop = (async () => {
    let pruneIn = 1;
    while (!stop.signal.aborted) {
      await delay(15_000, undefined, { signal: stop.signal }).catch(error => {
        if (!stop.signal.aborted) throw error;
      });
      if (stop.signal.aborted) break;
      try {
        const renewed = await renewWorkerHeartbeat(pool, organizationId, workerId);
        if (!renewed.rowCount) await startWorkerHeartbeat(pool, organizationId, workerId, provisioningConfigured);
        if (--pruneIn <= 0) {
          await pruneWorkerHeartbeats(pool, organizationId);
          pruneIn = 240;
        }
      } catch {
        console.error('Worker heartbeat could not be updated.');
      }
    }
  })();

  return async () => {
    stop.abort();
    try {
      await loop;
      await stopWorkerHeartbeat(pool, organizationId, workerId);
    } finally {
      await pool.end();
    }
  };
}
