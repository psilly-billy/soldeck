// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminMutationBanner } from '../apps/web/src/components/workspace/database-manage';
import { ADMIN_RECOVERY_CODES, type AdminMutationRecord } from '../packages/core/src/database-admin';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeMutation(overrides: Partial<AdminMutationRecord> = {}): AdminMutationRecord {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    databaseId: '22222222-2222-4222-8222-222222222222',
    kind: 'create_database',
    name: 'analytics',
    status: 'recovery_required',
    stage: 'submission_unknown',
    secretRollout: 'not_applicable',
    recoveryCode: ADMIN_RECOVERY_CODES.SQL_SUBMISSION_UNKNOWN,
    ...overrides,
  };
}

test('recovery controls are usable by anyone signed in and link directly to Google Cloud Console', () => {
  render(
    <AdminMutationBanner
      mutations={[makeMutation()]}
      reconcilingId={null}
      onReconcile={vi.fn()}
      projectId="proj-1"
      instanceName="primary-db"
      environmentName="prod"
      protectionTier="protected"
    />,
  );
  expect(screen.queryByRole('note')).toBeNull();
  expect(document.body.textContent).not.toMatch(/\(Admin\)|administrator/i);
  const opsLink = screen.getByRole('link', { name: /Open Cloud SQL operations/i });
  expect(opsLink.getAttribute('href')).toBe('https://console.cloud.google.com/sql/instances/primary-db/operations?project=proj-1');
  const logsLink = screen.getByRole('link', { name: /Open Cloud SQL audit logs/i });
  expect(logsLink.getAttribute('href')).toBe('https://console.cloud.google.com/logs/query;query=resource.type%3D%22cloudsql_database%22%0AlogName%3A%22cloudaudit.googleapis.com%22?project=proj-1');
  expect(screen.getByRole('button', { name: /Link Cloud SQL operation/i }).getAttribute('aria-disabled')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /Link Cloud SQL operation/i }));
  expect(screen.getByLabelText('Cloud SQL operation ID')).toBeTruthy();
});

test('attach_provider_operation form validates inputs and requires audit evidence for rotations', () => {
  const onReconcile = vi.fn();
  render(
    <AdminMutationBanner
      mutations={[makeMutation({ kind: 'rotate_password', name: 'app_user' })]}
      reconcilingId={null}
      onReconcile={onReconcile}
      projectId="proj-1"
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: /Link Cloud SQL operation/i }));
  fireEvent.change(screen.getByLabelText('Cloud SQL operation ID'), { target: { value: 'op-123' } });
  fireEvent.click(screen.getByRole('button', { name: /Link operation and check/i }));
  expect(screen.getByRole('alert').textContent).toMatch(/audit log entry ID/i);
  expect(onReconcile).not.toHaveBeenCalled();

  fireEvent.change(screen.getByLabelText('Audit log entry ID'), { target: { value: 'log-entry-42' } });
  fireEvent.change(screen.getByLabelText('What the log entry shows'), { target: { value: 'Verified UPDATE_USER for app_user' } });
  fireEvent.click(screen.getByRole('button', { name: /Link operation and check/i }));
  expect(onReconcile).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111', {
    action: 'attach_provider_operation',
    providerOperation: { projectId: 'proj-1', operationName: 'op-123' },
    auditEvidence: { logEntryId: 'log-entry-42', summary: 'Verified UPDATE_USER for app_user' },
  });
});

test('release_unsubmitted form preserves safety gates: mutation ID, note, checkboxes, and Protected confirmation', () => {
  const onReconcile = vi.fn();
  const mutation = makeMutation();
  render(
    <AdminMutationBanner
      mutations={[mutation]}
      reconcilingId={null}
      onReconcile={onReconcile}
      projectId="proj-1"
      environmentName="prod"
      protectionTier="protected"
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: /Unblock without sending/i }));
  fireEvent.change(screen.getByLabelText('Change ID confirmation'), { target: { value: mutation.id } });
  fireEvent.change(screen.getByLabelText('Where you checked (for your Activity log)'), { target: { value: 'audit-query-99' } });
  fireEvent.change(screen.getByLabelText('Why you are sure Cloud SQL never got it'), {
    target: { value: 'Worker crashed prior to HTTP send; audit logs confirmed zero calls.' },
  });
  for (const box of screen.getAllByRole('checkbox')) {
    fireEvent.click(box);
  }
  fireEvent.click(screen.getByRole('button', { name: /Confirm and unblock database/i }));
  expect(screen.getByRole('alert').textContent).toMatch(/Type "prod"/i);
  expect(onReconcile).not.toHaveBeenCalled();

  fireEvent.change(screen.getByLabelText('Protected environment confirmation'), { target: { value: 'prod' } });
  fireEvent.click(screen.getByRole('button', { name: /Confirm and unblock database/i }));
  expect(onReconcile).toHaveBeenCalledWith(mutation.id, {
    action: 'release_unsubmitted',
    mutationConfirmation: mutation.id,
    evidenceRef: 'audit-query-99',
    explanation: 'Worker crashed prior to HTTP send; audit logs confirmed zero calls.',
    auditCoverageVerified: true,
    executorStoppedVerified: true,
    confirmation: 'prod',
  });
});

test('adopt_destination_version links to Secret Manager, validates numeric version, and submits exact payload', () => {
  const onReconcile = vi.fn();
  const mutation = makeMutation({
    kind: 'rotate_password',
    name: 'app_user',
    stage: 'recovery_required',
    recoveryCode: ADMIN_RECOVERY_CODES.SECRET_PUBLICATION_AMBIGUOUS,
    secretId: 'db-password',
  });
  render(<AdminMutationBanner mutations={[mutation]} reconcilingId={null} onReconcile={onReconcile} projectId="proj-1" />);
  const secretLink = screen.getByRole('link', { name: /Open Secret Manager/i });
  expect(secretLink.getAttribute('href')).toBe('https://console.cloud.google.com/security/secret-manager/secret/db-password/versions?project=proj-1');
  fireEvent.click(screen.getByRole('button', { name: /Use saved secret version/i }));
  fireEvent.change(screen.getByLabelText('Secret version number'), { target: { value: 'latest' } });
  fireEvent.click(screen.getByRole('button', { name: /Check and use version/i }));
  expect(screen.getByRole('alert').textContent).toMatch(/positive whole number/i);
  expect(onReconcile).not.toHaveBeenCalled();

  fireEvent.change(screen.getByLabelText('Secret version number'), { target: { value: '4' } });
  fireEvent.click(screen.getByRole('button', { name: /Check and use version/i }));
  expect(onReconcile).toHaveBeenCalledWith(mutation.id, { action: 'adopt_destination_version', secretVersion: '4' });
});

test('retry_with_password validates password, submits payload, clears password input, and supports pre-submission cancel', () => {
  const onReconcile = vi.fn();
  const mutation = makeMutation({
    kind: 'create_user',
    name: 'app_user',
    stage: 'recovery_required',
    recoveryCode: ADMIN_RECOVERY_CODES.PASSWORD_REENTRY_REQUIRED,
  });
  render(<AdminMutationBanner mutations={[mutation]} reconcilingId={null} onReconcile={onReconcile} />);

  fireEvent.click(screen.getByRole('button', { name: /Stop this change and unblock the database/i }));
  expect(onReconcile).toHaveBeenCalledWith(mutation.id, { action: 'cancel' });

  onReconcile.mockClear();
  fireEvent.click(screen.getByRole('button', { name: /Retry with password/i }));
  const input = screen.getByLabelText('Retry password') as HTMLInputElement;
  fireEvent.change(input, { target: { value: 'short' } });
  fireEvent.click(screen.getByRole('button', { name: /Try again with this password/i }));
  expect(screen.getByRole('alert').textContent).toMatch(/8 and 1024/i);

  fireEvent.change(input, { target: { value: 'Strong-Password-2026!' } });
  fireEvent.click(screen.getByRole('button', { name: /Try again with this password/i }));
  expect(onReconcile).toHaveBeenCalledWith(mutation.id, {
    action: 'retry_with_password',
    password: 'Strong-Password-2026!',
  });
  expect(input.value).toBe('');
});

test('cutover actions (confirm_cutover, retry_rollout, complete_manual_cutover) submit exact payloads and render plan preview', () => {
  const onReconcile = vi.fn();
  const validDigest = 'a'.repeat(64);
  const approvalMutation = makeMutation({
    kind: 'rotate_password',
    name: 'app_user',
    stage: 'awaiting_cutover_approval',
    recoveryCode: ADMIN_RECOVERY_CODES.CUTOVER_APPROVAL_REQUIRED,
    cutoverStrategy: 'managed_maintenance',
    cutoverPlanDigest: validDigest,
    cutoverPlanDiff: { toAdd: 0, toChange: 1, toDestroy: 0 },
    cutoverPlanOutput: '~ Secret db-password -> version 2\nPlan: 0 to add, 1 to change, 0 to destroy.',
    secretId: 'db-password',
    secretVersion: '2',
    cutoverConsumers: [{ resourceId: 'svc-1', resourceType: 'service', name: 'api-svc', secretVersion: '1' }],
  });
  render(
    <AdminMutationBanner
      mutations={[approvalMutation]}
      reconcilingId={null}
      onReconcile={onReconcile}
      environmentName="prod"
      protectionTier="protected"
    />,
  );
  expect(screen.getByText(/api-svc \(service\)/i)).toBeTruthy();
  expect(screen.getByText('Change preview: 0 to add, 1 to change, 0 to remove.')).toBeTruthy();
  expect(screen.getByText(/Apps that use this password: api-svc \(service\)/)).toBeTruthy();
  // The preview fingerprint only appears under Technical details, never as visible text.
  expect(screen.getByText('Technical details').closest('details')?.textContent).toContain(validDigest);
  expect(screen.queryByText(/Plan digest|Planned changes/)).toBeNull();
  expect(screen.getByText(/Secret db-password -> version 2/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /Approve switch-over/i }));
  fireEvent.change(screen.getByLabelText('Protected switch-over confirmation'), { target: { value: 'prod' } });
  fireEvent.click(screen.getByRole('button', { name: /Approve and switch over/i }));
  expect(onReconcile).toHaveBeenCalledWith(approvalMutation.id, {
    action: 'confirm_cutover',
    planDigest: validDigest,
    confirmation: 'prod',
  });

  // L1: Approval stays disabled when cutoverPlanDigest is absent.
  cleanup();
  onReconcile.mockClear();
  render(
    <AdminMutationBanner
      mutations={[
        makeMutation({
          kind: 'rotate_password',
          name: 'app_user',
          stage: 'awaiting_cutover_approval',
          recoveryCode: ADMIN_RECOVERY_CODES.CUTOVER_APPROVAL_REQUIRED,
          cutoverStrategy: 'managed_maintenance',
          cutoverPlanDigest: undefined,
        }),
      ]}
      reconcilingId={null}
      onReconcile={onReconcile}
      environmentName="prod"
      protectionTier="protected"
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: /Approve switch-over/i }));
  const execButton = screen.getByRole('button', { name: /Approve and switch over/i }) as HTMLButtonElement;
  expect(execButton.disabled).toBe(true);

  cleanup();
  onReconcile.mockClear();
  const failedRollout = makeMutation({
    kind: 'rotate_password',
    name: 'app_user',
    stage: 'rolling_out',
    recoveryCode: ADMIN_RECOVERY_CODES.CUTOVER_ROLLOUT_FAILED,
  });
  render(<AdminMutationBanner mutations={[failedRollout]} reconcilingId={null} onReconcile={onReconcile} />);
  fireEvent.click(screen.getByRole('button', { name: /Retry rollout/i }));
  expect(onReconcile).toHaveBeenCalledWith(failedRollout.id, { action: 'retry_rollout' });

  cleanup();
  onReconcile.mockClear();
  const manualCutover = makeMutation({
    kind: 'rotate_password',
    name: 'app_user',
    stage: 'awaiting_manual_cutover',
    recoveryCode: ADMIN_RECOVERY_CODES.MANUAL_CUTOVER_REQUIRED,
    cutoverStrategy: 'manual_maintenance',
  });
  render(
    <AdminMutationBanner
      mutations={[manualCutover]}
      reconcilingId={null}
      onReconcile={onReconcile}
      environmentName="prod"
      protectionTier="protected"
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: /Complete manual switch-over/i }));
  fireEvent.change(screen.getByLabelText('Manual switch-over verification note'), {
    target: { value: 'Updated all manual clients and verified logins.' },
  });
  fireEvent.change(screen.getByLabelText('Protected manual completion confirmation'), { target: { value: 'prod' } });
  fireEvent.click(screen.getByRole('button', { name: /Record switch-over as complete/i }));
  expect(onReconcile).toHaveBeenCalledWith(manualCutover.id, {
    action: 'complete_manual_cutover',
    verificationNote: 'Updated all manual clients and verified logins.',
    confirmation: 'prod',
  });
});
