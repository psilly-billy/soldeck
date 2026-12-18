import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadActivityPage, parseActivityQuery } from '../apps/web/src/activity-api';
import { getAuditLogEntry } from '../apps/web/src/audit-log-api';
import { dedupeProjectOptions } from '../apps/web/src/components/activity/org-activity';
import { auditLogExplorer } from '../packages/db/src/audit-log';
import { applications, DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { createHarness } from './harness';
import { withoutDefaultEnvironment } from './project-registration-fixtures';

let harness: Awaited<ReturnType<typeof createHarness>>;
const explorer = () => auditLogExplorer(harness.pool, DEFAULT_ORGANIZATION_ID);

beforeAll(async () => {
  harness = await createHarness();
});

afterAll(async () => {
  await harness?.close();
});

describe('audit explorer filters used by Activity', () => {
  beforeAll(async () => {
    const insert = (action: string, outcome: string, details: object) => harness.pool.query(
      `INSERT INTO audit_log (organization_id, actor, action, outcome, details) VALUES ($1, 'tester', $2, $3, $4)`,
      [DEFAULT_ORGANIZATION_ID, action, outcome, details],
    );
    await insert('operation_requested', 'queued', { operationId: 'act-op-1', operationType: 'job_run', resourceName: 'migrate' });
    await insert('iam_binding_grant', 'succeeded', {});
    await insert('operation_completed', 'succeeded', { operationId: 'act-op-1' });
    await insert('custom_new_action', 'succeeded', { deploymentId: 'act-dep-1' });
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

describe('Activity project filter across a disconnect and reconnect', () => {
  let before: { id: string };
  let after: { id: string };
  let other: { id: string };
  const record = (cloudTargetId: string, operationId: string) => harness.pool.query(
    `INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
     VALUES ($1, $2, 'local operator', 'operation_requested', 'queued', $3)`,
    [DEFAULT_ORGANIZATION_ID, cloudTargetId, { operationId, operationType: 'job_run', resourceName: operationId }],
  );

  beforeAll(async () => {
    before = await harness.targets.register({ projectId: 'reconnect-activity', displayName: 'Reconnect', defaultRegion: 'us-central1' });
    other = await harness.targets.register({ projectId: 'other-activity', displayName: 'Other', defaultRegion: 'us-central1' });
    for (let index = 0; index < 3; index++) await record(before.id, `op-before-${index}`);
    await record(other.id, 'op-other');
    await harness.targets.disconnect(before.id);
    // Connecting the same GCP project again creates a new project record.
    after = await harness.targets.register({ projectId: 'reconnect-activity', displayName: 'Reconnect', defaultRegion: 'us-central1' });
    for (let index = 0; index < 3; index++) await record(after.id, `op-after-${index}`);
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

/**
 * Activity links whose page is gone come back flagged from the server (one lookup per page),
 * instead of as links that 404.
 */
describe('Activity links to pages that no longer exist', () => {
  let cloudTargetId = '';
  let environmentId = '';
  let liveServiceId = '';
  const removedServiceId = randomUUID();
  let lonelyTargetId = '';
  let keptTargetId = '';
  const missingDeploymentId = randomUUID();
  let removedJobId = '';

  const insert = (action: string, details: object, scope: { cloudTargetId?: string | null; environmentId?: string | null } = {}) =>
    harness.pool.query(
      `INSERT INTO audit_log (organization_id, cloud_target_id, environment_id, actor, action, outcome, details)
       VALUES ($1, $2, $3, 'tester', $4, 'succeeded', $5)`,
      [DEFAULT_ORGANIZATION_ID, scope.cloudTargetId ?? null, scope.environmentId ?? null, action, details],
    );

  beforeAll(async () => {
    const target = await harness.targets.register({ projectId: 'links-live', displayName: 'Links', defaultRegion: 'us-central1' });
    cloudTargetId = target.id;
    const apps = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
    const application = await apps.createApplication({ name: 'Links app' });
    const environment = await apps.createEnvironment(application.id, { name: 'links-env', protectionTier: 'standard', cloudTargetId });
    environmentId = environment.id;
    const { rows: [service] } = await harness.pool.query<{ id: string }>(
      `INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
       VALUES ($1, $2, 'service', 'web-live', '{}'::jsonb, '{}'::jsonb, 'healthy') RETURNING id`,
      [DEFAULT_ORGANIZATION_ID, environmentId],
    );
    liveServiceId = service.id;

    // A disconnected project with no Environment left: its page 404s.
    const lonely = await harness.targets.register({ projectId: 'links-gone', displayName: 'Gone', defaultRegion: 'us-central1' });
    lonelyTargetId = lonely.id;
    await withoutDefaultEnvironment(harness.pool, lonelyTargetId);
    // A disconnected project that still owns an Environment stays reachable read-only.
    const kept = await harness.targets.register({ projectId: 'links-kept', displayName: 'Kept', defaultRegion: 'us-central1' });
    keptTargetId = kept.id;
    await apps.createEnvironment(application.id, { name: 'kept-env', protectionTier: 'standard', cloudTargetId: keptTargetId });
    await harness.pool.query('UPDATE cloud_targets SET disconnected_at = now() WHERE id = ANY($1::uuid[])', [[lonelyTargetId, keptTargetId]]);

    await insert('managed_service_upsert', { resourceType: 'service', managedResourceId: liveServiceId, resourceName: 'web-live', origin: 'managed' },
      { cloudTargetId, environmentId });
    await insert('managed_service_upsert', { resourceType: 'service', managedResourceId: removedServiceId, resourceName: 'web-old', origin: 'managed' },
      { cloudTargetId, environmentId });
    // A removed Job keeps its row (healthy, nothing applied); its page 404s.
    const { rows: [job] } = await harness.pool.query<{ id: string }>(
      `INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, status)
       VALUES ($1, $2, 'job', 'old-job', '{}'::jsonb, 'healthy') RETURNING id`,
      [DEFAULT_ORGANIZATION_ID, environmentId],
    );
    removedJobId = job.id;
    await insert('managed_job_upsert', { resourceType: 'job', managedResourceId: removedJobId, resourceName: 'old-job', origin: 'managed' },
      { cloudTargetId, environmentId });
    await insert('gcp_api_enable', { serviceName: 'run.googleapis.com' }, { cloudTargetId: lonelyTargetId });
    await insert('gcp_api_enable', { serviceName: 'sql.googleapis.com' }, { cloudTargetId: keptTargetId });
    await insert('deployment_requested', { deploymentId: missingDeploymentId, managedResourceId: removedServiceId },
      { cloudTargetId, environmentId });
  });

  it('flags a removed resource and keeps the live one linked', async () => {
    const page = await loadActivityPage(explorer(), parseActivityQuery(new URLSearchParams('limit=50')));
    const live = page.events.find(event => event.subject === 'web-live');
    const removed = page.events.find(event => event.subject === 'web-old');
    expect(live?.resourceHref).toBe(`/services/managed/${liveServiceId}`);
    expect(live?.resourceRemoved).toBeUndefined();
    expect(removed).toMatchObject({ resourceHref: null, resourceRemoved: true });
    expect(removed?.removedTargets).toContain(`resource:service:managed:${removedServiceId}`);
    expect(page.events.find(event => event.subject === 'old-job')).toMatchObject({ resourceHref: null, resourceRemoved: true });
    // The environment is still there, so the scope link stays.
    expect(removed?.href).toBe(`/projects/${cloudTargetId}/environments/${environmentId}`);
  });

  it('flags a deleted Deployment and a disconnected project with nothing left', async () => {
    const page = await loadActivityPage(explorer(), parseActivityQuery(new URLSearchParams('limit=50')));
    const deployment = page.events.find(event => event.deploymentId === missingDeploymentId);
    expect(deployment).toMatchObject({ resourceHref: null, resourceRemoved: true });
    expect(deployment?.removedTargets).toEqual(expect.arrayContaining([
      `deployment:${missingDeploymentId}`, `resource:*:managed:${removedServiceId}`,
    ]));

    const lonely = page.events.find(event => event.project?.cloudTargetId === lonelyTargetId);
    expect(lonely).toMatchObject({ href: null, hrefRemoved: 'disconnected', resourceHref: null, resourceRemoved: true });

    const kept = page.events.find(event => event.project?.cloudTargetId === keptTargetId);
    expect(kept?.href).toBe(`/projects/${keptTargetId}`);
    expect(kept?.resourceHref).toBe(`/projects/${keptTargetId}?tab=apis`);
    expect(kept?.hrefRemoved).toBeUndefined();
  });

  it('flags raw entries and the single-entry API the inspector reads', async () => {
    const raw = await loadActivityPage(explorer(), parseActivityQuery(new URLSearchParams('raw=1&limit=50')));
    expect(raw.events.find(event => event.subject === 'web-old')).toMatchObject({ resourceHref: null, resourceRemoved: true });

    const { rows: [row] } = await harness.pool.query<{ id: string }>(
      `SELECT id::text FROM audit_log WHERE details->>'resourceName' = 'web-old'`,
    );
    const response = await getAuditLogEntry(row.id, async () => explorer());
    const body = await response.json() as { removedTargets?: string[] };
    expect(body.removedTargets).toContain(`resource:service:managed:${removedServiceId}`);
  });

  it('answers every target in one query', async () => {
    let queries = 0;
    const base = explorer();
    const counting = {
      ...base,
      findMissingLinkTargets: (targets: Parameters<typeof base.findMissingLinkTargets>[0]) => {
        queries++;
        return base.findMissingLinkTargets(targets);
      },
    };
    const page = await loadActivityPage(counting, parseActivityQuery(new URLSearchParams('limit=50')));
    expect(page.events.length).toBeGreaterThan(3);
    expect(queries).toBe(1);
  });
});
