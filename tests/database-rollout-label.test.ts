import { expect, test } from 'vitest';
import { effectiveSecretRollout, toAdminMutation, type MutationRow } from '../packages/db/src/database-admin-worker';
import { describeSecretRollout } from '../apps/web/src/components/workspace/database-manage-model';

// A database password or user change that updates a Secret queues a change that rolls the new
// version out to the workloads. That change waits for approval in a Protected Environment, in one
// that reviews changes to resources, and whenever it would undo something changed outside Soldeck. The
// rollout label must say it waits, not that it is queued.

const row = (secretRollout: MutationRow['secret_rollout'], changeStatus: MutationRow['rollout_change_status']) => ({
  organization_id: 'org-1', id: 'mut-1', database_id: 'db-1', cloud_target_id: 'ct-1', project_id: 'example-project',
  instance_name: 'main', region: 'europe-west1', application_id: null, environment_id: 'env-1', environment_name: 'staging',
  protection_tier: 'standard', kind: 'create_user', object_name: 'app', user_type: 'BUILT_IN', user_host: null,
  status: 'succeeded', stage: 'complete', requested_by: 'user-1', confirmed_by: null, worker_lease_token: null,
  updated_at: new Date(0), created_at: new Date(0), completed_at: new Date(0), submission_started_at: null,
  provider_operation_project: null, provider_operation_name: null, staging_secret_id: null, staging_secret_version: null,
  destination_secret_id: 'app-password', destination_secret_version: '2', secret_rollout: secretRollout, cleanup_state: 'complete',
  rollout_change_status: changeStatus, rollout_change_id: 'chg-9', rollout_applied_at: null, recovery_code: null, reconcile_after: null,
}) as MutationRow;

test('a queued rollout whose change waits for approval reads as waiting, in a Standard environment too', () => {
  expect(toAdminMutation(row('queued', 'awaiting_confirmation')).secretRollout).toBe('awaiting_confirmation');
  expect(toAdminMutation(row('queued', 'planning')).secretRollout).toBe('queued');
  expect(toAdminMutation(row('queued', null)).secretRollout).toBe('queued');
  expect(effectiveSecretRollout('manual_required', 'awaiting_confirmation')).toBe('manual_required');
  expect(effectiveSecretRollout('awaiting_confirmation', 'awaiting_confirmation')).toBe('awaiting_confirmation');
});

test('the rollout note says the change waits for approval, without claiming the environment is Protected', () => {
  const waiting = describeSecretRollout('queued', 'chg-9', undefined, 'awaiting_confirmation');
  expect(waiting).toContain('waits for your approval (change chg-9)');
  expect(waiting).not.toMatch(/queued|Protected/);
  expect(describeSecretRollout('awaiting_confirmation', 'chg-9', undefined, 'awaiting_confirmation')).toBe(waiting);
  expect(describeSecretRollout('queued', 'chg-9', undefined, 'planning')).toContain('currently planning');
  expect(describeSecretRollout('queued', 'chg-9')).toContain('Rollout queued');
});
