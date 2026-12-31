/**
 * Human-readable labels for Audit Log action and outcome enums.
 * Filter values sent to the API always stay the raw database enum strings.
 */

/** Internal grouping actions written behind the scenes; omitted from Activity's merged timeline and Action filter. */
export const INTERNAL_APPLICATION_ACTIONS = ['application_created', 'application_renamed', 'application_deleted'] as const;

const ACTION_LABELS: Record<string, string> = {
  // Projects (cloud targets)
  registered: 'Connect project',
  reconnected: 'Reconnect project',
  disconnected: 'Disconnect project',
  project_renamed: 'Rename project',
  project_created: 'Create project',
  project_deleted: 'Delete project from Google Cloud',
  project_deleted_outside: 'Project found deleted in Google Cloud',
  project_restored: 'Restore project',
  deleted_project_removed: 'Remove deleted project from the list',
  verification_requested: 'Check connection',
  verified: 'Check connection',

  // Install id (copied databases)
  install_id_rotated: 'New install id (database copied)',
  install_take_over: 'This install replaces the original',
  install_take_over_notice_closed: 'Closed the notice about an install take-over',
  install_copy_confirmed: 'This is a copy (environments stay locked)',
  install_copy_answer_cleared: 'Ask again: is this install replacing the original?',
  install_cost_confirmation_changed: 'Change the amount for expensive changes',
  environment_record_forgotten: 'Forget environment (copied database)',

  // "This is mine": claiming an orphaned resource of another (or a forgotten) Soldeck install
  resource_claim_requested: 'Claim resource ("This is mine")',
  resource_claim_refused: 'Claim resource ("This is mine")',
  resource_claim_completed: 'Claim resource ("This is mine")',
  resource_claim_failed: 'Claim resource ("This is mine")',

  // Rebuilding an environment from its records copy in the project's records bucket
  environment_rebuild_requested: 'Rebuild environment from records: asked',
  environment_rebuild_refused: 'Rebuild environment from records: refused',
  environment_rebuilt: 'Rebuild environment from records: rebuilt',
  // A records copy in the bucket that is newer than this database, or written by another running copy
  records_copy_replaced: 'Replace the records copy in the bucket with this database',
  records_copy_other_stopped: 'The other running copy of this install is stopped',

  // Sync / discovery
  discovery_requested: 'Request project sync',
  discovered: 'Sync project',
  outside_change_auto_resolved: 'Close changes Soldeck made itself',
  outside_change_resolved: 'Resolve outside change',

  // Cost scans (cloud audits)
  cloud_audit_requested: 'Request cost scan',
  cloud_audit_completed: 'Run cost scan',

  // Environments (internal application_* entries stay distinct from environment_* when raw steps are shown)
  application_created: 'Create environment group',
  application_renamed: 'Rename environment group',
  application_deleted: 'Delete environment group',
  environment_created: 'Create environment',
  environment_renamed: 'Rename environment',
  environment_deleted: 'Delete environment',
  environment_protection_changed: 'Update environment protection',
  environment_review_changed: 'Update change review',
  environment_image_cleanup_changed: 'Update image cleanup',
  image_cleanup_applied: 'Apply image cleanup',
  image_cleanup_apply_requested: 'Request image cleanup',
  cloud_run_revision_deleted: 'Delete old revision',
  application_deletion_requested: 'Request application deletion',
  application_deletion_environment: 'Delete environment of application',
  application_deletion_retried: 'Retry application deletion',
  application_deletion_cancelled: 'Cancel application deletion',
  application_deletion_incomplete: 'Application deletion incomplete',
  application_deletion_completed: 'Delete application',
  environment_teardown_requested: 'Request environment teardown',
  environment_teardown_planned: 'Preview environment teardown',
  environment_teardown_confirmed: 'Confirm environment teardown',
  environment_teardown_discarded: 'Discard environment teardown',
  environment_teardown_preview_outdated: 'Preview environment teardown again',
  environment_teardown_completed: 'Tear down environment',
  environment_teardown_failed: 'Tear down environment',
  environment_teardown_recovery_requested: 'Request teardown recovery',
  environment_teardown_recovery_required: 'Check teardown recovery',
  environment_teardown_finishing: 'Finish teardown when Google releases the network',

  // Structural changes & blueprints
  blueprint_launch: 'Launch blueprint',
  blueprint_setup_completed: 'Set up blueprint database',
  blueprint_setup_failed: 'Blueprint database setup stopped',
  blueprint_setup_waiting: 'Blueprint database setup waits',
  blueprint_setup_retry: 'Try blueprint database setup again',
  structural_plan_requested: 'Preview resource change',
  structural_change_confirmed: 'Confirm resource change',
  structural_setup_required: 'Wait for records bucket approval',
  structural_setup_approved: 'Approve records bucket',
  structural_outside_changes_held: 'Hold change that undoes outside or unfinished edits',
  structural_change_discarded: 'Discard resource change',
  structural_preview_outdated: 'Preview resource change again',
  structural_change_applied: 'Apply resource change',
  structural_change_failed: 'Apply resource change',
  structural_change_reconciled: 'Recover resource change',
  structural_change_recovery_requested: 'Request change recovery',
  structural_service_traffic: 'Send traffic to new settings',
  structural_mutation_blocked: 'Block change to existing resource',

  // Deployments
  deployment_source_authorized: 'Connect deployment source',
  deployment_requested: 'Start deployment',
  deployment_completed: 'Deploy service',
  deployment_failed: 'Deploy service',
  deployment_candidate_health_checked: 'Check deployment health',
  deployment_build_recovery_requested: 'Request build recovery',
  deployment_build_abandoned: 'Abandon deployment build',
  deployment_migration_recheck_requested: 'Recheck migration',
  deployment_migration_abandoned: 'Abandon migration',
  deployment_rollout_recheck_requested: 'Recheck rollout',
  deployment_rollout_abandoned: 'Abandon rollout',

  // Operations
  operation_requested: 'Start operation',
  operation_confirmed: 'Confirm operation',
  operation_completed: 'Run operation',
  operation_failed: 'Run operation',
  operation_cancelled: 'Cancel operation',
  operation_reconciliation_resumed: 'Resume operation check',

  // Services, jobs, buckets, secrets, databases
  service_traffic_update: 'Update service traffic',
  service_rollback: 'Roll back service',
  service_auto_promotion_resumed: 'Resume auto-promotion',
  service_domain_create: 'Add custom domain',
  service_domain_delete: 'Remove custom domain',
  service_cache_clear: 'Clear cached copies',
  job_run: 'Run job',
  job_run_override: 'Run job with overrides',
  job_execution_cancel: 'Cancel job execution',
  job_schedule_pause: 'Pause job schedule',
  job_schedule_resume: 'Resume job schedule',
  bucket_delete: 'Delete bucket',
  bucket_empty_and_delete: 'Empty and delete bucket',
  external_resource_delete: 'Delete from Google Cloud',
  state_bucket_move: 'Move Soldeck records to project bucket',
  state_bucket_legacy_backfill: 'Keep existing projects on the shared records bucket',
  secret_staged: 'Stage secret version',
  secret_published: 'Publish secret version',
  secret_updated: 'Update secret',
  secret_value_set: 'Set secret value',
  database_created: 'Create database',
  database_user_created: 'Create database user',
  database_password_rotated: 'Rotate database password',
  retained_backup_delete_requested: 'Delete backup of a deleted database',
  retained_backup_delete: 'Delete backup of a deleted database',

  // IAM & APIs
  gcp_api_enable: 'Enable API',
  gcp_api_disable: 'Disable API',
  iam_binding_grant: 'Grant IAM role',
  iam_binding_revoke: 'Revoke IAM role',
  iam_member_access: 'Change member access',
  iam_sa_create: 'Create service account',
  iam_sa_disable: 'Disable service account',
  iam_sa_enable: 'Enable service account',

  // AI agents: their keys, and the proposals they leave for a person to use or dismiss
  agent_key_created: 'Create AI agent key',
  agent_key_revoked: 'Revoke AI agent key',
  agent_proposal_left: 'AI agent leaves a proposal',
  agent_proposal_withdrawn: 'AI agent withdraws its proposal',
  agent_proposal_dismissed: 'Dismiss AI agent proposal',
  agent_proposal_used: 'Use AI agent proposal',

  // Billing
  billing_refresh: 'Refresh billing data',
  billing_export_config_saved: 'Save billing export settings',
  billing_export_config_cleared: 'Clear billing export settings',
  billing_budget_create: 'Create budget alert',
  billing_budget_update: 'Change budget alert',
  billing_budget_delete: 'Delete budget alert',
};

const OUTCOME_LABELS: Record<string, string> = {
  awaiting_confirmation: 'Waiting for confirmation',
  succeeded: 'Succeeded',
  failed: 'Failed',
  partial: 'Partial',
  queued: 'Queued',
  requested: 'Requested',
  running: 'Running',
  healthy: 'Healthy',
  unhealthy: 'Unhealthy',
  rejected: 'Rejected',
  blocked: 'Blocked',
  refused: 'Refused',
  cancelled: 'Cancelled',
  expired: 'Expired',
  pending: 'Pending',
  unknown: 'Unknown',
  recovery_required: 'Needs recovery',
  discarded: 'Discarded',
  rolled_back: 'Rolled back',
  destroyed: 'Destroyed',
  resolved: 'Resolved',
  error: 'Error',
  moved: 'Traffic moved',
  kept: 'Traffic kept',
  not_ready: 'Revision not ready',
  not_moved: 'Traffic not moved',
};

/** Kept upper-case when an unknown enum falls back to sentence case. */
const ACRONYMS = new Set(['gcp', 'api', 'iam', 'sql', 'url', 'id', 'sa', 'dns', 'ip']);

function toSentenceCase(raw: string): string {
  const words = raw
    .trim()
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .split(' ')
    .filter(Boolean);
  if (words.length === 0) return '';
  const sentence = words
    .map(word => word.toLowerCase())
    .map(word => (ACRONYMS.has(word) ? word.toUpperCase() : word))
    .join(' ');
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

export function auditActionLabel(action: string): string {
  const trimmed = action.trim();
  if (!trimmed) return 'Activity';
  const mapped = ACTION_LABELS[trimmed] ?? ACTION_LABELS[trimmed.toLowerCase()];
  if (mapped) return mapped;
  return toSentenceCase(trimmed) || 'Activity';
}

export function auditOutcomeLabel(outcome: string): string {
  const trimmed = outcome.trim();
  if (!trimmed) return 'Unknown';
  const mapped = OUTCOME_LABELS[trimmed] ?? OUTCOME_LABELS[trimmed.toLowerCase()];
  if (mapped) return mapped;
  return toSentenceCase(trimmed) || 'Unknown';
}

/* ------------------------------------------------------------------ */
/* Activity categories                                                 */
/* ------------------------------------------------------------------ */

/** Activity filter categories. `all` is the unfiltered view. */
export type ActivityCategory = 'all' | 'deployments' | 'infrastructure' | 'operations' | 'access' | 'billing' | 'sync';
/** A concrete category; every action belongs to exactly one. */
export type ActivityEventCategory = Exclude<ActivityCategory, 'all'>;

export const ACTIVITY_CATEGORIES: readonly ActivityCategory[] = [
  'all', 'deployments', 'infrastructure', 'operations', 'access', 'billing', 'sync',
];

export const ACTIVITY_CATEGORY_LABELS: Record<ActivityCategory, string> = {
  all: 'All',
  deployments: 'Deployments',
  infrastructure: 'Infrastructure changes',
  operations: 'Operations',
  access: 'Access',
  billing: 'Billing',
  sync: 'Sync',
};

/** Where an action lands when it is not listed below. */
export const DEFAULT_ACTIVITY_CATEGORY: ActivityEventCategory = 'infrastructure';

const ACTION_CATEGORIES: Record<string, ActivityEventCategory> = {
  // Project connection and discovery
  registered: 'sync',
  reconnected: 'sync',
  disconnected: 'sync',
  project_renamed: 'sync',
  // A new Google Cloud project, created from Soldeck
  project_created: 'infrastructure',
  // A Google Cloud project deleted or restored (from Soldeck, or found deleted)
  project_deleted: 'infrastructure',
  project_deleted_outside: 'infrastructure',
  project_restored: 'infrastructure',
  deleted_project_removed: 'sync',
  verification_requested: 'sync',
  verified: 'sync',
  install_id_rotated: 'access',
  install_take_over: 'access',
  install_take_over_notice_closed: 'access',
  install_copy_confirmed: 'access',
  install_copy_answer_cleared: 'access',
  install_cost_confirmation_changed: 'billing',
  environment_record_forgotten: 'infrastructure',
  resource_claim_requested: 'infrastructure',
  resource_claim_refused: 'infrastructure',
  resource_claim_completed: 'infrastructure',
  resource_claim_failed: 'infrastructure',
  environment_rebuild_requested: 'infrastructure',
  environment_rebuild_refused: 'infrastructure',
  environment_rebuilt: 'infrastructure',
  records_copy_replaced: 'infrastructure',
  records_copy_other_stopped: 'access',
  discovery_requested: 'sync',
  discovered: 'sync',
  outside_change_auto_resolved: 'sync',
  outside_change_resolved: 'sync',

  // Cost scans and billing
  cloud_audit_requested: 'billing',
  cloud_audit_completed: 'billing',
  billing_refresh: 'billing',
  billing_export_config_saved: 'billing',
  billing_export_config_cleared: 'billing',
  billing_budget_create: 'billing',
  billing_budget_update: 'billing',
  billing_budget_delete: 'billing',

  // Environments, blueprints, and structural changes
  application_created: 'infrastructure',
  application_renamed: 'infrastructure',
  application_deleted: 'infrastructure',
  environment_created: 'infrastructure',
  environment_renamed: 'infrastructure',
  environment_deleted: 'infrastructure',
  environment_protection_changed: 'infrastructure',
  environment_review_changed: 'infrastructure',
  environment_image_cleanup_changed: 'infrastructure',
  image_cleanup_applied: 'infrastructure',
  image_cleanup_apply_requested: 'infrastructure',
  cloud_run_revision_deleted: 'infrastructure',
  application_deletion_requested: 'infrastructure',
  application_deletion_environment: 'infrastructure',
  application_deletion_retried: 'infrastructure',
  application_deletion_cancelled: 'infrastructure',
  application_deletion_incomplete: 'infrastructure',
  application_deletion_completed: 'infrastructure',
  environment_teardown_requested: 'infrastructure',
  environment_teardown_planned: 'infrastructure',
  environment_teardown_confirmed: 'infrastructure',
  environment_teardown_discarded: 'infrastructure',
  environment_teardown_preview_outdated: 'infrastructure',
  environment_teardown_completed: 'infrastructure',
  environment_teardown_failed: 'infrastructure',
  environment_teardown_recovery_requested: 'infrastructure',
  environment_teardown_recovery_required: 'infrastructure',
  environment_teardown_finishing: 'infrastructure',
  blueprint_launch: 'infrastructure',
  blueprint_setup_completed: 'infrastructure',
  blueprint_setup_failed: 'infrastructure',
  blueprint_setup_waiting: 'infrastructure',
  blueprint_setup_retry: 'infrastructure',
  structural_plan_requested: 'infrastructure',
  structural_change_confirmed: 'infrastructure',
  structural_setup_required: 'infrastructure',
  structural_setup_approved: 'infrastructure',
  structural_outside_changes_held: 'infrastructure',
  structural_service_traffic: 'infrastructure',
  structural_change_discarded: 'infrastructure',
  structural_preview_outdated: 'infrastructure',
  structural_change_applied: 'infrastructure',
  structural_change_failed: 'infrastructure',
  structural_change_reconciled: 'infrastructure',
  structural_change_recovery_requested: 'infrastructure',
  structural_mutation_blocked: 'infrastructure',
  service_domain_create: 'infrastructure',
  service_domain_delete: 'infrastructure',
  database_created: 'infrastructure',

  // Deployments
  deployment_source_authorized: 'deployments',
  deployment_requested: 'deployments',
  deployment_completed: 'deployments',
  deployment_failed: 'deployments',
  deployment_candidate_health_checked: 'deployments',
  deployment_build_recovery_requested: 'deployments',
  deployment_build_abandoned: 'deployments',
  deployment_migration_recheck_requested: 'deployments',
  deployment_migration_abandoned: 'deployments',
  deployment_rollout_recheck_requested: 'deployments',
  deployment_rollout_abandoned: 'deployments',
  service_auto_promotion_resumed: 'deployments',

  // Day-2 operations on existing resources
  operation_requested: 'operations',
  operation_confirmed: 'operations',
  operation_completed: 'operations',
  operation_failed: 'operations',
  operation_cancelled: 'operations',
  operation_reconciliation_resumed: 'operations',
  service_traffic_update: 'operations',
  service_rollback: 'operations',
  service_cache_clear: 'operations',
  job_run: 'operations',
  job_run_override: 'operations',
  job_execution_cancel: 'operations',
  job_schedule_pause: 'operations',
  job_schedule_resume: 'operations',
  bucket_delete: 'operations',
  bucket_empty_and_delete: 'operations',
  external_resource_delete: 'operations',
  state_bucket_move: 'operations',
  state_bucket_legacy_backfill: 'operations',
  secret_staged: 'operations',
  secret_published: 'operations',
  secret_updated: 'operations',
  secret_value_set: 'operations',
  retained_backup_delete_requested: 'operations',
  retained_backup_delete: 'operations',

  // Access: IAM, APIs, database users
  gcp_api_enable: 'access',
  gcp_api_disable: 'access',
  iam_binding_grant: 'access',
  iam_binding_revoke: 'access',
  iam_member_access: 'access',
  iam_sa_create: 'access',
  iam_sa_disable: 'access',
  iam_sa_enable: 'access',
  database_user_created: 'access',
  database_password_rotated: 'access',
  agent_key_created: 'access',
  agent_key_revoked: 'access',

  // AI agent proposals: no group fits better; "Use" sits with the resource change it became
  agent_proposal_left: 'infrastructure',
  agent_proposal_withdrawn: 'infrastructure',
  agent_proposal_dismissed: 'infrastructure',
  agent_proposal_used: 'infrastructure',
};

export function isActivityCategory(value: unknown): value is ActivityCategory {
  return typeof value === 'string' && (ACTIVITY_CATEGORIES as readonly string[]).includes(value);
}

/** The category an audit action belongs to. Unknown actions count as infrastructure changes. */
export function auditActionCategory(action: string): ActivityEventCategory {
  const trimmed = action.trim();
  return ACTION_CATEGORIES[trimmed] ?? ACTION_CATEGORIES[trimmed.toLowerCase()] ?? DEFAULT_ACTIVITY_CATEGORY;
}

/** Every known action in a category, sorted. `all` returns every known action. */
export function actionsForCategory(category: ActivityCategory): string[] {
  return Object.keys(ACTION_CATEGORIES)
    .filter(action => category === 'all' || ACTION_CATEGORIES[action] === category)
    .sort();
}

/** Every action that has a human label. */
export function knownAuditActions(): string[] {
  return Object.keys(ACTION_LABELS).sort();
}

/**
 * Steps of one action, keyed by the action whose label names the outcome. The Action filter
 * offers each group once ("Sync project"), and picking it matches the request and the result.
 * Actions not listed form a group with every action that has the same label.
 */
const ACTION_FILTER_GROUPS: Record<string, { label?: string; members: readonly string[] }> = {
  discovered: { members: ['discovery_requested'] },
  cloud_audit_completed: { members: ['cloud_audit_requested'] },
  gcp_api_enable: { members: ['gcp_api_enable_requested'] },
  retained_backup_delete: { members: ['retained_backup_delete_requested'] },
  gcp_api_disable: { members: ['gcp_api_disable_requested'] },
  application_deletion_completed: {
    members: [
      'application_deletion_requested', 'application_deletion_environment', 'application_deletion_retried',
      'application_deletion_cancelled', 'application_deletion_incomplete',
    ],
  },
  environment_teardown_completed: {
    members: ['environment_teardown_requested', 'environment_teardown_planned', 'environment_teardown_confirmed', 'environment_teardown_failed',
      'environment_teardown_finishing'],
  },
  environment_teardown_recovery_requested: {
    label: 'Recover environment teardown', members: ['environment_teardown_recovery_required'],
  },
  structural_change_applied: {
    members: ['structural_plan_requested', 'structural_change_confirmed', 'structural_change_failed', 'structural_service_traffic'],
  },
  structural_change_recovery_requested: {
    label: 'Recover resource change', members: ['structural_change_reconciled'],
  },
  deployment_completed: { members: ['deployment_requested', 'deployment_failed', 'deployment_candidate_health_checked'] },
  operation_completed: { members: ['operation_requested', 'operation_confirmed', 'operation_failed'] },
  secret_published: { members: ['secret_staged'] },
};

const FILTER_GROUP_OF = new Map<string, string>(
  Object.entries(ACTION_FILTER_GROUPS).flatMap(([lead, group]) => [[lead, lead], ...group.members.map(member => [member, lead] as [string, string])]),
);

/** The label of the outcome an action belongs to, as the Action filter shows it ("Sync project"). */
export function auditActionFilterLabel(action: string): string {
  const lead = FILTER_GROUP_OF.get(action.trim());
  return lead ? ACTION_FILTER_GROUPS[lead].label ?? auditActionLabel(lead) : auditActionLabel(action);
}

/**
 * Every action the Action filter matches when `action` is picked: the request, steps and result
 * of the same outcome, and every action with the same label, including `action` itself. Any
 * member works as the filter value, so links with an older value keep working.
 */
export function actionsWithSameLabel(action: string): string[] {
  const lead = FILTER_GROUP_OF.get(action.trim());
  const grouped = lead ? [lead, ...ACTION_FILTER_GROUPS[lead].members] : [];
  const label = auditActionLabel(lead ?? action);
  const same = Object.keys(ACTION_LABELS).filter(item => ACTION_LABELS[item] === label && !FILTER_GROUP_OF.has(item));
  return [...new Set([action, ...grouped, ...(lead ? [] : same)])].sort();
}
