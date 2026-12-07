import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadActivityPage, parseActivityQuery } from '../apps/web/src/activity-api';
import { auditLogExplorer } from '../packages/db/src/audit-log';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { createHarness } from './harness';

describe('audit explorer filters used by Activity', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  const explorer = () => auditLogExplorer(harness.pool, DEFAULT_ORGANIZATION_ID);

  beforeAll(async () => {
    harness = await createHarness();
    const insert = (action: string, outcome: string, details: object) => harness.pool.query(
      `INSERT INTO audit_log (organization_id, actor, action, outcome, details) VALUES ($1, 'tester', $2, $3, $4)`,
      [DEFAULT_ORGANIZATION_ID, action, outcome, details],
    );
    await insert('operation_requested', 'queued', { operationId: 'act-op-1', operationType: 'job_run', resourceName: 'migrate' });
    await insert('iam_binding_grant', 'succeeded', {});
    await insert('operation_completed', 'succeeded', { operationId: 'act-op-1' });
    await insert('custom_new_action', 'succeeded', { deploymentId: 'act-dep-1' });
  });

  afterAll(async () => {
    await harness?.close();
  });

  it('filters by action lists and detail references without touching the query-string contract', async () => {
    const byActions = await explorer().query({ actions: ['iam_binding_grant', 'custom_new_action'], limit: 10 });
    expect(byActions.entries.map(entry => entry.action)).toEqual(['custom_new_action', 'iam_binding_grant']);

    const none = await explorer().query({ actions: [], limit: 10 });
    expect(none.entries).toEqual([]);

    const excluded = await explorer().query({ excludeActions: ['iam_binding_grant'], limit: 100 });
    expect(excluded.entries.some(entry => entry.action === 'iam_binding_grant')).toBe(false);
    expect(excluded.entries.some(entry => entry.action === 'custom_new_action')).toBe(true);

    const refs = await explorer().query({
      detailRefs: [{ key: 'operationId', values: ['act-op-1'] }, { key: 'deploymentId', values: ['act-dep-1'] }],
      limit: 10,
    });
    expect(refs.entries.map(entry => entry.action)).toEqual(['custom_new_action', 'operation_completed', 'operation_requested']);

    // Query parameters cannot reach the list filters.
    const fromParams = await explorer().query(new URLSearchParams('actions=iam_binding_grant&limit=100'));
    expect(fromParams.entries.some(entry => entry.action !== 'iam_binding_grant')).toBe(true);
  });

  it('merges a stored Operation into one Activity event', async () => {
    const page = await loadActivityPage(explorer(), parseActivityQuery(new URLSearchParams('category=operations')));
    const operation = page.events.find(event => event.operationId === 'act-op-1');
    expect(operation).toMatchObject({ id: 'operation:act-op-1', title: 'Run Job', subject: 'migrate', outcome: 'succeeded' });
    expect(operation?.entries).toHaveLength(2);

    const infra = await loadActivityPage(explorer(), parseActivityQuery(new URLSearchParams('category=infrastructure&limit=100')));
    expect(infra.events.some(event => event.action === 'custom_new_action')).toBe(true);
    expect(infra.events.some(event => event.operationId === 'act-op-1')).toBe(false);
  });
});
