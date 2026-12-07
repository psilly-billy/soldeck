import type { Pool } from 'pg';
import type { PgBoss } from 'pg-boss';
import { backgroundHiddenTargets, backgroundWorkAllowed } from './background-work';
import { appendDiscoveryAudit, discoveryTransaction, enqueueDiscoveryRun, reconcileExhaustedDiscoveryJobs } from './external-resources';

export async function runDiscoverySchedulerTick(pool: Pool, boss: PgBoss, signal?: AbortSignal): Promise<number> {
  // Signed out: no scan is queued and no waiting scan is given up on.
  if (!(await backgroundWorkAllowed(boss))) return 0;
  await reconcileExhaustedDiscoveryJobs(pool, boss, signal);
  signal?.throwIfAborted();
  // Projects the signed-in account cannot reach are not synced: their schedule stays due.
  const hidden = await backgroundHiddenTargets(boss);

  return discoveryTransaction(pool, async client => {
    const { rows } = await client.query<{ organization_id: string; cloud_target_id: string }>(`
      SELECT s.organization_id, s.cloud_target_id
      FROM target_discovery_schedules s JOIN cloud_targets t ON (t.organization_id, t.id) = (s.organization_id, s.cloud_target_id)
      WHERE s.enabled AND s.next_run_at <= now() AND t.disconnected_at IS NULL AND t.status = 'healthy'
        AND NOT (t.id = ANY($1::uuid[]))
        AND NOT EXISTS (
          SELECT 1 FROM discovery_runs r WHERE (r.organization_id, r.cloud_target_id) = (s.organization_id, s.cloud_target_id)
            AND r.inventory->>'status' IN ('queued', 'running')
        )
      ORDER BY s.next_run_at, s.organization_id, s.cloud_target_id
      LIMIT 10 FOR UPDATE OF s SKIP LOCKED`, [hidden]);

    let enqueued = 0;
    for (const { organization_id, cloud_target_id } of rows) {
      signal?.throwIfAborted();
      const keys = [organization_id, cloud_target_id];
      const { rows: [target] } = await client.query<{ project_id: string }>(`
        SELECT project_id FROM cloud_targets WHERE (organization_id, id) = ($1, $2)
          AND disconnected_at IS NULL AND status = 'healthy' FOR UPDATE SKIP LOCKED`, keys);
      if (!target) continue;
      const active = await client.query(`
        SELECT 1 FROM discovery_runs WHERE (organization_id, cloud_target_id) = ($1, $2)
          AND inventory->>'status' IN ('queued', 'running') LIMIT 1`, keys);
      if (active.rowCount) continue;
      const discoveryId = await enqueueDiscoveryRun(client, boss, organization_id, cloud_target_id);
      await appendDiscoveryAudit(client, organization_id, cloud_target_id, 'discovery scheduler',
        'discovery_requested', 'queued', { discoveryId, projectId: target.project_id, source: 'scheduled' });
      await client.query(`
        UPDATE target_discovery_schedules SET last_discovery_id = $3, last_enqueued_at = now(),
          next_run_at = now() + make_interval(mins => interval_minutes), updated_at = clock_timestamp(), updated_by = 'system'
        WHERE (organization_id, cloud_target_id) = ($1, $2)`, [...keys, discoveryId]);
      enqueued++;
    }
    return enqueued;
  });
}
