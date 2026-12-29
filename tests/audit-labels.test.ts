import { describe, expect, it } from 'vitest';
import {
  ACTIVITY_CATEGORIES, ACTIVITY_CATEGORY_LABELS, DEFAULT_ACTIVITY_CATEGORY, actionsForCategory, auditActionCategory,
  auditActionLabel, auditOutcomeLabel, isActivityCategory, knownAuditActions,
} from '../apps/web/src/lib/audit-labels';

describe('audit-labels', () => {
  it('maps known audit actions to plain human labels', () => {
    expect(auditActionLabel('registered')).toBe('Connect project');
    expect(auditActionLabel('reconnected')).toBe('Reconnect project');
    expect(auditActionLabel('disconnected')).toBe('Disconnect project');
    expect(auditActionLabel('discovery_requested')).toBe('Request project sync');
    expect(auditActionLabel('cloud_audit_completed')).toBe('Run cost scan');
    expect(auditActionLabel('gcp_api_disable')).toBe('Disable API');
    expect(auditActionLabel('iam_binding_revoke')).toBe('Revoke IAM role');
    expect(auditActionLabel('environment_protection_changed')).toBe('Update environment protection');
    expect(auditActionLabel('environment_renamed')).toBe('Rename environment');
    expect(auditActionLabel('environment_deleted')).toBe('Delete environment');
    expect(auditActionLabel('structural_change_discarded')).toBe('Discard resource change');
    expect(auditActionLabel('structural_preview_outdated')).toBe('Preview resource change again');
    expect(auditActionCategory('structural_change_discarded')).toBe('infrastructure');
    expect(auditActionLabel('environment_teardown_discarded')).toBe('Discard environment teardown');
    expect(auditActionLabel('environment_teardown_preview_outdated')).toBe('Preview environment teardown again');
    // A Managed Secret value written with no change after it sits with the other secret version writes.
    expect(auditActionLabel('secret_value_set')).toBe('Set secret value');
    expect(auditActionCategory('secret_value_set')).toBe(auditActionCategory('secret_staged'));
  });

  it('maps known audit outcomes to plain human labels', () => {
    expect(auditOutcomeLabel('awaiting_confirmation')).toBe('Waiting for confirmation');
    expect(auditOutcomeLabel('succeeded')).toBe('Succeeded');
    expect(auditOutcomeLabel('recovery_required')).toBe('Needs recovery');
    expect(auditOutcomeLabel('rolled_back')).toBe('Rolled back');
    expect(auditOutcomeLabel('discarded')).toBe('Discarded');
  });

  it('falls back to sentence case for unknown snake_case, dotted, or hyphenated values', () => {
    expect(auditActionLabel('custom_domain.cert_renewed')).toBe('Custom domain cert renewed');
    expect(auditActionLabel('foo-bar_baz')).toBe('Foo bar baz');
    expect(auditActionLabel('')).toBe('Activity');
    expect(auditOutcomeLabel('partially_applied.warning')).toBe('Partially applied warning');
    expect(auditOutcomeLabel('  ')).toBe('Unknown');
  });
});

describe('activity categories', () => {
  it('lists the categories in order with their labels', () => {
    expect(ACTIVITY_CATEGORIES.map(category => ACTIVITY_CATEGORY_LABELS[category])).toEqual([
      'All', 'Deployments', 'Infrastructure changes', 'Operations', 'Access', 'Billing', 'Sync',
    ]);
    expect(isActivityCategory('billing')).toBe(true);
    expect(isActivityCategory('audit')).toBe(false);
  });

  it('maps every labelled action to exactly one concrete category', () => {
    const known = knownAuditActions();
    expect(known.length).toBeGreaterThan(50);
    for (const action of known) {
      expect(actionsForCategory('all')).toContain(action);
      const category = auditActionCategory(action);
      expect(category).not.toBe('all');
      expect(actionsForCategory(category)).toContain(action);
      const owners = ACTIVITY_CATEGORIES.filter(item => item !== 'all' && actionsForCategory(item).includes(action));
      expect(owners).toEqual([category]);
    }
  });

  it('groups representative actions and keeps cost scans under Billing', () => {
    expect(auditActionCategory('deployment_completed')).toBe('deployments');
    expect(auditActionCategory('structural_change_applied')).toBe('infrastructure');
    expect(auditActionCategory('environment_teardown_requested')).toBe('infrastructure');
    expect(auditActionCategory('operation_requested')).toBe('operations');
    expect(auditActionCategory('job_run_override')).toBe('operations');
    expect(auditActionCategory('iam_binding_grant')).toBe('access');
    expect(auditActionCategory('gcp_api_enable')).toBe('access');
    expect(auditActionCategory('cloud_audit_completed')).toBe('billing');
    expect(auditActionLabel('cloud_audit_requested')).toBe('Request cost scan');
    expect(auditActionCategory('billing_refresh')).toBe('billing');
    expect(auditActionCategory('discovered')).toBe('sync');
    expect(auditActionCategory('registered')).toBe('sync');
    expect(auditActionCategory('reconnected')).toBe('sync');
  });

  it('puts unknown actions under infrastructure changes', () => {
    expect(DEFAULT_ACTIVITY_CATEGORY).toBe('infrastructure');
    expect(auditActionCategory('something_new')).toBe('infrastructure');
    expect(actionsForCategory('billing')).toEqual([
      'billing_budget_create', 'billing_budget_delete', 'billing_budget_update',
      'billing_export_config_cleared', 'billing_export_config_saved', 'billing_refresh',
      'cloud_audit_completed', 'cloud_audit_requested', 'install_cost_confirmation_changed',
    ]);
  });
});

describe('actions written for AI agents', () => {
  it('read naturally: keys under Access, proposals under infrastructure changes beside the change they became', () => {
    expect(auditActionLabel('agent_key_created')).toBe('Create AI agent key');
    expect(auditActionLabel('agent_key_revoked')).toBe('Revoke AI agent key');
    expect(auditActionLabel('agent_proposal_left')).toBe('AI agent leaves a proposal');
    expect(auditActionLabel('agent_proposal_withdrawn')).toBe('AI agent withdraws its proposal');
    expect(auditActionLabel('agent_proposal_dismissed')).toBe('Dismiss AI agent proposal');
    expect(auditActionLabel('agent_proposal_used')).toBe('Use AI agent proposal');
    expect(actionsForCategory('access')).toEqual(expect.arrayContaining(['agent_key_created', 'agent_key_revoked']));
    for (const action of ['agent_proposal_left', 'agent_proposal_withdrawn', 'agent_proposal_dismissed', 'agent_proposal_used']) {
      expect(auditActionCategory(action)).toBe('infrastructure');
    }
  });
});

describe('actions written by the rebuild from a records copy', () => {
  it('each has its own label under Infrastructure changes, not the sentence-case fallback', async () => {
    const { REBUILD_AUDIT_ACTIONS } = await import('../packages/core/src/records-rebuild');
    const labels = new Set<string>();
    for (const action of Object.values(REBUILD_AUDIT_ACTIONS)) {
      expect(knownAuditActions()).toContain(action);
      expect(auditActionLabel(action)).toMatch(/^Rebuild environment from records: /);
      expect(auditActionCategory(action)).toBe('infrastructure');
      labels.add(auditActionLabel(action));
    }
    // Asked, refused and rebuilt read differently in the Activity list.
    expect(labels.size).toBe(3);
  });
});

describe('actions written by the answers to a records-copy hold', () => {
  it('have their own labels', async () => {
    const { RECORDS_COPY_REPLACED_ACTION, OTHER_COPY_STOPPED_ACTION } = await import('../packages/db/src/records-copy-answers');
    expect(auditActionLabel(RECORDS_COPY_REPLACED_ACTION)).toBe('Replace the records copy in the bucket with this database');
    expect(auditActionCategory(RECORDS_COPY_REPLACED_ACTION)).toBe('infrastructure');
    expect(auditActionLabel(OTHER_COPY_STOPPED_ACTION)).toBe('The other running copy of this install is stopped');
    expect(auditActionCategory(OTHER_COPY_STOPPED_ACTION)).toBe('access');
    expect(knownAuditActions()).toEqual(expect.arrayContaining([RECORDS_COPY_REPLACED_ACTION, OTHER_COPY_STOPPED_ACTION]));
  });
});
