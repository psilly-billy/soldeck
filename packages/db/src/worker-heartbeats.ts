import type { Pool } from 'pg';
import { DATABASE_SCHEMA_VERSION } from './schema-version';

export const WORKER_FRESHNESS_THRESHOLD_SECONDS = 60;

export function startWorkerHeartbeat(pool: Pool, organizationId: string, workerId: string, provisioningConfigured = false) {
  return pool.query(`
    INSERT INTO worker_heartbeats (organization_id, worker_id, schema_version, provisioning_configured)
    VALUES ($1, $2, $3, $4)
  `, [organizationId, workerId, DATABASE_SCHEMA_VERSION, provisioningConfigured]);
}

export function renewWorkerHeartbeat(pool: Pool, organizationId: string, workerId: string) {
  return pool.query(`
    UPDATE worker_heartbeats SET last_seen_at = clock_timestamp()
    WHERE organization_id = $1 AND worker_id = $2 AND stopped_at IS NULL
  `, [organizationId, workerId]);
}

export function stopWorkerHeartbeat(pool: Pool, organizationId: string, workerId: string) {
  return pool.query(`
    UPDATE worker_heartbeats SET stopped_at = clock_timestamp()
    WHERE organization_id = $1 AND worker_id = $2 AND stopped_at IS NULL
  `, [organizationId, workerId]);
}

export function pruneWorkerHeartbeats(pool: Pool, organizationId: string) {
  return pool.query(`
    DELETE FROM worker_heartbeats
    WHERE organization_id = $1
      AND COALESCE(stopped_at, last_seen_at) < clock_timestamp() - interval '7 days'
  `, [organizationId]);
}

export async function workerHeartbeatDetails(pool: Pool, organizationId: string, workerId?: string) {
  const { rows } = await pool.query<{ fresh: boolean; present: boolean; provisioningConfigured: boolean }>(`
    WITH as_of AS MATERIALIZED (SELECT clock_timestamp() AS now)
    SELECT EXISTS (
      SELECT 1 FROM worker_heartbeats CROSS JOIN as_of
      WHERE organization_id = $1 AND schema_version = $2 AND stopped_at IS NULL
        AND last_seen_at BETWEEN as_of.now - $3::integer * interval '1 second' AND as_of.now
        ${workerId === undefined ? '' : 'AND worker_id = $4'}
    ) AS fresh, EXISTS (
      SELECT 1 FROM worker_heartbeats WHERE organization_id = $1
        ${workerId === undefined ? '' : 'AND worker_id = $4'}
    ) AS present, EXISTS (
      SELECT 1 FROM worker_heartbeats CROSS JOIN as_of
      WHERE organization_id = $1 AND schema_version = $2 AND stopped_at IS NULL AND provisioning_configured
        AND last_seen_at BETWEEN as_of.now - $3::integer * interval '1 second' AND as_of.now
        ${workerId === undefined ? '' : 'AND worker_id = $4'}
    ) AS "provisioningConfigured"
  `, [organizationId, DATABASE_SCHEMA_VERSION, WORKER_FRESHNESS_THRESHOLD_SECONDS,
    ...(workerId === undefined ? [] : [workerId])]);
  return {
    status: rows[0].fresh ? 'fresh' : rows[0].present ? 'stale' : 'missing',
    provisioningConfigured: rows[0].provisioningConfigured === true,
  } as const;
}

export async function workerHeartbeatStatus(pool: Pool, organizationId: string, workerId?: string) {
  return (await workerHeartbeatDetails(pool, organizationId, workerId)).status;
}
