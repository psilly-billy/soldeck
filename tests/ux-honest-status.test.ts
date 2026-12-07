/**
 * UX round 2: one status per resource, honest Deployment history labels, stale-snapshot counts,
 * Back up locks, Revoke cautions, and Deploy explanations. Pure helpers only.
 */
import { describe, expect, it } from 'vitest';
import type { Deployment, StructuralChange } from '../packages/core/src';
import { backupStoppedReason } from '../apps/web/src/components/databases/backup-confirm';
import { DEPLOY_PERMISSION, deployBlockedReason } from '../apps/web/src/components/workspace/deploy-button';
import { deploymentHistoryStatuses } from '../apps/web/src/components/workspace/deployments-tab';
import {
  servicesWithStagedDeployments, servingRevisionsFromOverview,
} from '../apps/web/src/components/workspace/deployment-history';
import { GOOGLE_AGENT_CAUTION, memberCaution } from '../apps/web/src/components/workspace/iam-model';
import type { WorkspaceResource } from '../apps/web/src/components/workspace/model';
import { resourceDisplayStatus } from '../apps/web/src/components/workspace/resource-status';
import { statusFromDeployment } from '../apps/web/src/lib/status';
import { resourcesChangedSince, staleScanMessage } from '../apps/web/src/components/workspace/scan-staleness';

function resource(kind: WorkspaceResource['kind'], overrides: Partial<WorkspaceResource> = {}): WorkspaceResource {
  return {
    key: `managed:${kind}-1`, id: `${kind}-1`, origin: 'managed', kind, name: `${kind}-one`, region: 'us-central1',
    status: 'healthy', tone: 'success', statusLabel: 'Live', consoleUrl: null, updatedAt: '2026-12-01T00:00:00.000Z',
    provisioned: true, busy: false, lastError: null, ...overrides,
  };
}

function deployment(id: string, managedResourceId: string, overrides: Partial<Deployment> = {}): Deployment {
  return {
    id, managedResourceId, status: 'succeeded', commitSha: 'abc1234', createdAt: '2026-12-01T00:00:00.000Z', ...overrides,
  } as Deployment;
}

function change(resourceId: string, completedAt: string | null, status: StructuralChange['status'] = 'succeeded'): StructuralChange {
  return {
    id: `chg-${resourceId}-${completedAt}`, organizationId: 'org', environmentId: 'env', resourceId, action: 'plan_apply', status,
    diffSummary: null, planOutput: null, confirmedAt: null, errorMessage: null, createdAt: '2026-12-01T00:00:00.000Z', completedAt,
  };
}

describe('resourceDisplayStatus: one status for Resources and Map > List', () => {
  it('uses live Cloud SQL state for databases', () => {
    const db = resource('database');
    expect(resourceDisplayStatus(db, [], { 'database-1': { state: 'RUNNABLE', activationPolicy: 'NEVER' } }))
      .toMatchObject({ state: 'stopped', tone: 'neutral', label: 'Stopped' });
    expect(resourceDisplayStatus(db, [], {})).toMatchObject({ state: 'healthy', tone: 'success', label: 'Healthy' });
  });

  it('marks a Managed Secret without a value "Needs value", and Healthy once it has one', () => {
    const empty = resource('secret', { managed: { spec: {} } as never });
    expect(resourceDisplayStatus(empty, [], {})).toMatchObject({ state: 'needs_value', tone: 'info', label: 'Needs value' });
    expect(resourceDisplayStatus(empty, [], {}).explanation).toMatch(/first value/);
    const withValue = resource('secret', { managed: { spec: { version: 3 } } as never });
    expect(resourceDisplayStatus(withValue, [], {})).toMatchObject({ state: 'healthy', label: 'Healthy' });
    // A structural change in flight reads Updating, not Needs value.
    const busy = resource('secret', { busy: true, statusLabel: 'Applying', tone: 'progress', managed: { spec: {} } as never });
    expect(resourceDisplayStatus(busy, [], {}).label).toBe('Updating');
  });
});

describe('deploymentHistoryStatuses', () => {
  it('marks older successful Deployments of a Service Superseded and removed Services Removed', () => {
    const history = [
      deployment('d4', 'svc-a', { createdAt: '2026-12-04T00:00:00.000Z' }),
      deployment('d3', 'svc-a', { createdAt: '2026-12-03T00:00:00.000Z', status: 'failed' }),
      deployment('d2', 'svc-a', { createdAt: '2026-12-02T00:00:00.000Z' }),
      deployment('d1', 'svc-gone', { createdAt: '2026-12-01T00:00:00.000Z' }),
      deployment('d0', 'svc-gone', { createdAt: '2026-11-30T00:00:00.000Z', status: 'failed' }),
    ];
    const statuses = deploymentHistoryStatuses(history, new Set(['svc-a']));
    expect(statuses.get('d4')).toBeUndefined(); // newest successful stays Healthy
    expect(statuses.get('d3')).toBeUndefined(); // failures keep "Failed"
    expect(statuses.get('d2')).toBe('superseded');
    expect(statuses.get('d1')).toBe('removed');
    expect(statuses.get('d0')).toBeUndefined();
  });

  it('does not let a staged (0% traffic) Deployment supersede the live one', () => {
    const history = [
      deployment('staged', 'svc-a', { mode: 'candidate', rolloutOutcome: 'staged' } as Partial<Deployment>),
      deployment('live', 'svc-a'),
    ];
    expect(deploymentHistoryStatuses(history, new Set(['svc-a'])).get('live')).toBeUndefined();
  });

  it('counts a promoted staged Deployment (its revision serves traffic) as the live one', () => {
    const history = [
      deployment('staged-new', 'svc-a', { mode: 'candidate', rolloutOutcome: 'staged', revisionName: 'web-00004' } as Partial<Deployment>),
      deployment('staged-promoted', 'svc-a', { mode: 'candidate', rolloutOutcome: 'staged', revisionName: 'web-00003' } as Partial<Deployment>),
      deployment('staged-old', 'svc-a', { mode: 'candidate', rolloutOutcome: 'staged', revisionName: 'web-00002' } as Partial<Deployment>),
      deployment('auto', 'svc-a', { rolloutOutcome: 'promoted', revisionName: 'web-00001' } as Partial<Deployment>),
    ];
    const serving = new Map([['svc-a', new Set(['web-00003'])]]);
    const statuses = deploymentHistoryStatuses(history, new Set(['svc-a']), serving);
    expect(statuses.get('staged-new')).toBeUndefined(); // still staged, not serving
    expect(statuses.get('staged-promoted')).toBe('promoted');
    // Never promoted, and a newer one (staged-promoted) is live: Superseded, no Promote step (M9).
    expect(statuses.get('staged-old')).toBe('superseded');
    expect(statuses.get('auto')).toBe('superseded');
    // Without observed traffic nothing changes: the automatic one stays the live one.
    expect(deploymentHistoryStatuses(history, new Set(['svc-a'])).get('auto')).toBeUndefined();
  });

  it('shows a never-promoted staged Deployment under a newer live one as Superseded, but keeps the newest staged', () => {
    const history = [
      deployment('staged-newest', 'svc-a', { mode: 'candidate', rolloutOutcome: 'staged', revisionName: 'web-00003' } as Partial<Deployment>),
      deployment('live', 'svc-a', { rolloutOutcome: 'promoted', revisionName: 'web-00002' } as Partial<Deployment>),
      deployment('staged-old', 'svc-a', { mode: 'candidate', rolloutOutcome: 'staged', revisionName: 'web-00001' } as Partial<Deployment>),
    ];
    const statuses = deploymentHistoryStatuses(history, new Set(['svc-a']));
    expect(statuses.get('staged-newest')).toBeUndefined(); // newest: still Staged with Promote
    expect(statuses.get('live')).toBeUndefined();
    expect(statuses.get('staged-old')).toBe('superseded');
    const staged = { status: 'succeeded' as const, mode: 'candidate' as const, rolloutOutcome: 'staged' as const };
    expect(statusFromDeployment(staged, { superseded: true })).toMatchObject({ state: 'superseded', label: 'Superseded' });
    expect(statusFromDeployment(staged)).toMatchObject({ state: 'staged', label: 'Staged · not serving' });
  });

  it('reads traffic only for Services with a staged Deployment newer than their live one', () => {
    const history = [
      deployment('a-staged', 'svc-a', { mode: 'candidate', rolloutOutcome: 'staged', revisionName: 'a-2' } as Partial<Deployment>),
      deployment('a-live', 'svc-a', { rolloutOutcome: 'promoted', revisionName: 'a-1' } as Partial<Deployment>),
      deployment('b-live', 'svc-b', { rolloutOutcome: 'promoted', revisionName: 'b-2' } as Partial<Deployment>),
      deployment('b-staged', 'svc-b', { mode: 'candidate', rolloutOutcome: 'staged', revisionName: 'b-1' } as Partial<Deployment>),
      deployment('job-run', 'job-a'),
    ];
    expect(servicesWithStagedDeployments(history, new Set(['svc-a', 'svc-b']))).toEqual(['svc-a']);
  });

  it('resolves serving revisions from observed traffic, including the latest-ready target', () => {
    expect(servingRevisionsFromOverview({
      latestReadyRevision: 'web-00003',
      effectiveTraffic: [
        { type: 'latest', percent: 90 },
        { type: 'revision', revision: 'web-00001', percent: 10 },
        { type: 'revision', revision: 'web-00002', percent: 0, tag: 'candidate' },
      ],
    })).toEqual(new Set(['web-00003', 'web-00001']));
    expect(servingRevisionsFromOverview(undefined)).toBeNull();
    expect(servingRevisionsFromOverview({ effectiveTraffic: [{ type: 'latest', percent: 100 }] })).toBeNull();
  });
});

describe('resourcesChangedSince', () => {
  it('counts distinct resources with a finished Soldeck change after the snapshot', () => {
    const changes = [
      change('a', '2026-12-03T10:00:00.000Z'),
      change('a', '2026-12-03T11:00:00.000Z'),
      change('b', '2026-12-03T12:00:00.000Z'),
      change('c', '2026-12-01T00:00:00.000Z'),
      change('d', null, 'applying'),
      change('e', '2026-12-03T12:00:00.000Z', 'failed'),
    ];
    expect(resourcesChangedSince('2026-12-02T00:00:00.000Z', changes)).toBe(2);
    expect(resourcesChangedSince(null, changes)).toBe(0);
    expect(resourcesChangedSince('not a date', changes)).toBe(0);
    expect(staleScanMessage(2, 'scan')).toBe('2 resources changed since this scan.');
    expect(staleScanMessage(1, 'sync')).toBe('1 resource changed since the last sync.');
  });
});

describe('locks', () => {
  it('blocks Back up only for a stopped instance', () => {
    expect(backupStoppedReason({ state: 'RUNNABLE', activationPolicy: 'NEVER' })).toMatch(/stopped/);
    expect(backupStoppedReason({ state: 'STOPPED' })).toMatch(/stopped/);
    expect(backupStoppedReason({ state: 'RUNNABLE', activationPolicy: 'ALWAYS' })).toBeNull();
    expect(backupStoppedReason(undefined)).toBeNull();
  });

  it('only cautions before revoking a Google agent or a Soldeck account: nothing is locked', () => {
    const system = [{ email: 'soldeck-operator@proj.iam.gserviceaccount.com', reason: 'Soldeck uses this account.' }];
    expect(memberCaution('serviceAccount:SOLDECK-operator@proj.iam.gserviceaccount.com', system)).toBe('Soldeck uses this account.');
    expect(memberCaution('serviceAccount:123456789012@cloudservices.gserviceaccount.com', system)).toBe(GOOGLE_AGENT_CAUTION);
    expect(memberCaution('user:bob@example.com', system)).toBeNull();
  });

  it('explains Deploy with the permission sentence, or the disconnected sentence', () => {
    const missing = (permission: string) => `Your Google account doesn't have ${permission} in Shop.`;
    expect(DEPLOY_PERMISSION).toBe('run.services.update');
    expect(deployBlockedReason({ gate: () => null })).toBeNull();
    expect(deployBlockedReason({ gate: missing })).toBe("Your Google account doesn't have run.services.update in Shop.");
    expect(deployBlockedReason({ gate: missing, disconnected: true }))
      .toBe('Reconnect this GCP project from Projects to deploy a Service.');
  });
});
