/**
 * One status model (lib/status.ts): the closed vocabulary, every source mapper, and a source scan
 * proving each surface that shows a resource or deployment status goes through the shared module.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ExternalResource, ManagedResource } from '../packages/core/src';
import {
  architectureNodeHasStatus, makeStatus, SECRET_NEEDS_VALUE_EXPLANATION, STATUS_DEFINITIONS, statusFromArchitectureNode,
  statusFromAuditItem, statusFromBucket, statusFromCloudRunConditions, statusFromCloudSqlState, statusFromCloudTarget,
  statusFromDeployment, statusFromDiscoveryStaleness, statusFromExternalResource, statusFromJobRun,
  statusFromSecretPresence, statusFromStructuralResource, type ResourceStatus, type StatusState,
} from '../apps/web/src/lib/status';
import { splitResourcesByEnvironment } from '../apps/web/src/components/workspace/model';

const state = (status: ResourceStatus) => status.state;

describe('closed status vocabulary', () => {
  it('has exactly fifteen states, each with one label, one tone and one explanation', () => {
    expect(Object.values(STATUS_DEFINITIONS).map(def => [def.state, def.label, def.tone])).toEqual([
      ['healthy', 'Healthy', 'success'],
      ['live', 'Live', 'success'],
      ['updating', 'Updating', 'progress'],
      ['creating', 'Creating', 'progress'],
      ['staged', 'Staged · not serving', 'info'],
      ['needs_attention', 'Needs attention', 'warning'],
      ['needs_value', 'Needs value', 'info'],
      ['failed', 'Failed', 'danger'],
      ['stopped', 'Stopped', 'neutral'],
      ['not_deployed', 'Not deployed', 'neutral'],
      ['superseded', 'Superseded', 'neutral'],
      ['rolled_back', 'Rolled back', 'neutral'],
      ['cancelled', 'Cancelled', 'neutral'],
      ['removed', 'Removed', 'neutral'],
      ['unknown', 'Not checked', 'neutral'],
    ]);
    for (const [key, def] of Object.entries(STATUS_DEFINITIONS)) {
      expect(def.state).toBe(key);
      expect(def.explanation.length).toBeGreaterThan(10);
    }
    expect(new Set(Object.values(STATUS_DEFINITIONS).map(def => def.label)).size).toBe(15);
    // Needs value has its own tone, distinct from Needs attention, and its own explanation.
    expect(STATUS_DEFINITIONS.needs_value.tone).not.toBe(STATUS_DEFINITIONS.needs_attention.tone);
    expect(STATUS_DEFINITIONS.needs_value.explanation).not.toBe(STATUS_DEFINITIONS.needs_attention.explanation);
  });

  it('makeStatus always uses the closed label and tone, and only varies the explanation', () => {
    for (const key of Object.keys(STATUS_DEFINITIONS) as StatusState[]) {
      const def = STATUS_DEFINITIONS[key];
      expect(makeStatus(key)).toEqual(def);
      expect(makeStatus(key, '  Specific reason.  ')).toEqual({ ...def, explanation: 'Specific reason.' });
      expect(makeStatus(key, '   ').explanation).toBe(def.explanation);
    }
  });
});

/** Every mapper must return one of the canonical label/tone pairs. */
function expectCanonical(status: ResourceStatus) {
  const def = STATUS_DEFINITIONS[status.state];
  expect(def).toBeTruthy();
  expect(status.label).toBe(def.label);
  expect(status.tone).toBe(def.tone);
  expect(status.explanation.trim()).not.toBe('');
}

describe('statusFromCloudRunConditions', () => {
  const ready = (conditionState: string, extra: Partial<{ reason: string; message: string }> = {}) =>
    ({ conditions: [{ type: 'Ready', state: conditionState, ...extra }] });

  it.each([
    ['CONDITION_SUCCEEDED', 'healthy'], ['TRUE', 'healthy'], ['READY', 'healthy'], ['SUCCEEDED', 'healthy'],
    ['CONDITION_FAILED', 'failed'], ['FAILED', 'failed'], ['FALSE', 'failed'],
    ['CONDITION_RECONCILING', 'updating'], ['RECONCILING', 'updating'], ['CONDITION_PENDING', 'updating'], ['PENDING', 'updating'],
    ['CONDITION_UNKNOWN', 'unknown'], ['UNKNOWN', 'unknown'],
  ])('maps the Ready condition %s to %s', (conditionState, expected) => {
    const status = statusFromCloudRunConditions(ready(conditionState));
    expectCanonical(status);
    expect(state(status)).toBe(expected);
  });

  it('puts the Cloud Run reason in the explanation of a failed Ready condition', () => {
    expect(statusFromCloudRunConditions(ready('CONDITION_FAILED', { message: 'Image not found' })).explanation)
      .toBe('Cloud Run reports not ready: Image not found');
  });

  it('prefers not provisioned, then reconciling, over conditions', () => {
    expect(state(statusFromCloudRunConditions({ ...ready('CONDITION_SUCCEEDED'), provisioned: false }))).toBe('not_deployed');
    expect(state(statusFromCloudRunConditions({ ...ready('CONDITION_SUCCEEDED'), reconciling: true }))).toBe('updating');
  });

  it('fails on any failed non-Ready condition, then falls back to the stored status, then Not checked', () => {
    expect(statusFromCloudRunConditions({ conditions: [{ type: 'RoutesReady', state: 'CONDITION_FAILED', reason: 'Quota' }] }))
      .toMatchObject({ state: 'failed', explanation: 'Condition RoutesReady failed: Quota' });
    expect(state(statusFromCloudRunConditions({ conditions: [], fallbackStatus: 'healthy' }))).toBe('healthy');
    expect(state(statusFromCloudRunConditions({ conditions: [], fallbackStatus: 'failed' }))).toBe('failed');
    expect(state(statusFromCloudRunConditions({}))).toBe('unknown');
  });
});

describe('statusFromDeployment', () => {
  it.each([
    ['queued', 'updating'], ['building', 'updating'], ['migrating', 'updating'], ['rolling_out', 'updating'],
    ['failed', 'failed'], ['rolled_back', 'rolled_back'], ['succeeded', 'healthy'], ['mystery', 'unknown'],
  ])('maps %s to %s', (raw, expected) => {
    const status = statusFromDeployment({ status: raw as never });
    expectCanonical(status);
    expect(state(status)).toBe(expected);
  });

  it('labels history honestly: Removed beats Staged beats Superseded beats Live', () => {
    const live = { status: 'succeeded' as const };
    const staged = { status: 'succeeded' as const, mode: 'candidate' as const, rolloutOutcome: 'staged' as const };
    expect(state(statusFromDeployment(live, { resourceExists: false, superseded: true }))).toBe('removed');
    // A never-promoted staged deployment under a newer live one is Superseded (M9), not Staged.
    expect(state(statusFromDeployment(staged, { superseded: true }))).toBe('superseded');
    expect(statusFromDeployment(staged).explanation).toMatch(/Staged at 0% traffic/);
    expect(state(statusFromDeployment(live, { superseded: true }))).toBe('superseded');
    // Job and older Deployments record no rollout outcome and keep Healthy.
    expect(state(statusFromDeployment(live))).toBe('healthy');
    // A Service Deployment that took traffic when it rolled out is Live.
    expect(statusFromDeployment({ status: 'succeeded', mode: 'automatic', rolloutOutcome: 'promoted' }))
      .toMatchObject({ state: 'live', label: 'Live', tone: 'success' });
    // A rolled-back deployment reads Rolled back, never Superseded (kept for replacement by a newer deploy).
    expect(statusFromDeployment({ status: 'rolled_back' }, { superseded: true })).toMatchObject({ state: 'rolled_back', label: 'Rolled back' });
    // A protected-environment deploy that stayed at 0% is staged (informational, not a warning): promote it.
    expect(statusFromDeployment({ status: 'succeeded', mode: 'candidate', rolloutOutcome: 'staged' }))
      .toMatchObject({ state: 'staged', label: 'Staged · not serving', tone: 'info', explanation: 'Staged at 0% traffic. Promote it to serve live traffic.' });
    // Once its revision serves traffic (it was promoted) it is Live, unless a newer live deployment replaced it.
    expect(statusFromDeployment(staged, { serving: true })).toMatchObject({ state: 'live', label: 'Live' });
    expect(statusFromDeployment(staged, { serving: true }).explanation).toMatch(/Promoted after staging/);
    expect(state(statusFromDeployment(staged, { serving: true, superseded: true }))).toBe('superseded');
    expect(state(statusFromDeployment(staged, { serving: true, resourceExists: false }))).toBe('removed');
    // Failures keep Failed even when the resource was removed.
    expect(state(statusFromDeployment({ status: 'failed' }, { resourceExists: false }))).toBe('failed');
  });
});

describe('statusFromCloudSqlState', () => {
  it.each([
    ['RUNNABLE', 'ALWAYS', 'healthy'], ['RUNNABLE', 'NEVER', 'stopped'], ['STOPPED', undefined, 'stopped'],
    ['TERMINATED', undefined, 'stopped'], ['PENDING_CREATE', undefined, 'updating'], ['PENDING_DELETE', undefined, 'updating'],
    ['MAINTENANCE', undefined, 'updating'], ['FAILED', undefined, 'failed'], ['SUSPENDED', undefined, 'needs_attention'],
    ['UNKNOWN_STATE', undefined, 'unknown'], ['SQL_INSTANCE_STATE_UNSPECIFIED', undefined, 'unknown'],
    [undefined, undefined, 'unknown'], ['SOMETHING_NEW', undefined, 'unknown'],
  ])('maps state %s with activation policy %s to %s', (sqlState, policy, expected) => {
    const status = statusFromCloudSqlState({ state: sqlState, activationPolicy: policy });
    expectCanonical(status);
    expect(state(status)).toBe(expected);
  });

  it('lets an in-flight lifecycle Operation win, and asks for attention while it awaits confirmation', () => {
    const running = statusFromCloudSqlState({ state: 'RUNNABLE', activeOperation: { operationType: 'db_stop', status: 'running' } });
    expect(running).toMatchObject({ state: 'updating', explanation: 'Stopping database instance.' });
    expect(state(statusFromCloudSqlState({ state: 'RUNNABLE', activeOperation: { operationType: 'db_start', status: 'awaiting_confirmation' } })))
      .toBe('needs_attention');
    // A finished or non-lifecycle operation does not change the state.
    expect(state(statusFromCloudSqlState({ state: 'RUNNABLE', activeOperation: { operationType: 'db_backup', status: 'running' } }))).toBe('healthy');
    expect(state(statusFromCloudSqlState({ state: 'RUNNABLE', activeOperation: { operationType: 'db_stop', status: 'succeeded' } }))).toBe('healthy');
    expect(state(statusFromCloudSqlState({ provisioned: false }))).toBe('not_deployed');
  });
});

describe('statusFromSecretPresence', () => {
  it('reads "Needs value" for a provisioned secret without a value, and never Healthy', () => {
    const status = statusFromSecretPresence({ hasValue: false });
    expect(status).toEqual(STATUS_DEFINITIONS.needs_value);
    expect(status).toMatchObject({ label: 'Needs value', tone: 'info', explanation: SECRET_NEEDS_VALUE_EXPLANATION });
    expect(SECRET_NEEDS_VALUE_EXPLANATION).toMatch(/first value/);
  });

  it.each([
    [{ hasValue: true }, 'healthy'],
    [{ hasValue: true, pendingApply: true }, 'needs_attention'],
    [{ hasValue: true, provisioned: false }, 'not_deployed'],
    [{ hasValue: false, rawStatus: 'failed' }, 'failed'],
    [{ hasValue: true, rawStatus: 'destroyed' }, 'removed'],
    [{ hasValue: true, rawStatus: 'disabled' }, 'stopped'],
  ])('maps %j to %s', (input, expected) => {
    const status = statusFromSecretPresence(input);
    expectCanonical(status);
    expect(state(status)).toBe(expected);
  });
});

describe('statusFromBucket', () => {
  it.each([
    ['healthy', 'healthy'], ['active', 'healthy'], ['ready', 'healthy'], ['failed', 'failed'], ['error', 'failed'],
    ['pending', 'updating'], ['applying', 'updating'], ['removed', 'removed'], ['deleted', 'removed'], [null, 'unknown'],
  ])('maps %s to %s', (raw, expected) => {
    const status = statusFromBucket({ status: raw });
    expectCanonical(status);
    expect(state(status)).toBe(expected);
  });

  it('reads Not deployed before provisioning', () => {
    expect(state(statusFromBucket({ status: 'healthy', provisioned: false }))).toBe('not_deployed');
  });
});

describe('statusFromJobRun', () => {
  it.each([
    ['succeeded', 'healthy'], ['completed', 'healthy'], ['running', 'updating'], ['queued', 'updating'],
    ['failed', 'failed'], ['cancelled', 'cancelled'], ['canceled', 'cancelled'], ['stopped', 'cancelled'], ['unknown', 'unknown'],
  ])('maps the last run %s to %s', (run, expected) => {
    const status = statusFromJobRun({ lastRunStatus: run });
    expectCanonical(status);
    expect(state(status)).toBe(expected);
  });

  it('falls back to the Job status without a run, and reads Not deployed before provisioning', () => {
    expect(state(statusFromJobRun({ resourceStatus: 'healthy' }))).toBe('healthy');
    expect(state(statusFromJobRun({ resourceStatus: 'failed' }))).toBe('failed');
    expect(state(statusFromJobRun({}))).toBe('unknown');
    expect(state(statusFromJobRun({ lastRunStatus: 'succeeded', provisioned: false }))).toBe('not_deployed');
  });
});

describe('statusFromDiscoveryStaleness', () => {
  it('never claims fresh data it does not have', () => {
    expect(state(statusFromDiscoveryStaleness({ lastSyncedAt: null }))).toBe('unknown');
    expect(state(statusFromDiscoveryStaleness({ lastSyncedAt: '2026-12-01T00:00:00Z', error: true }))).toBe('unknown');
    expect(statusFromDiscoveryStaleness({ lastSyncedAt: '2026-12-01T00:00:00Z', changedCount: 2 }))
      .toMatchObject({ state: 'unknown', explanation: '2 resources changed since the last scan.' });
    expect(statusFromDiscoveryStaleness({ lastSyncedAt: '2026-12-01T00:00:00Z', changedCount: 1 }).explanation)
      .toBe('1 resource changed since the last scan.');
    expect(state(statusFromDiscoveryStaleness({ lastSyncedAt: '2026-12-01T00:00:00Z', stale: true }))).toBe('unknown');
    expect(state(statusFromDiscoveryStaleness({ lastSyncedAt: '2026-12-01T00:00:00Z' }))).toBe('healthy');
  });
});

describe('statusFromStructuralResource', () => {
  it.each([
    [{ status: 'healthy', provisioned: true }, 'healthy'],
    [{ status: 'failed', provisioned: true }, 'failed'],
    [{ status: 'pending', provisioned: false }, 'not_deployed'],
    [{ status: 'pending', provisioned: true }, 'updating'],
    [{ status: 'removed', provisioned: true }, 'removed'],
    [{ status: 'weird', provisioned: true }, 'unknown'],
  ])('maps %j to %s', (input, expected) => {
    const status = statusFromStructuralResource(input);
    expectCanonical(status);
    expect(state(status)).toBe(expected);
  });

  it('lets an active ownership change win, then an active structural change', () => {
    const base = { status: 'healthy', provisioned: true };
    expect(state(statusFromStructuralResource({ ...base, activeOwnership: { status: 'executing', action: 'release' } }))).toBe('updating');
    expect(state(statusFromStructuralResource({ ...base, activeOwnership: { status: 'awaiting_confirmation', action: 'adopt' } }))).toBe('needs_attention');
    expect(state(statusFromStructuralResource({ ...base, activeOwnership: { status: 'recovery_required', action: 'adopt' } }))).toBe('needs_attention');
    for (const changeStatus of ['draft', 'planning', 'applying'] as const) {
      expect(state(statusFromStructuralResource({ ...base, activeChange: { status: changeStatus, action: 'plan_apply' } }))).toBe('updating');
    }
    expect(statusFromStructuralResource({ ...base, activeChange: { status: 'applying', action: 'destroy' } }).explanation)
      .toBe('Removing resource from Google Cloud.');
    expect(statusFromStructuralResource({ ...base, activeChange: { status: 'awaiting_confirmation', action: 'plan_apply', heldForDatabaseCutover: true } }))
      .toMatchObject({ state: 'needs_attention', explanation: 'Waiting for database cutover approval.' });
    expect(state(statusFromStructuralResource({ ...base, activeChange: { status: 'recovery_required', action: 'plan_apply' } }))).toBe('needs_attention');
    // A resource not yet in Google Cloud is being created, not updated; removal stays "Updating".
    for (const changeStatus of ['draft', 'planning', 'applying'] as const) {
      expect(statusFromStructuralResource({ status: 'pending', provisioned: false, activeChange: { status: changeStatus, action: 'plan_apply' } }))
        .toMatchObject({ state: 'creating', label: 'Creating' });
    }
    expect(state(statusFromStructuralResource({ status: 'pending', provisioned: false, activeChange: { status: 'applying', action: 'destroy' } }))).toBe('updating');
    // A finished change does not override the steady status.
    expect(state(statusFromStructuralResource({ ...base, activeChange: { status: 'succeeded', action: 'plan_apply' } }))).toBe('healthy');
  });
});

it('reads Cancelled (not Stopped) for a cancelled job run', () => {
  expect(statusFromJobRun({ lastRunStatus: 'cancelled' })).toMatchObject({ label: 'Cancelled', explanation: 'Last job execution was cancelled.' });
});

describe('statusFromExternalResource', () => {
  it.each([
    ['healthy', 'healthy'], ['ready', 'healthy'], ['serving', 'healthy'], ['enabled', 'healthy'],
    ['reconciling', 'updating'], ['pending', 'updating'], ['degraded', 'needs_attention'], ['unverified', 'needs_attention'],
    ['failed', 'failed'], ['stopped', 'stopped'], ['disabled', 'stopped'], ['destroyed', 'removed'],
    ['not_deployed', 'not_deployed'], ['superseded', 'superseded'], ['rolled_back', 'rolled_back'], ['cancelled', 'cancelled'],
    ['', 'unknown'], ['made-up', 'unknown'],
  ])('maps a discovered service status %s to %s', (raw, expected) => {
    const status = statusFromExternalResource({ resourceType: 'service', status: raw });
    expectCanonical(status);
    expect(state(status)).toBe(expected);
  });

  it('routes databases through Cloud SQL rules and buckets through bucket rules', () => {
    expect(state(statusFromExternalResource({ resourceType: 'database', status: 'RUNNABLE', activationPolicy: 'NEVER' }))).toBe('stopped');
    expect(state(statusFromExternalResource({ resourceType: 'database', status: 'RUNNABLE' }))).toBe('healthy');
    expect(state(statusFromExternalResource({ resourceType: 'bucket', status: 'active' }))).toBe('healthy');
  });

  it('lets an adoption in flight win, and reads a stale source as Not checked', () => {
    expect(state(statusFromExternalResource({ status: 'healthy', activeOwnership: { status: 'executing', action: 'adopt' } }))).toBe('updating');
    expect(state(statusFromExternalResource({ status: 'healthy', activeOwnership: { status: 'awaiting_confirmation', action: 'adopt' } }))).toBe('needs_attention');
    expect(state(statusFromExternalResource({ status: 'healthy', stale: true }))).toBe('unknown');
  });
});

describe('statusFromAuditItem (Cost & Billing and post-teardown cost scan)', () => {
  it('marks drift or orphans Needs attention, otherwise reuses the live status, otherwise Not checked', () => {
    const live = makeStatus('stopped');
    expect(state(statusFromAuditItem({ driftOrOrphan: true, ownership: 'external' }, live))).toBe('needs_attention');
    expect(statusFromAuditItem({ driftOrOrphan: false, ownership: 'managed' }, live)).toBe(live);
    expect(state(statusFromAuditItem({ driftOrOrphan: false, ownership: 'managed' }))).toBe('unknown');
  });
});

describe('statusFromCloudTarget', () => {
  it.each([
    ['healthy', false, 'healthy'], ['verifying', false, 'updating'], ['failed', false, 'failed'],
    ['unverified', false, 'needs_attention'], [null, false, 'unknown'], ['healthy', true, 'needs_attention'],
  ])('maps %s (disconnected: %s) to %s', (raw, disconnected, expected) => {
    const status = statusFromCloudTarget(raw, disconnected);
    expectCanonical(status);
    expect(state(status)).toBe(expected);
  });
});

describe('statusFromArchitectureNode', () => {
  it('prefers stale, then the matched live resource status, then discovered state; never guesses Healthy', () => {
    const matched = makeStatus('failed');
    expect(state(statusFromArchitectureNode({ kind: 'cloud-run', stale: true }, matched))).toBe('unknown');
    expect(statusFromArchitectureNode({ kind: 'cloud-run' }, matched)).toBe(matched);
    expect(state(statusFromArchitectureNode({ kind: 'cloud-sql', details: { state: 'RUNNABLE', activationPolicy: 'NEVER' } }))).toBe('stopped');
    expect(state(statusFromArchitectureNode({ kind: 'cloud-run', details: { status: 'ready' } }))).toBe('healthy');
    expect(state(statusFromArchitectureNode({ kind: 'vpc-network' }))).toBe('unknown');
  });

  it('shows a badge only with status evidence', () => {
    expect(architectureNodeHasStatus({ kind: 'vpc-network' }, false)).toBe(false);
    expect(architectureNodeHasStatus({ kind: 'internet' }, true)).toBe(false);
    expect(architectureNodeHasStatus({ kind: 'external-reference', stale: true }, false)).toBe(false);
    expect(architectureNodeHasStatus({ kind: 'vpc-network', stale: true }, false)).toBe(true);
    expect(architectureNodeHasStatus({ kind: 'cloud-run' }, true)).toBe(true);
    expect(architectureNodeHasStatus({ kind: 'cloud-sql', details: { state: 'RUNNABLE' } }, false)).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* A5: which resources belong to an environment                         */
/* ------------------------------------------------------------------ */

function managedRow(id: string, resourceType: ManagedResource['resourceType'], spec: Record<string, unknown> = {}): ManagedResource {
  return {
    id, organizationId: 'org', environmentId: 'env-a', resourceType, name: id, computeDriver: null, status: 'healthy',
    spec, consoleUrl: null, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
  } as unknown as ManagedResource;
}

function externalRow(id: string, resourceType: ExternalResource['resourceType'], metadata: Record<string, unknown> = {}): ExternalResource {
  return {
    id, organizationId: 'org', cloudTargetId: 'target', projectId: 'project', cloudTargetDisplayName: 'Project',
    ownership: 'external', consoleUrl: 'https://console.cloud.google.com/', lastSyncedAt: '2026-12-01T00:00:00Z',
    resourceType, nativeName: id, region: 'us-central1', status: 'healthy', metadata,
  } as unknown as ExternalResource;
}

describe('splitResourcesByEnvironment (A5 membership rule)', () => {
  const managed = [
    managedRow('web', 'service', { externalDatabaseIds: ['ext-db-bound'] }),
    managedRow('old', 'job', { externalDatabaseIds: ['ext-db-released'] }),
  ];
  (managed[1] as { releasedAt?: string }).releasedAt = '2026-12-02T00:00:00Z';
  const external = [
    externalRow('ext-db-bound', 'database'),
    externalRow('ext-db-released', 'database'),
    externalRow('ext-labelled', 'bucket', { labels: { 'soldeck-env': 'env-a' } }),
    externalRow('ext-other-env', 'bucket', { labels: { 'soldeck-env': 'env-b' } }),
    externalRow('ext-loose', 'service'),
  ];

  it('keeps every Managed Resource and only External Resources bound to or labelled for this environment', () => {
    const split = splitResourcesByEnvironment(managed, external, [], 'us-central1', 'env-a');
    const ids = (rows: { id: string }[]) => rows.map(row => row.id).sort();
    // A released Managed Resource is no longer listed, and its old binding no longer links anything.
    expect(ids(split.environment)).toEqual(['ext-db-bound', 'ext-labelled', 'web']);
    expect(ids(split.unassigned)).toEqual(['ext-db-released', 'ext-loose', 'ext-other-env']);
    expect(split.all).toHaveLength(split.environment.length + split.unassigned.length);
    expect(split.unassigned.every(row => row.origin === 'external')).toBe(true);
  });

  it('is evaluated per environment: a resource labelled for another environment belongs there', () => {
    const split = splitResourcesByEnvironment([], external, [], 'us-central1', 'env-b');
    expect(split.environment.map(row => row.id)).toEqual(['ext-other-env']);
  });
});

/* ------------------------------------------------------------------ */
/* Source scan: every status surface uses the shared module             */
/* ------------------------------------------------------------------ */

const SRC = join(__dirname, '../apps/web/src');
const read = (path: string) => readFileSync(join(SRC, path), 'utf8');

/** Surface → what it must use from the shared status module. */
const SURFACES: Record<string, RegExp[]> = {
  'components/workspace/resource-list.tsx': [/resourceDisplayStatus\(/, /<StatusBadge status=\{displayStatus\}/],
  'components/workspace/resource-map-tab.tsx': [/resourceDisplayStatus\(/, /<StatusBadge status=\{nodeStatus\}/],
  'components/workspace/resource-map-model.ts': [/resourceDisplayStatus\(/],
  'components/workspace/project-architecture-map.tsx': [/statusFromArchitectureNode\(/, /resourceDisplayStatus\(/, /<StatusBadge/],
  'components/workspace/deployments-tab.tsx': [/statusFromDeployment\(/, /<StatusBadge status=\{deploymentStatus\}/, /<StatusBadge status=\{latestStatus\}/],
  'components/workspace/billing-tab.tsx': [/statusFromAuditItem\(/, /resourceDisplayStatus\(/, /<StatusBadge status=\{itemStatus\}/],
  'components/workspace/danger-zone.tsx': [/<AuditItemRows[\s\S]*?resources=/],
  'components/workspace/workspace-kpis.tsx': [/resourceDisplayStatus\(/, /state === 'failed'/, /state === 'needs_value'/],
  'components/workspace/overview-model.ts': [/resourceDisplayStatus\(/, /displayStatus\.state !== 'failed'/, /\.state === 'needs_value'/],
  'components/workspace/workspace.tsx': [/statusFromCloudTarget\(/, /<StatusBadge status=\{connectionStatus\}/],
  'components/workspace/settings-tab.tsx': [/statusFromCloudTarget\(/, /<StatusBadge status=\{connectionStatus\}/],
  'components/workspace/model.ts': [/statusFromStructuralResource\(/, /statusFromExternalResource\(/],
  'components/workspace/database-manage.tsx': [/statusFromCloudSqlState\(/, /statusFromStructuralResource\(/],
  'components/databases/database-status.ts': [/statusFromCloudSqlState\(/],
  'components/resource-detail/resource-detail-layout.tsx': [/<StatusBadge status=\{status\} \/>/],
  'components/services/service-detail.tsx': [/statusFromCloudRunConditions\(/, /status=\{serviceStatus\}/],
  'components/databases/database-detail.tsx': [/databaseDisplayStatus\(|resourceDisplayStatus\(/],
  'components/secrets/secret-detail.tsx': [/resourceDisplayStatus\(/],
  'components/buckets/bucket-detail.tsx': [/status=\{statusFromBucket\(/],
  'components/jobs/job-detail.tsx': [/status=\{statusFromJobRun\(/],
};

/** Old per-surface status words and helpers that must not come back on these surfaces. */
const FORBIDDEN: RegExp[] = [
  /StatusPill[^>]*>\s*\{?\s*['"]?(Live|Running|Ready|Active|Applied|Staged|Pending|Provisioning|Setup needed|Untracked or changed)['"]?\s*\}?\s*</,
  /statusLabel:\s*['"](Live|Running|Ready|Active|Pending)['"]/,
  /label:\s*['"](Live|Running|Ready|Active|Applied|Staged)['"]/,
  /HISTORY_STATUS_LABEL|STATUS_LABEL\[status\]/,
];

describe('every status surface goes through lib/status.ts', () => {
  it.each(Object.entries(SURFACES))('%s uses the shared mapper and badge', (path, required) => {
    const source = read(path);
    for (const pattern of required) expect(source).toMatch(pattern);
    for (const pattern of FORBIDDEN) expect(source).not.toMatch(pattern);
    // No surface may hand-build a resource status pill from the raw API string.
    expect(source).not.toMatch(/<StatusPill tone=\{toneForStatus\((?!op\.status)/);
  });

  it('keeps StatusBadge as the only renderer of a canonical status (label, tone and explanation together)', () => {
    const primitives = read('components/workspace/primitives.tsx');
    expect(primitives).toMatch(/export function StatusBadge/);
    expect(primitives).toMatch(/title=\{status\.explanation\}/);
    expect(primitives).toMatch(/data-status-state=\{status\.state\}/);
  });
});
