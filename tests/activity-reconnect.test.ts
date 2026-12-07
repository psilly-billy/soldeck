import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadActivityPage, parseActivityQuery } from '../apps/web/src/activity-api';
import { dedupeProjectOptions } from '../apps/web/src/components/activity/org-activity';
import { auditLogExplorer } from '../packages/db/src/audit-log';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { createHarness } from './harness';

describe('Activity project filter across a disconnect and reconnect', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  let before: { id: string };
  let after: { id: string };
  let other: { id: string };
  const explorer = () => auditLogExplorer(harness.pool, DEFAULT_ORGANIZATION_ID);
  const record = (cloudTargetId: string, operationId: string) => harness.pool.query(
    `INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
     VALUES ($1, $2, 'local operator', 'operation_requested', 'queued', $3)`,
    [DEFAULT_ORGANIZATION_ID, cloudTargetId, { operationId, operationType: 'job_run', resourceName: operationId }],
  );

  beforeAll(async () => {
    harness = await createHarness();
    before = await harness.targets.register({ projectId: 'reconnect-activity', displayName: 'Reconnect', defaultRegion: 'us-central1' });
    other = await harness.targets.register({ projectId: 'other-activity', displayName: 'Other', defaultRegion: 'us-central1' });
    for (let index = 0; index < 3; index++) await record(before.id, `op-before-${index}`);
    await record(other.id, 'op-other');
    await harness.targets.disconnect(before.id);
    // Connecting the same GCP project again creates a new project record.
    after = await harness.targets.register({ projectId: 'reconnect-activity', displayName: 'Reconnect', defaultRegion: 'us-central1' });
    for (let index = 0; index < 3; index++) await record(after.id, `op-after-${index}`);
  });

  afterAll(async () => {
    await harness?.close();
  });

  it('a new record was created for the reconnected project', () => {
    expect(after.id).not.toBe(before.id);
  });

  it('shows entries from before and after the reconnect, and nothing from other projects', async () => {
    for (const id of [after.id, before.id]) {
      const page = await loadActivityPage(explorer(), parseActivityQuery(new URLSearchParams(`cloudTargetId=${id}&category=operations&limit=50`)));
      const operations = page.events.map(event => event.operationId).filter(Boolean).sort();
      expect(operations).toEqual(['op-after-0', 'op-after-1', 'op-after-2', 'op-before-0', 'op-before-1', 'op-before-2']);
    }
    const raw = await explorer().query({ cloudTargetId: after.id, limit: 100 });
    expect(raw.entries.some(entry => entry.cloudTargetId === before.id && entry.action === 'disconnected')).toBe(true);
    expect(raw.entries.some(entry => entry.cloudTargetId === other.id)).toBe(false);
  });

  it('pages through the whole history once', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const params = new URLSearchParams(`cloudTargetId=${after.id}&category=operations&limit=2`);
      if (cursor) params.set('cursor', cursor);
      const result = await loadActivityPage(explorer(), parseActivityQuery(params));
      seen.push(...result.events.map(event => event.id));
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toHaveLength(6);
    expect(new Set(seen).size).toBe(6);
  });

  it('offers the project once in the filter, as its current record', async () => {
    const options = await explorer().listFilterOptions();
    const projects = dedupeProjectOptions(options.cloudTargets).filter(target => target.projectId === 'reconnect-activity');
    expect(projects).toHaveLength(1);
    expect(projects[0].id).toBe(after.id);
  });
});
