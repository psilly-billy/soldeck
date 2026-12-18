import { describe, expect, it } from 'vitest';
import type { AuditLogEntry, DriftCorrelation } from '../packages/core/src/index';
import { DONE_BY_SOLDECK_NOTE, doneBySoldeckNote, isDoneBySoldeck } from '../packages/core/src/drift-review';
import { parseActivityQuery } from '../apps/web/src/activity-api';
import { activityActorLabel, buildActivityEvents } from '../apps/web/src/lib/activity';
import { actionsWithSameLabel } from '../apps/web/src/lib/audit-labels';
import { canonicalAction, dedupeProjectOptions } from '../apps/web/src/components/activity/org-activity';
import { liveTitleParts } from '../apps/web/src/components/activity/live-events';
import {
  correlationLabel, diffConfigurationFields, driftFieldLabel,
} from '../apps/web/src/components/workspace/drift-review-model';

let nextId = 1;
function entry(action: string, outcome: string, details: Record<string, unknown> = {}, overrides: Partial<AuditLogEntry> = {}): AuditLogEntry {
  const id = nextId++;
  return {
    id: String(id), organizationId: 'org', applicationId: null, applicationName: null,
    environmentId: 'env', environmentName: 'production', cloudTargetId: 'ct', cloudTargetName: 'Alpha',
    cloudTargetProjectId: 'alpha-prod', actor: 'ada@example.com', action, outcome, details,
    occurredAt: new Date(Date.UTC(2026, 11, 1, 0, id)).toISOString(), ...overrides,
  };
}

describe('one event per request and its result', () => {
  it('folds a cost scan request into its completion, keeping who asked for it', () => {
    const requested = entry('cloud_audit_requested', 'queued', { auditId: 'a-1' }, { environmentId: null });
    const completed = entry('cloud_audit_completed', 'succeeded', { auditId: 'a-1' }, { actor: 'audit worker', environmentId: null });
    const events = buildActivityEvents([completed, requested]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ title: 'Run cost scan', statusLabel: 'Succeeded', actor: 'ada@example.com', category: 'billing' });
    expect(events[0].entries).toHaveLength(2);
  });

  it('folds a connection check request into its result', () => {
    const requested = entry('verification_requested', 'queued', { verificationId: 'v-1' }, { environmentId: null });
    const verified = entry('verified', 'healthy', { verificationId: 'v-1' }, { actor: 'verification worker', environmentId: null });
    const events = buildActivityEvents([verified, requested]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ title: 'Check connection', statusLabel: 'Healthy' });
  });

  it('names a removal by its resource kind and says Removed, the same words the live record uses', () => {
    const [event] = buildActivityEvents([
      entry('structural_change_applied', 'succeeded', { changeId: 'c-1', action: 'destroy', resourceType: 'secret', name: 'api-key' }),
    ]);
    expect(event).toMatchObject({ title: 'Remove Secret', subject: 'api-key', statusLabel: 'Removed' });
    expect(liveTitleParts({ title: 'Remove Secret api-key', subject: 'api-key' })).toEqual({ title: 'Remove Secret', subject: 'api-key' });
  });

  it('shows automatic actors in plain words and keeps people as they are', () => {
    expect(activityActorLabel('audit worker')).toBe('Soldeck (automatic check)');
    expect(activityActorLabel('discovery worker')).toBe('Soldeck (automatic sync)');
    expect(activityActorLabel('ada@example.com')).toBe('ada@example.com');
    const [event] = buildActivityEvents([entry('discovered', 'succeeded', {}, { actor: 'discovery worker' })]);
    expect(event.actor).toBe('Soldeck (automatic sync)');
  });
});

describe('Activity filters offer each choice once', () => {
  it('matches every action that shares a label', () => {
    expect(actionsWithSameLabel('verified')).toEqual(['verification_requested', 'verified']);
    expect(canonicalAction('verified')).toBe('verification_requested');
    expect(parseActivityQuery(new URLSearchParams('action=verified')).filter).toMatchObject({
      actions: ['verification_requested', 'verified'],
    });
    expect(parseActivityQuery(new URLSearchParams('action=verified')).filter.action).toBeUndefined();
    // Within a category, only the actions of that category; outside it, nothing matches.
    expect(parseActivityQuery(new URLSearchParams('action=verified&category=sync')).filter.actions)
      .toEqual(['verification_requested', 'verified']);
    expect(parseActivityQuery(new URLSearchParams('action=verified&category=billing')).filter.actions)
      .toEqual(['__no_matching_action__']);
  });

  it('lists a reconnected project once, under its current record', () => {
    const options = dedupeProjectOptions([
      { id: 'old-1', displayName: 'Cert', projectId: 'cloud-cert', disconnectedAt: '2026-10-01T00:00:00Z' },
      { id: 'current', displayName: 'Cert', projectId: 'cloud-cert', disconnectedAt: null },
      { id: 'old-2', displayName: 'Cert', projectId: 'cloud-cert', disconnectedAt: '2026-11-01T00:00:00Z' },
      { id: 'gone-1', displayName: 'Gone', projectId: 'gone', disconnectedAt: '2026-09-01T00:00:00Z' },
      { id: 'gone-2', displayName: 'Gone', projectId: 'gone', disconnectedAt: '2026-11-15T00:00:00Z' },
    ]);
    expect(options.map(option => option.id)).toEqual(['current', 'gone-2']);
  });
});

describe('Outside changes in plain words', () => {
  const correlation = (status: string): DriftCorrelation => ({
    kind: 'structural', id: 'c', status, startedAt: '2026-12-01T00:00:00Z', completedAt: null,
    resource: { projectId: 'p', resourceType: 'service', region: 'r', nativeName: 'web' },
  });

  it('recognises a change Soldeck finished itself', () => {
    expect(isDoneBySoldeck({ classification: 'soldeck_change_possible', correlations: [correlation('succeeded')] })).toBe(true);
    expect(isDoneBySoldeck({ classification: 'soldeck_change_possible', correlations: [correlation('failed')] })).toBe(false);
    expect(isDoneBySoldeck({ classification: 'out_of_band', correlations: [correlation('succeeded')] })).toBe(false);
    expect(correlationLabel(correlation('succeeded'))).toBe('Resource change (finished)');
  });

  it('writes the note the sync stores when it closes a change Soldeck made itself', () => {
    expect(doneBySoldeckNote({ correlations: [correlation('succeeded')] })).toBe('Done by Soldeck: a resource change finished.');
    expect(doneBySoldeckNote({ correlations: [
      correlation('succeeded'), { ...correlation('destroyed'), kind: 'teardown' }, correlation('failed'),
    ] })).toBe('Done by Soldeck: a resource change and an environment teardown finished.');
    expect(doneBySoldeckNote({ correlations: [] })).toBe(DONE_BY_SOLDECK_NOTE);
  });

  it('shows closing outside changes in plain words, inside the sync that did it', () => {
    const discovered = entry('discovered', 'succeeded', { discoveryId: 'd-1' }, { actor: 'discovery worker', environmentId: null });
    const closed = entry('outside_change_auto_resolved', 'resolved', {
      discoveryId: 'd-1', count: 1, items: [{ nativeName: 'web', resourceType: 'service' }],
    }, { actor: 'discovery worker', environmentId: null, occurredAt: '2026-12-01T00:00:00.000Z' });
    const [sync] = buildActivityEvents([discovered, closed]);
    expect(sync).toMatchObject({ kind: 'sync', title: 'Sync project', category: 'sync', actor: 'Soldeck (automatic sync)', subject: null });
    expect(sync.entries).toHaveLength(2);
    const [raw] = buildActivityEvents([closed], { raw: true });
    expect(raw).toMatchObject({ title: 'Close changes Soldeck made itself', statusLabel: 'Resolved', tone: 'success', category: 'sync' });
    const [human] = buildActivityEvents([entry('outside_change_resolved', 'resolved', {
      driftReviewItemId: 'i-1', nativeName: 'web', resourceType: 'service', note: 'Checked.',
    }, { environmentId: null })]);
    expect(human).toMatchObject({ kind: 'entry', title: 'Resolve outside change', subject: 'web', statusLabel: 'Resolved', category: 'sync' });
  });

  it('labels fields and values without raw keys', () => {
    const snapshot = (configuration: Record<string, unknown>) => ({
      identity: { projectId: 'p', resourceType: 'service' as const, region: 'r', nativeName: 'web' },
      configuration: configuration as never, evidence: {},
    });
    const diffs = diffConfigurationFields(
      snapshot({ ingress: 'INGRESS_TRAFFIC_ALL', cloudSqlConnections: ['p:r:db'], invokerIamDisabled: false }),
      snapshot({ ingress: 'INGRESS_TRAFFIC_INTERNAL_ONLY', cloudSqlConnections: [], invokerIamDisabled: true }),
    );
    expect(diffs.map(diff => [diff.label, diff.before, diff.after])).toEqual([
      ['Connected databases', 'p:r:db', 'None'],
      ['Who can reach it', 'Anyone on the internet', 'Internal traffic only'],
      ['Public without sign-in', 'Off', 'On'],
    ]);
    expect(driftFieldLabel('someNewField')).toBe('Some new field');
  });
});

describe('Activity Action filter groups a request with its result', () => {
  it('offers one outcome-level choice that matches the request and the result', async () => {
    const { auditActionFilterLabel } = await import('../apps/web/src/lib/audit-labels');
    expect(actionsWithSameLabel('discovered')).toEqual(['discovered', 'discovery_requested']);
    expect(actionsWithSameLabel('cloud_audit_requested')).toEqual(['cloud_audit_completed', 'cloud_audit_requested']);
    expect(actionsWithSameLabel('gcp_api_disable')).toEqual(['gcp_api_disable', 'gcp_api_disable_requested']);
    expect(auditActionFilterLabel('discovery_requested')).toBe('Sync project');
    expect(auditActionFilterLabel('cloud_audit_requested')).toBe('Run cost scan');
    expect(auditActionFilterLabel('gcp_api_disable_requested')).toBe('Disable API');
    expect(auditActionFilterLabel('operation_requested')).toBe('Run operation');
    // Every member works as the URL value, so old links keep matching the whole group.
    for (const old of ['discovery_requested', 'discovered']) {
      expect(parseActivityQuery(new URLSearchParams(`action=${old}`)).filter.actions).toEqual(['discovered', 'discovery_requested']);
    }
    expect(canonicalAction('discovery_requested')).toBe(canonicalAction('discovered'));
    // Creating an environment matches only environment_created, not the implicit application_created row.
    expect(actionsWithSameLabel('environment_created')).toEqual(['environment_created']);
    // Ungrouped actions still group by label.
    expect(actionsWithSameLabel('verified')).toEqual(['verification_requested', 'verified']);
  });
});
