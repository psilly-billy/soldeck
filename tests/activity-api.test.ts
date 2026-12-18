import { describe, expect, it } from 'vitest';
import { loadActivityPage, parseActivityQuery, queryActivity, type ActivityAuditSource } from '../apps/web/src/activity-api';
import * as activityRoute from '../apps/web/src/app/api/activity/route';
import {
  activityApiQuery, activityHref, activityRefOf, auditEntryLinks, buildActivityEvents, categoryAuditFilter,
  groupAuditEntries, parseActivityFilters, scopeHref, withWorkspaceEnvironment, type ActivityPage,
} from '../apps/web/src/lib/activity';
import { parseAuditLogFilter, type AuditLogEntry, type AuditLogFilter } from '../packages/core/src/audit-log';
import { entryMatchesFilter } from '../apps/web/src/lib/activity';

const CT = '11111111-1111-4111-8111-111111111111';
const CT2 = '22222222-2222-4222-8222-222222222222';
const ENV = '33333333-3333-4333-8333-333333333333';
const ENV2 = '44444444-4444-4444-8444-444444444444';

let nextId = 1;
function entry(action: string, outcome: string, details: Record<string, unknown> = {}, overrides: Partial<AuditLogEntry> = {}): AuditLogEntry {
  const id = nextId++;
  return {
    id: String(id),
    organizationId: 'org',
    applicationId: null,
    applicationName: null,
    environmentId: ENV,
    environmentName: 'production',
    cloudTargetId: CT,
    cloudTargetName: 'Alpha',
    cloudTargetProjectId: 'alpha-prod',
    actor: 'ada@example.com',
    action,
    outcome,
    details,
    occurredAt: new Date(Date.UTC(2026, 11, 1, 0, id)).toISOString(),
    ...overrides,
  };
}

/** In-memory stand-in for the audit explorer, applying the same filter semantics as the SQL. */
function fakeSource(all: AuditLogEntry[]): ActivityAuditSource & { calls: AuditLogFilter[] } {
  const calls: AuditLogFilter[] = [];
  return {
    calls,
    async query(raw) {
      const filter = parseAuditLogFilter(raw);
      calls.push(filter);
      const limit = filter.limit ?? 25;
      const matching = [...all]
        .sort((a, b) => Number(b.id) - Number(a.id))
        .filter(item => entryMatchesFilter(item, filter))
        .filter(item => !filter.cursor || Number(item.id) < Number(filter.cursor))
        .filter(item => !filter.detailRefs || filter.detailRefs.some(ref => ref.values.includes(String(item.details[ref.key]))));
      const page = matching.slice(0, limit);
      return { entries: page, nextCursor: matching.length > limit ? page[page.length - 1].id : null };
    },
  };
}

function seed() {
  nextId = 1;
  const opRequested = entry('operation_requested', 'awaiting_confirmation', { operationId: 'op-1', operationType: 'db_restore', resourceName: 'orders-db' });
  const iam = entry('iam_binding_grant', 'succeeded', { member: 'user:bob@example.com' });
  const depRequested = entry('deployment_requested', 'queued', { deploymentId: 'dep-1', commitSha: 'abcdef1234' }, { environmentId: ENV2, environmentName: 'staging', cloudTargetId: CT2, cloudTargetProjectId: 'beta-dev', cloudTargetName: 'Beta' });
  const opConfirmed = entry('operation_confirmed', 'queued', { operationId: 'op-1' });
  const scan = entry('cloud_audit_completed', 'succeeded', {});
  const depCompleted = entry('deployment_completed', 'succeeded', { deploymentId: 'dep-1', commitSha: 'abcdef1234' }, { environmentId: ENV2, environmentName: 'staging', cloudTargetId: CT2, cloudTargetProjectId: 'beta-dev', cloudTargetName: 'Beta' });
  const opCompleted = entry('operation_completed', 'succeeded', { operationId: 'op-1' });
  const plan = entry('structural_plan_requested', 'queued', { changeId: 'ch-1', resourceId: 'r-1', spec: { name: 'api' } });
  const applied = entry('structural_change_applied', 'succeeded', { changeId: 'ch-1', resourceId: 'r-1' });
  return [opRequested, iam, depRequested, opConfirmed, scan, depCompleted, opCompleted, plan, applied];
}

function getRequest(query = '') {
  return new Request(`http://localhost/api/activity${query ? `?${query}` : ''}`, { method: 'GET' });
}

describe('activity grouping', () => {
  it('finds the record an entry belongs to, strongest reference first', () => {
    expect(activityRefOf({ details: { operationId: 'op', changeId: 'ch' } })).toEqual({ key: 'operationId', kind: 'operation', value: 'op' });
    expect(activityRefOf({ details: { correlationId: 'c-1' } })).toEqual({ key: 'correlationId', kind: 'request', value: 'c-1' });
    expect(activityRefOf({ details: { name: 'x' } })).toBeNull();
  });

  it('merges entries of one record into one event that shows the latest state', () => {
    const entries = seed().reverse();
    const groups = groupAuditEntries(entries);
    expect(groups.map(group => group.length)).toEqual([2, 3, 2, 1, 1]);

    const events = buildActivityEvents(entries);
    expect(events.map(event => event.id)).toEqual(['change:ch-1', 'operation:op-1', 'deployment:dep-1', 'audit:5', 'audit:2']);
    const [change, operation, deployment, scan, iam] = events;

    expect(operation).toMatchObject({
      kind: 'operation', category: 'operations', title: 'Restore Database', subject: 'orders-db',
      outcome: 'succeeded', statusLabel: 'Succeeded', tone: 'success', operationId: 'op-1',
      href: `/projects/${CT}/environments/${ENV}`,
      resourceHref: `/projects/${CT}/environments/${ENV}?tab=activity&inspect=operation:op-1`,
      project: { cloudTargetId: CT, projectId: 'alpha-prod', name: 'Alpha' },
      environment: { id: ENV, name: 'production' },
    });
    expect(operation.entries.map(item => item.action)).toEqual(['operation_completed', 'operation_confirmed', 'operation_requested']);
    expect(operation.startedAt < operation.occurredAt).toBe(true);

    expect(deployment).toMatchObject({
      kind: 'deployment', category: 'deployments', title: 'Deploy @ abcdef1', deploymentId: 'dep-1',
      resourceHref: `/projects/${CT2}/environments/${ENV2}?tab=deployments&inspect=deployment:dep-1`,
    });
    expect(change).toMatchObject({ kind: 'change', category: 'infrastructure', title: 'Resource change', subject: 'api', changeId: 'ch-1' });
    expect(scan).toMatchObject({ kind: 'entry', category: 'billing', title: 'Run cost scan', resourceHref: `/projects/${CT}?tab=billing&env=${ENV}` });
    expect(iam).toMatchObject({
      category: 'access',
      title: 'Grant IAM role',
      resourceHref: `/projects/${CT}?tab=access&env=${ENV}`,
    });

    const apiEvent = buildActivityEvents([entry('gcp_api_enable', 'succeeded', { serviceName: 'run.googleapis.com' })])[0];
    expect(apiEvent.resourceHref).toBe(`/projects/${CT}?tab=apis&env=${ENV}`);

    const dbChange = buildActivityEvents([
      entry('structural_change_applied', 'succeeded', { changeId: 'ch-db', resourceId: 'db-123', resourceType: 'database', name: 'orders-db' }),
    ])[0];
    expect(dbChange.resourceHref).toBe('/databases/managed/db-123');
    expect(auditEntryLinks(dbChange.entries[0])).toContainEqual({ label: 'Resource: orders-db', href: '/databases/managed/db-123' });

    const extSecret = buildActivityEvents([
      entry('secret_version_added', 'succeeded', { resourceId: 'sec-9', resourceType: 'secret', ownership: 'external', secretName: 'jwt-key' }),
    ])[0];
    expect(extSecret.resourceHref).toBe(`/secrets/external/sec-9?env=${ENV}`);
  });

  it('keeps one event per entry in raw mode, still carrying the operation id', () => {
    const events = buildActivityEvents(seed().reverse(), { raw: true });
    expect(events).toHaveLength(9);
    const confirmed = events.find(event => event.action === 'operation_confirmed')!;
    expect(confirmed).toMatchObject({ kind: 'entry', id: 'audit:4', operationId: 'op-1', title: 'Confirm operation', statusLabel: 'Queued' });
    expect(confirmed.resourceHref).toBe(`/projects/${CT}/environments/${ENV}?tab=activity&inspect=operation:op-1`);
  });

  it('collapses Sync requested + Project synced pairs into one Sync project row, and keeps both in raw mode', async () => {
    const syncReq = entry('discovery_requested', 'queued', { discoveryId: 'disc-1', projectId: 'alpha-prod' }, {
      environmentId: null, environmentName: null, actor: 'ada@example.com',
    });
    const syncDone = entry('discovered', 'succeeded', { discoveryId: 'disc-1', projectId: 'alpha-prod', discoveredCount: 4 }, {
      environmentId: null, environmentName: null, actor: 'discovery worker',
    });
    const syncPending = entry('discovery_requested', 'queued', { discoveryId: 'disc-2', projectId: 'alpha-prod' }, {
      environmentId: null, environmentName: null, actor: 'ada@example.com',
    });

    const merged = buildActivityEvents([syncPending, syncDone, syncReq]);
    expect(merged).toHaveLength(2);
    expect(merged[0]).toMatchObject({ id: 'sync:disc-2', kind: 'sync', title: 'Sync project', outcome: 'queued', statusLabel: 'Queued' });
    expect(merged[1]).toMatchObject({ id: 'sync:disc-1', kind: 'sync', title: 'Sync project', outcome: 'succeeded', statusLabel: 'Succeeded', actor: 'ada@example.com' });
    expect(merged[1].entries).toHaveLength(2);

    // Raw mode keeps both entries separate.
    const raw = buildActivityEvents([syncDone, syncReq], { raw: true });
    expect(raw).toHaveLength(2);
    expect(raw.map(item => item.action)).toEqual(['discovered', 'discovery_requested']);

    // loadActivityPage also pairs discovery_requested + discovered even when filtered by action.
    const source = fakeSource([syncReq, syncDone]);
    const page = await loadActivityPage(source, parseActivityQuery(new URLSearchParams('action=discovery_requested')));
    expect(page.events).toHaveLength(1);
    expect(page.events[0]).toMatchObject({ id: 'sync:disc-1', title: 'Sync project', outcome: 'succeeded', statusLabel: 'Succeeded' });
    expect(page.events[0].entries).toHaveLength(2);
  });

  it('avoids dead environment links when an audit entry references a deleted environment (null environmentName)', () => {
    const deletedEnvOp = entry('operation_completed', 'succeeded', { operationId: 'op-del', operationType: 'db_start' }, {
      environmentId: ENV, environmentName: null,
    });
    const deletedEnvAccess = entry('iam_binding_grant', 'succeeded', { member: 'user:bob@example.com' }, {
      environmentId: ENV, environmentName: null,
    });
    const deletedLegacy = entry('deployment_completed', 'succeeded', { deploymentId: 'dep-del' }, {
      cloudTargetId: null, cloudTargetProjectId: null, cloudTargetName: null, environmentId: ENV, environmentName: null,
    });

    const [opEvent, accessEvent, legacyEvent] = buildActivityEvents([deletedEnvOp, deletedEnvAccess, deletedLegacy]);
    expect(opEvent.environment).toEqual({ id: ENV, name: null, deleted: true });
    expect(opEvent.href).toBe(`/projects/${CT}`);
    expect(opEvent.resourceHref).toBe(`/projects/${CT}?tab=activity&inspect=operation:op-del`);
    expect(accessEvent.href).toBe(`/projects/${CT}`);
    expect(accessEvent.resourceHref).toBe(`/projects/${CT}?tab=access`);
    expect(legacyEvent.href).toBeNull();
    expect(legacyEvent.resourceHref).toBeNull();

    expect(scopeHref(CT, ENV, { environmentDeleted: true })).toBe(`/projects/${CT}`);
    expect(scopeHref(null, ENV, { environmentDeleted: true })).toBeNull();

    // Detail sheet links never include the deleted environment URL.
    const links = auditEntryLinks(deletedEnvOp);
    expect(links.some(link => link.href.includes(`/environments/${ENV}`))).toBe(false);
    expect(links).toContainEqual({ label: 'Project: alpha-prod', href: `/projects/${CT}` });
    expect(auditEntryLinks(deletedLegacy)).toEqual([]);
  });

  it('keeps the current environment in project-scoped Open links via withWorkspaceEnvironment', () => {
    const billingEntry = entry('billing_refresh', 'succeeded', {}, { environmentId: null, environmentName: null });
    const apiEntry = entry('gcp_api_enable', 'succeeded', { serviceName: 'run.googleapis.com' }, { environmentId: null, environmentName: null });
    const [billingEvent, apiEvent] = buildActivityEvents([billingEntry, apiEntry]);
    expect(billingEvent.resourceHref).toBe(`/projects/${CT}?tab=billing`);
    expect(apiEvent.resourceHref).toBe(`/projects/${CT}?tab=apis`);

    expect(withWorkspaceEnvironment(billingEvent, CT, ENV2).resourceHref)
      .toBe(`/projects/${CT}?tab=billing&env=${ENV2}`);
    expect(withWorkspaceEnvironment(apiEvent, CT, ENV2).resourceHref)
      .toBe(`/projects/${CT}?tab=apis&env=${ENV2}`);
  });

  it('builds canonical detail links, falling back to the legacy environment URL', () => {
    const [withTarget] = seed();
    expect(auditEntryLinks(withTarget)).toEqual([
      { label: 'Project: alpha-prod', href: `/projects/${CT}` },
      { label: 'Environment: production', href: `/projects/${CT}/environments/${ENV}` },
      { label: 'Operation', href: `/projects/${CT}/environments/${ENV}?tab=activity&inspect=operation:op-1` },
    ]);
    const legacy = entry('deployment_completed', 'succeeded', { deploymentId: 'dep-x' }, { cloudTargetId: null, cloudTargetProjectId: null, cloudTargetName: null, environmentName: 'old' });
    expect(auditEntryLinks(legacy)).toEqual([
      { label: 'Environment: old', href: `/environments/${ENV}` },
      { label: 'Deployment', href: `/environments/${ENV}?tab=deployments&inspect=deployment:dep-x` },
    ]);
  });

  it('turns categories into audit filters, counting unknown actions as infrastructure', () => {
    expect(categoryAuditFilter('all')).toEqual({});
    expect(categoryAuditFilter('billing').actions).toContain('cloud_audit_completed');
    const infra = categoryAuditFilter('infrastructure');
    expect(infra.actions).toBeUndefined();
    expect(infra.excludeActions).toContain('operation_requested');
    expect(infra.excludeActions).not.toContain('structural_change_applied');
  });

  it('parses and writes the fixed /activity URL contract (accepting projectId and legacy cloudTargetId)', () => {
    const fromLegacy = parseActivityFilters(new URLSearchParams(
      `cloudTargetId=${CT}&environmentId=${ENV}&category=operations&outcome=failed&action=operation_failed&from=2026-12-01T10:00&to=2026-12-02T10:00&raw=1&operationId=op-9`,
    ));
    expect(fromLegacy).toEqual({
      cloudTargetId: CT, environmentId: ENV, category: 'operations', outcome: 'failed', action: 'operation_failed',
      from: '2026-12-01T10:00', to: '2026-12-02T10:00', raw: true, operationId: 'op-9',
    });
    const fromProjectId = parseActivityFilters(new URLSearchParams(`projectId=${CT2}&environmentId=${ENV2}`));
    expect(fromProjectId.cloudTargetId).toBe(CT2);
    expect(fromProjectId.environmentId).toBe(ENV2);
    expect(parseActivityFilters({ category: 'nope' }).category).toBe('all');
    expect(activityHref({ cloudTargetId: CT, environmentId: ENV })).toBe(`/activity?projectId=${CT}&environmentId=${ENV}`);
    expect(activityHref()).toBe('/activity');
    // JSON API keeps cloudTargetId.
    const api = new URLSearchParams(activityApiQuery(fromLegacy, { limit: 25, cursor: '9' }));
    expect(api.get('cloudTargetId')).toBe(CT);
    expect(api.get('from')).toBe(new Date('2026-12-01T10:00').toISOString());
    expect(api.get('raw')).toBe('1');
    expect(api.get('cursor')).toBe('9');
    expect(api.has('operationId')).toBe(false);
  });
});

describe('GET /api/activity', () => {
  it('merges records, filters by scope and category, and paginates without repeating events', async () => {
    const source = fakeSource(seed());
    const get = async () => source;

    const response = await queryActivity(getRequest('limit=2'), get);
    expect(response.status).toBe(200);
    const first = await response.json() as ActivityPage;
    expect(first.events.map(event => event.id)).toEqual(['change:ch-1', 'operation:op-1']);
    expect(first.events[1].operationId).toBe('op-1');
    expect(first.events[1].entries).toHaveLength(3);
    expect(first.nextCursor).toBe('7');

    const second = await (await queryActivity(getRequest(`limit=2&cursor=${first.nextCursor}`), get)).json() as ActivityPage;
    // op-1 entries older than the cursor are not shown again.
    expect(second.events.map(event => event.id)).toEqual(['deployment:dep-1', 'audit:5']);
    const third = await (await queryActivity(getRequest(`limit=2&cursor=${second.nextCursor}`), get)).json() as ActivityPage;
    expect(third.events.map(event => event.id)).toEqual(['audit:2']);
    expect(third.nextCursor).toBeNull();

    const scoped = await (await queryActivity(getRequest(`cloudTargetId=${CT2}`), get)).json() as ActivityPage;
    expect(scoped.events.map(event => event.id)).toEqual(['deployment:dep-1']);

    const operations = await (await queryActivity(getRequest('category=operations'), get)).json() as ActivityPage;
    expect(operations.events.map(event => event.id)).toEqual(['operation:op-1']);
    const infra = await (await queryActivity(getRequest('category=infrastructure'), get)).json() as ActivityPage;
    expect(infra.events.map(event => event.id)).toEqual(['change:ch-1']);

    // An outcome filter still shows the whole record with its latest state.
    const waiting = await (await queryActivity(getRequest('outcome=awaiting_confirmation'), get)).json() as ActivityPage;
    expect(waiting.events).toHaveLength(1);
    expect(waiting.events[0]).toMatchObject({ id: 'operation:op-1', outcome: 'succeeded' });

    // The legacy raw-action filter still works.
    const byAction = await (await queryActivity(getRequest('action=iam_binding_grant'), get)).json() as ActivityPage;
    expect(byAction.events.map(event => event.id)).toEqual(['audit:2']);
  });

  it('returns one event per audit entry with raw=1', async () => {
    const source = fakeSource(seed());
    const page = await (await queryActivity(getRequest('raw=1&limit=4'), async () => source)).json() as ActivityPage;
    expect(page.events.map(event => event.id)).toEqual(['audit:9', 'audit:8', 'audit:7', 'audit:6']);
    expect(page.nextCursor).toBe('6');
    expect(page.events[2].operationId).toBe('op-1');
  });

  it('rejects invalid filters with 400 and exposes GET only', async () => {
    const source = fakeSource(seed());
    const get = async () => source;
    expect((await queryActivity(getRequest('category=nope'), get)).status).toBe(400);
    expect((await queryActivity(getRequest('cloudTargetId=not-a-uuid'), get)).status).toBe(400);
    expect((await queryActivity(getRequest('limit=500'), get)).status).toBe(400);
    expect((await queryActivity(getRequest('cursor=abc'), get)).status).toBe(400);
    expect(Object.keys(activityRoute).filter(key => key !== 'dynamic')).toEqual(['GET']);
  });

  it('does not accept the explorer-only list filters from the query string', () => {
    const query = parseActivityQuery(new URLSearchParams('actions=job_run&detailRefs=x&category=billing'));
    expect(query.filter.actions).toContain('cloud_audit_completed');
    expect(query.filter.actions).not.toContain('job_run');
    expect(query.filter.detailRefs).toBeUndefined();
    expect(parseAuditLogFilter(new URLSearchParams('actions=job_run')).actions).toBeUndefined();
  });

  it('loads every entry of a record even when the page only saw part of it', async () => {
    const entries = seed();
    const source = fakeSource(entries);
    const page = await loadActivityPage(source, parseActivityQuery(new URLSearchParams('action=operation_requested')));
    expect(page.events).toHaveLength(1);
    expect(page.events[0].entries.map(item => item.action)).toEqual(['operation_completed', 'operation_confirmed', 'operation_requested']);
    expect(source.calls.some(call => call.detailRefs?.[0]?.key === 'operationId')).toBe(true);
  });

  it('omits internal application_* rows from merged Activity while keeping them in raw mode', async () => {
    const withApp = [
      entry('environment_created', 'succeeded', { name: 'default' }),
      entry('application_created', 'succeeded', { name: 'alpha-prod' }, { cloudTargetId: null, environmentId: null }),
    ];
    const merged = await loadActivityPage(fakeSource(withApp), parseActivityQuery(new URLSearchParams()));
    expect(merged.events.map(event => event.action)).toEqual(['environment_created']);
    const raw = await loadActivityPage(fakeSource(withApp), parseActivityQuery(new URLSearchParams('raw=1')));
    expect(raw.events.map(event => event.action)).toEqual(['application_created', 'environment_created']);
  });
});
