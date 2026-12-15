import { expect, test, vi } from 'vitest';
import { externalResources, runDiscoverySchedulerTick } from '../packages/db/src/index';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

test('claims once across ticks, skips active or unhealthy targets, and rolls back an enqueue failure', async () => {
  const harness = await createHarness();
  try {
    const register = (name: string) => harness.targets.register({
      projectId: 'drift-scheduler-' + name, displayName: name, defaultRegion: 'us-central1',
    });
    const [due, active, unhealthy, disconnected] = await Promise.all(['due', 'active', 'unhealthy', 'disconnected'].map(register));
    await harness.pool.query("UPDATE cloud_targets SET status = 'healthy' WHERE id <> $1", [unhealthy.id]);
    await harness.pool.query("UPDATE target_discovery_schedules SET enabled = true, next_run_at = now() - interval '1 minute'");
    await harness.targets.disconnect(disconnected.id);
    await externalResources(harness.pool, harness.boss, active.organizationId).requestDiscovery(active.id);

    const counts = await Promise.all([
      runDiscoverySchedulerTick(harness.pool, harness.boss), runDiscoverySchedulerTick(harness.pool, harness.boss),
    ]);
    expect(counts.reduce((sum, count) => sum + count, 0)).toBe(1);
    const { rows } = await harness.pool.query(`
      SELECT cloud_target_id, last_discovery_id, next_run_at > now() AS advanced
      FROM target_discovery_schedules WHERE last_discovery_id IS NOT NULL`);
    expect(rows).toEqual([{ cloud_target_id: due.id, last_discovery_id: expect.any(String), advanced: true }]);
    const { rows: audit } = await harness.pool.query("SELECT details FROM audit_log WHERE details->>'source' = 'scheduled'");
    expect(audit).toEqual([{ details: expect.objectContaining({ discoveryId: rows[0].last_discovery_id }) }]);

    await harness.boss.cancel('discover-external-resources', rows[0].last_discovery_id);
    await harness.pool.query("UPDATE target_discovery_schedules SET next_run_at = now() - interval '1 minute' WHERE cloud_target_id = $1", [due.id]);
    const send = vi.spyOn(harness.boss, 'send').mockRejectedValueOnce(new Error('enqueue failed'));
    try {
      await expect(runDiscoverySchedulerTick(harness.pool, harness.boss)).rejects.toThrow('enqueue failed');
    } finally {
      send.mockRestore();
    }
    await expect(harness.pool.query(`SELECT last_discovery_id, next_run_at <= now() AS still_due
      FROM target_discovery_schedules WHERE cloud_target_id = $1`, [due.id])).resolves.toMatchObject({
      rows: [{ last_discovery_id: rows[0].last_discovery_id, still_due: true }],
    });
    await expect(harness.pool.query('SELECT inventory_status FROM discovery_snapshots WHERE discovery_id = $1',
      [rows[0].last_discovery_id])).resolves.toMatchObject({ rows: [{ inventory_status: 'failed' }] });
    await expect(harness.pool.query('SELECT discovery_id FROM discovery_runs WHERE cloud_target_id = $1',
      [due.id])).resolves.toMatchObject({ rows: [{ discovery_id: rows[0].last_discovery_id }] });
  } finally {
    await harness.close();
  }
});

test('a paused schedule never runs, says when it was paused, and a check-triggered sync is not called scheduled', async () => {
  const { driftReview } = await import('../packages/db/src/drift-review');
  const { auditLogExplorer } = await import('../packages/db/src/audit-log');
  const { loadActivityPage, parseActivityQuery } = await import('../apps/web/src/activity-api');
  const { startedByLabel } = await import('../packages/core/src/started-by');
  const harness = await createHarness();
  try {
    const target = await harness.targets.register({ projectId: 'drift-scheduler-paused', displayName: 'paused', defaultRegion: 'us-central1' });
    await harness.pool.query("UPDATE cloud_targets SET status = 'healthy' WHERE id = $1", [target.id]);
    const schedules = driftReview(harness.pool, { organizationId: target.organizationId, actor: 'ada@example.com' });
    await schedules.updateSchedule(target.id, { enabled: true });
    const paused = await schedules.updateSchedule(target.id, { enabled: false });
    expect(paused).toMatchObject({ enabled: false, nextRunAt: null, pausedBy: 'ada@example.com' });
    expect(paused.pausedAt).toEqual(expect.any(String));
    expect(await schedules.readSchedule(target.id)).toMatchObject({ enabled: false, pausedAt: paused.pausedAt, pausedBy: 'ada@example.com' });
    expect((await schedules.updateSchedule(target.id, { enabled: true })).pausedAt).toBeNull();
    await schedules.updateSchedule(target.id, { enabled: false });

    // Even if a stale due time were left behind, a paused schedule is not picked up.
    await harness.pool.query("UPDATE target_discovery_schedules SET next_run_at = now() - interval '1 minute' WHERE cloud_target_id = $1", [target.id]);
    expect(await runDiscoverySchedulerTick(harness.pool, harness.boss)).toBe(0);

    // The sync a healthy connection check queues is recorded as started by Soldeck, not by the schedule.
    harness.fake.setVerification(target, { status: 'healthy', diagnostics: [] });
    await harness.startWorker();
    await harness.targets.verify(target.id);
    await expect.poll(async () => (await harness.pool.query(
      "SELECT 1 FROM audit_log WHERE action = 'discovery_requested' AND cloud_target_id = $1", [target.id])).rowCount, { timeout: WAIT_TIME_MS }).toBe(1);
    const page = await loadActivityPage(auditLogExplorer(harness.pool, target.organizationId), parseActivityQuery(new URLSearchParams('category=sync')));
    const sync = page.events.find(event => event.kind === 'sync');
    expect(sync?.startedBy?.kind).toBe('system');
    expect(startedByLabel(sync?.startedBy)).not.toBe('Scheduled sync');
  } finally {
    await harness.close();
  }
});
