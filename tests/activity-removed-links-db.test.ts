import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadActivityPage, parseActivityQuery } from '../apps/web/src/activity-api';
import { getAuditLogEntry } from '../apps/web/src/audit-log-api';
import { auditLogExplorer } from '../packages/db/src/audit-log';
import { applications, DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { createHarness } from './harness';
import { withoutDefaultEnvironment } from './project-registration-fixtures';

/**
 * Activity links whose page is gone come back flagged from the server (one lookup per page),
 * instead of as links that 404.
 */
describe('Activity links to pages that no longer exist', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  const explorer = () => auditLogExplorer(harness.pool, DEFAULT_ORGANIZATION_ID);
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
    harness = await createHarness();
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

  afterAll(async () => {
    await harness?.close();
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
