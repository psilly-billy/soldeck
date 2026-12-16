import { expect, test } from 'vitest';
import {
  ADMIN_RECOVERY_CODES,
  type AdminMutationRecord,
  type AdminMutationResult,
} from '../packages/core/src/database-admin';
import type { DatabaseBackupRecord, LiveDatabaseBackup, OperationRecord } from '../packages/core/src/operations';
import { liveItemFromOperation, type WorkspaceResource } from '../apps/web/src/components/workspace/model';
import {
  backupDeleteConfirmationMatches,
  buildBackupDeleteRequestPayload,
  buildRestoreRequestPayload,
  classifyAdminMutationResult,
  databaseRecoveryConsoleLinks,
  formatBackupTypeLabel,
  isDeletableBackup,
  describeAdminMutation,
  describeTransferIamCleanup,
  formatRestoreConfirmationSummary,
  recoveryInstructionsForCode,
  managedSecretsForEnvironment,
  mergeDatabaseBackups,
  userRequiresConfirmation,
} from '../apps/web/src/components/workspace/database-manage-model';

function makeResource(overrides: Partial<WorkspaceResource>): WorkspaceResource {
  return {
    key: 'managed:res-1',
    id: 'res-1',
    origin: 'managed',
    kind: 'database',
    name: 'db-target',
    region: 'europe-west1',
    status: 'healthy',
    tone: 'success',
    statusLabel: 'Live',
    consoleUrl: null,
    updatedAt: '2026-11-27T12:00:00.000Z',
    provisioned: true,
    busy: false,
    lastError: null,
    ...overrides,
  };
}

test('mergeDatabaseBackups deduplicates by source tuple, prefers live status, and blocks non-successful live restores', () => {
  const recorded: DatabaseBackupRecord[] = [
    {
      id: 'rec-1',
      organizationId: 'org-1',
      cloudTargetId: 'ct-1',
      environmentId: 'env-1',
      ownership: 'managed',
      databaseId: 'db-src',
      databaseName: 'source-db',
      sourceProjectId: 'proj-a',
      operationId: 'op-1',
      externalBackupId: '1001',
      status: 'succeeded',
      sizeBytes: 0,
      createdAt: '2026-11-27T10:00:00.000Z',
      completedAt: '2026-11-27T10:01:00.000Z',
    },
    {
      id: 'rec-only',
      organizationId: 'org-1',
      cloudTargetId: 'ct-1',
      environmentId: 'env-1',
      ownership: 'managed',
      databaseId: 'db-src',
      databaseName: 'source-db',
      sourceProjectId: 'proj-a',
      operationId: 'op-2',
      externalBackupId: '1000',
      status: 'succeeded',
      sizeBytes: 0,
      createdAt: '2026-11-27T09:00:00.000Z',
      completedAt: '2026-11-27T09:01:00.000Z',
    },
  ];
  const live: LiveDatabaseBackup[] = [
    {
      sourceOwnership: 'managed',
      sourceDatabaseId: 'db-src',
      externalBackupId: '1001',
      sourceProjectId: 'proj-a',
      sourceNativeName: 'source-db',
      status: 'SUCCESSFUL',
      type: 'ON_DEMAND',
      endTime: '2026-11-27T10:01:00.000Z',
    },
    {
      sourceOwnership: 'managed',
      sourceDatabaseId: 'db-src',
      externalBackupId: '1002',
      sourceProjectId: 'proj-a',
      sourceNativeName: 'source-db',
      status: 'SUCCESSFUL',
      type: 'AUTOMATED',
      endTime: '2026-11-27T11:00:00.000Z',
    },
    {
      sourceOwnership: 'managed',
      sourceDatabaseId: 'db-src',
      externalBackupId: '1003',
      sourceProjectId: 'proj-a',
      sourceNativeName: 'source-db',
      status: 'FAILED',
      type: 'AUTOMATED',
      endTime: '2026-11-27T11:30:00.000Z',
    },
    {
      sourceOwnership: 'managed',
      sourceDatabaseId: 'db-src',
      externalBackupId: '1004',
      sourceProjectId: 'proj-a',
      sourceNativeName: 'source-db',
      status: 'RUNNING',
      type: 'ON_DEMAND',
      startTime: '2026-11-27T11:45:00.000Z',
    },
    {
      sourceOwnership: 'managed',
      sourceDatabaseId: 'db-src',
      externalBackupId: 'bad-id',
      sourceProjectId: 'proj-a',
      sourceNativeName: 'source-db',
      status: 'SUCCESSFUL',
      type: 'AUTOMATED',
      endTime: '2026-11-27T11:50:00.000Z',
    },
  ];

  const merged = mergeDatabaseBackups(recorded, live, { projectId: 'proj-a', nativeName: 'source-db' });
  expect(merged.map(item => item.externalBackupId)).toEqual(['bad-id', '1004', '1003', '1002', '1001', '1000']);

  const deduped = merged.find(item => item.externalBackupId === '1001')!;
  expect(deduped.origin).toBe('both');
  expect(deduped.status).toBe('SUCCESSFUL');
  expect(deduped.restorable).toBe(true);
  expect(deduped.recordedBackupId).toBe('rec-1');

  expect(merged.find(item => item.externalBackupId === '1002')?.restorable).toBe(true);
  expect(merged.find(item => item.externalBackupId === '1003')?.restorable).toBe(false);
  expect(merged.find(item => item.externalBackupId === '1004')?.restorable).toBe(false);
  expect(merged.find(item => item.externalBackupId === 'bad-id')?.restorable).toBe(false);
  // Recorded by Soldeck but absent from the loaded Cloud SQL list of the same instance: deleted in GCP.
  expect(merged.find(item => item.externalBackupId === '1000')).toMatchObject({
    origin: 'recorded', restorable: false, liveAvailability: 'deleted_in_gcp',
  });
  expect(deduped.liveAvailability).toBeUndefined();
});

test('mergeDatabaseBackups never offers restore for recorded backups that Cloud SQL does not confirm', () => {
  const targetDb = makeResource({ id: 'db-target', name: 'target-db' });
  const record = (id: string, externalBackupId: string, overrides: Partial<DatabaseBackupRecord> = {}): DatabaseBackupRecord => ({
    id,
    organizationId: 'org-1',
    cloudTargetId: 'ct-1',
    environmentId: 'env-1',
    ownership: 'managed',
    databaseId: 'db-src',
    databaseName: 'source-db',
    sourceProjectId: 'proj-a',
    operationId: null,
    externalBackupId,
    status: 'succeeded',
    sizeBytes: 0,
    createdAt: '2026-11-27T09:00:00.000Z',
    completedAt: '2026-11-27T09:01:00.000Z',
    ...overrides,
  });
  const recorded = [
    record('rec-deleted', '1000'),
    record('rec-other-instance', '1001', { databaseName: 'previous-name' }),
    record('rec-failed', '1002', { status: 'failed' }),
  ];
  const source = { projectId: 'proj-a', nativeName: 'source-db' };

  // Cloud SQL was read (even if it now lists no backups at all): deleted backups are labelled and inert.
  const loaded = mergeDatabaseBackups(recorded, [], source, 'loaded');
  expect(loaded.find(item => item.recordedBackupId === 'rec-deleted')).toMatchObject({
    restorable: false, liveAvailability: 'deleted_in_gcp',
  });
  // A recorded backup of another instance is not covered by this live list, so it cannot be confirmed.
  expect(loaded.find(item => item.recordedBackupId === 'rec-other-instance')).toMatchObject({
    restorable: false, liveAvailability: 'unverified',
  });
  expect(loaded.find(item => item.recordedBackupId === 'rec-failed')).toMatchObject({ restorable: false, status: 'failed' });
  expect(loaded.find(item => item.recordedBackupId === 'rec-failed')?.liveAvailability).toBeUndefined();

  // Cloud SQL could not be read: history stays visible but nothing stale is offered for restore.
  const unavailable = mergeDatabaseBackups(recorded, [], source, 'unavailable');
  expect(unavailable.map(item => [item.recordedBackupId, item.restorable, item.liveAvailability])).toEqual([
    ['rec-deleted', false, 'unverified'],
    ['rec-other-instance', false, 'unverified'],
    ['rec-failed', false, undefined],
  ]);
  for (const item of [...loaded, ...unavailable]) {
    expect(() => buildRestoreRequestPayload(item, 'env-1', 'db-target', [targetDb])).toThrow('Only successful backups');
  }
});

test('buildRestoreRequestPayload serializes recorded vs live selectors and validates target eligibility', () => {
  const targetDb = makeResource({ id: 'db-target', name: 'target-db' });
  const recorded: DatabaseBackupRecord[] = [
    {
      id: 'rec-1',
      organizationId: 'org-1',
      cloudTargetId: 'ct-1',
      environmentId: 'env-1',
      ownership: 'managed',
      databaseId: 'db-src',
      databaseName: 'source-db',
      sourceProjectId: 'proj-a',
      operationId: 'op-1',
      externalBackupId: '1001',
      status: 'succeeded',
      sizeBytes: 0,
      createdAt: '2026-11-27T10:00:00.000Z',
      completedAt: '2026-11-27T10:01:00.000Z',
    },
  ];
  const live: LiveDatabaseBackup[] = [
    {
      sourceOwnership: 'managed',
      sourceDatabaseId: 'db-src',
      externalBackupId: '1001',
      sourceProjectId: 'proj-a',
      sourceNativeName: 'source-db',
      status: 'SUCCESSFUL',
      type: 'ON_DEMAND',
      endTime: '2026-11-27T10:01:00.000Z',
    },
    {
      sourceOwnership: 'managed',
      sourceDatabaseId: 'db-src',
      externalBackupId: '1002',
      sourceProjectId: 'proj-a',
      sourceNativeName: 'source-db',
      status: 'SUCCESSFUL',
      type: 'AUTOMATED',
      endTime: '2026-11-27T11:00:00.000Z',
    },
    {
      sourceOwnership: 'managed',
      sourceDatabaseId: 'db-src',
      externalBackupId: '1003',
      sourceProjectId: 'proj-a',
      sourceNativeName: 'source-db',
      status: 'FAILED',
      type: 'AUTOMATED',
      endTime: '2026-11-27T11:30:00.000Z',
    },
  ];
  const merged = mergeDatabaseBackups(recorded, live);
  const recItem = merged.find(item => item.externalBackupId === '1001')!;
  const liveItem = merged.find(item => item.externalBackupId === '1002')!;
  const failedItem = merged.find(item => item.externalBackupId === '1003')!;

  expect(buildRestoreRequestPayload(recItem, 'env-1', 'db-target', [targetDb])).toEqual({
    targetEnvironmentId: 'env-1',
    targetDatabaseId: 'db-target',
    backupId: 'rec-1',
  });
  expect(buildRestoreRequestPayload(liveItem, 'env-1', 'db-target', [targetDb])).toEqual({
    targetEnvironmentId: 'env-1',
    targetDatabaseId: 'db-target',
    liveBackup: {
      sourceOwnership: 'managed',
      sourceDatabaseId: 'db-src',
      externalBackupId: '1002',
    },
  });
  expect(() => buildRestoreRequestPayload(liveItem, 'env-1', 'missing-db', [targetDb])).toThrow('eligible');
  expect(() => buildRestoreRequestPayload(failedItem, 'env-1', 'db-target', [targetDb])).toThrow('Only successful backups');

  const summary = formatRestoreConfirmationSummary(liveItem, 'proj-a', 'target-db');
  expect(summary.routeLabel).toBe('proj-a/source-db → proj-a/target-db');
  expect(summary.warning).toContain('1002');
  expect(summary.warning).toContain('proj-a/source-db → proj-a/target-db');
});

test('legacy recorded backup with null sourceProjectId merged with matching live backup submits liveBackup selector', () => {
  const targetDb = makeResource({ id: 'db-target', name: 'target-db' });
  const legacyRecorded: DatabaseBackupRecord[] = [
    {
      id: 'rec-legacy',
      organizationId: 'org-1',
      cloudTargetId: 'ct-1',
      environmentId: 'env-1',
      ownership: 'managed',
      databaseId: 'db-src',
      databaseName: 'source-db',
      sourceProjectId: null,
      operationId: 'op-legacy',
      externalBackupId: '2001',
      status: 'succeeded',
      sizeBytes: 0,
      createdAt: '2026-11-27T08:00:00.000Z',
      completedAt: '2026-11-27T08:01:00.000Z',
    },
  ];
  const live: LiveDatabaseBackup[] = [
    {
      sourceOwnership: 'managed',
      sourceDatabaseId: 'db-src',
      externalBackupId: '2001',
      sourceProjectId: 'proj-a',
      sourceNativeName: 'source-db',
      status: 'SUCCESSFUL',
      type: 'ON_DEMAND',
      endTime: '2026-11-27T08:01:00.000Z',
    },
  ];

  const merged = mergeDatabaseBackups(legacyRecorded, live, { projectId: 'proj-a', nativeName: 'source-db' });
  expect(merged).toHaveLength(1);
  expect(merged[0].origin).toBe('both');
  expect(merged[0].sourceProjectId).toBe('proj-a');
  expect(merged[0].recordedBackupId).toBe('rec-legacy');
  expect(merged[0].recordedHasProvenance).toBe(false);

  // Must serialize liveBackup (not legacy backupId) so the server can recover verified provenance.
  expect(buildRestoreRequestPayload(merged[0], 'env-1', 'db-target', [targetDb])).toEqual({
    targetEnvironmentId: 'env-1',
    targetDatabaseId: 'db-target',
    liveBackup: {
      sourceOwnership: 'managed',
      sourceDatabaseId: 'db-src',
      externalBackupId: '2001',
    },
  });
});

test('userRequiresConfirmation and managedSecretsForEnvironment enforce protection tier and environment scope', () => {
  expect(userRequiresConfirmation({ protectionTier: 'protected', editing: true, builtIn: true, secretId: '' })).toBe(true);
  expect(userRequiresConfirmation({ protectionTier: 'protected', editing: false, builtIn: true, secretId: 'db-pass' })).toBe(true);
  // Protected built-in password user creation requires confirmation even without a Secret Manager target.
  expect(userRequiresConfirmation({ protectionTier: 'protected', editing: false, builtIn: true, secretId: '   ' })).toBe(true);
  expect(userRequiresConfirmation({ protectionTier: 'protected', editing: false, builtIn: false, secretId: '' })).toBe(false);
  expect(userRequiresConfirmation({ protectionTier: 'standard', editing: true, builtIn: true, secretId: 'db-pass' })).toBe(false);
  expect(userRequiresConfirmation({ protectionTier: null, editing: true, builtIn: true, secretId: 'db-pass' })).toBe(false);

  const secrets = managedSecretsForEnvironment(
    [
      makeResource({
        key: 'managed:s1',
        id: 's1',
        origin: 'managed',
        kind: 'secret',
        name: 'env1-secret',
        provisioned: true,
        managed: {
          id: 's1',
          organizationId: 'org-1',
          environmentId: 'env-1',
          resourceType: 'secret',
          name: 'env1-secret',
          computeDriver: 'cloud_run',
          consoleUrl: null,
          spec: {},
          appliedSpec: {},
          status: 'healthy',
          createdAt: '',
          updatedAt: '',
        },
      }),
      makeResource({
        key: 'managed:s2',
        id: 's2',
        origin: 'managed',
        kind: 'secret',
        name: 'env2-secret',
        provisioned: true,
        managed: {
          id: 's2',
          organizationId: 'org-1',
          environmentId: 'env-2',
          resourceType: 'secret',
          name: 'env2-secret',
          computeDriver: 'cloud_run',
          consoleUrl: null,
          spec: {},
          appliedSpec: {},
          status: 'healthy',
          createdAt: '',
          updatedAt: '',
        },
      }),
      makeResource({
        key: 'external:s3',
        id: 's3',
        origin: 'external',
        kind: 'secret',
        name: 'external-secret',
        provisioned: true,
      }),
      makeResource({
        key: 'managed:s4',
        id: 's4',
        origin: 'managed',
        kind: 'secret',
        name: 'unprovisioned-secret',
        provisioned: false,
      }),
    ],
    'env-1',
  );
  expect(secrets.map(item => item.name)).toEqual(['env1-secret']);
  expect(managedSecretsForEnvironment(secrets, null)).toEqual([]);
});

test('classifyAdminMutationResult and describeAdminMutation keep pending mutations visibly pending and surface rollout, cleanup, and recovery states', () => {
  const runningMutation: AdminMutationRecord = {
    id: '11111111-1111-4111-8111-111111111111',
    databaseId: '22222222-2222-4222-8222-222222222222',
    kind: 'rotate_password',
    name: 'appuser',
    status: 'running',
    stage: 'polling',
    secretId: 'db-pass',
    secretRollout: 'not_applicable',
  };
  const pendingResult: AdminMutationResult = {
    name: 'appuser',
    type: 'BUILT_IN',
    secretId: 'db-pass',
    secretRollout: 'not_applicable',
    mutation: runningMutation,
  };
  const pendingFeedback = classifyAdminMutationResult(pendingResult);
  expect(pendingFeedback.pending).toBe(true);
  expect(pendingFeedback.tone).toBe('info');
  expect(pendingFeedback.title).toContain('in progress');
  expect(pendingFeedback.title.toLowerCase()).not.toContain('completed');

  const queuedMutation: AdminMutationRecord = {
    ...runningMutation,
    status: 'succeeded',
    stage: 'complete',
    secretVersion: '7',
    secretRollout: 'queued',
    rolloutChangeId: 'chg-123',
    cleanupState: 'failed',
  };
  const queuedDisplay = describeAdminMutation(queuedMutation);
  expect(queuedDisplay.pending).toBe(false);
  expect(queuedDisplay.rolloutNote).toContain('chg-123');
  expect(queuedDisplay.rolloutNote).toContain('not adopted');
  expect(queuedDisplay.cleanupWarning).toContain('could not delete the temporary staging secret');

  const awaitingDisplay = describeAdminMutation({
    ...queuedMutation,
    secretRollout: 'awaiting_confirmation',
    rolloutChangeStatus: 'awaiting_confirmation',
    cleanupState: 'pending',
  });
  expect(awaitingDisplay.rolloutNote).toContain('waits for your approval');
  expect(awaitingDisplay.cleanupWarning).toContain('pending retry');

  // Completed protected rollout must report applied status, NEVER "awaiting confirmation".
  const completedProtectedDisplay = describeAdminMutation({
    ...queuedMutation,
    secretRollout: 'awaiting_confirmation',
    rolloutChangeStatus: 'succeeded',
    rolloutAppliedAt: '2026-11-27T16:15:00.000Z',
    cleanupState: 'complete',
  });
  expect(completedProtectedDisplay.rolloutNote).toContain('applied at 2026-11-27T16:15:00.000Z');
  expect(completedProtectedDisplay.rolloutNote).not.toContain('awaiting');

  // Completed protected rollout with only rolloutAppliedAt (even if rolloutChangeStatus omitted) also reports applied.
  const appliedTimestampOnlyDisplay = describeAdminMutation({
    ...queuedMutation,
    secretRollout: 'awaiting_confirmation',
    rolloutAppliedAt: '2026-11-27T16:15:00.000Z',
    cleanupState: 'complete',
  });
  expect(appliedTimestampOnlyDisplay.rolloutNote).toContain('applied at 2026-11-27T16:15:00.000Z');
  expect(appliedTimestampOnlyDisplay.rolloutNote).not.toContain('awaiting');

  // Failed protected rollout must report failure, NEVER "awaiting confirmation".
  const failedProtectedDisplay = describeAdminMutation({
    ...queuedMutation,
    secretRollout: 'awaiting_confirmation',
    rolloutChangeStatus: 'failed',
    cleanupState: 'complete',
  });
  expect(failedProtectedDisplay.rolloutNote).toContain('failed');
  expect(failedProtectedDisplay.rolloutNote).not.toContain('awaiting');

  const manualDisplay = describeAdminMutation({
    ...queuedMutation,
    secretRollout: 'manual_required',
    cleanupState: 'complete',
  });
  expect(manualDisplay.rolloutNote).toContain('Manual rollout required');
  expect(manualDisplay.cleanupWarning).toBeNull();

  // Every worker-emitted recovery code produces specific guidance and exact UI action flags.
  const sqlUnknownDisplay = describeAdminMutation({
    ...runningMutation,
    status: 'recovery_required',
    stage: 'submission_unknown',
    recoveryCode: ADMIN_RECOVERY_CODES.SQL_SUBMISSION_UNKNOWN,
  });
  expect(sqlUnknownDisplay.recoveryNote).toContain('Link Cloud SQL operation');
  expect(sqlUnknownDisplay.recoveryNote).toContain('Unblock without sending');
  expect(sqlUnknownDisplay.canCancelPreSubmission).toBe(false);
  expect(sqlUnknownDisplay.canAttachProviderOperation).toBe(true);
  expect(sqlUnknownDisplay.canReleaseUnsubmitted).toBe(true);

  const pubAmbiguousDisplay = describeAdminMutation({
    ...runningMutation,
    status: 'recovery_required',
    stage: 'recovery_required',
    recoveryCode: ADMIN_RECOVERY_CODES.SECRET_PUBLICATION_AMBIGUOUS,
  });
  expect(pubAmbiguousDisplay.recoveryNote).toContain('Use saved secret version');
  expect(pubAmbiguousDisplay.canCancelPreSubmission).toBe(false);
  expect(pubAmbiguousDisplay.canAdoptDestinationVersion).toBe(true);

  const stagingAmbiguousDisplay = describeAdminMutation({
    ...runningMutation,
    status: 'recovery_required',
    stage: 'recovery_required',
    recoveryCode: ADMIN_RECOVERY_CODES.STAGING_SECRET_AMBIGUOUS,
  });
  expect(stagingAmbiguousDisplay.recoveryNote).toContain('staging secret');
  expect(stagingAmbiguousDisplay.canCancelPreSubmission).toBe(true);

  const passwordReentryDisplay = describeAdminMutation({
    ...runningMutation,
    status: 'recovery_required',
    stage: 'recovery_required',
    recoveryCode: ADMIN_RECOVERY_CODES.PASSWORD_REENTRY_REQUIRED,
  });
  expect(passwordReentryDisplay.recoveryNote).toContain('stop this change');
  expect(passwordReentryDisplay.canCancelPreSubmission).toBe(true);
  expect(passwordReentryDisplay.canRetryWithPassword).toBe(true);

  const cutoverApprovalDisplay = describeAdminMutation({
    ...runningMutation,
    status: 'recovery_required',
    stage: 'awaiting_cutover_approval',
    recoveryCode: ADMIN_RECOVERY_CODES.CUTOVER_APPROVAL_REQUIRED,
  });
  expect(cutoverApprovalDisplay.canConfirmCutover).toBe(true);
  expect(cutoverApprovalDisplay.canCancelPreSubmission).toBe(true);

  const rolloutFailedDisplay = describeAdminMutation({
    ...runningMutation,
    status: 'recovery_required',
    stage: 'rolling_out',
    recoveryCode: ADMIN_RECOVERY_CODES.CUTOVER_ROLLOUT_FAILED,
  });
  expect(rolloutFailedDisplay.canRetryRollout).toBe(true);

  const manualCutoverDisplay = describeAdminMutation({
    ...runningMutation,
    status: 'recovery_required',
    stage: 'awaiting_manual_cutover',
    recoveryCode: ADMIN_RECOVERY_CODES.MANUAL_CUTOVER_REQUIRED,
  });
  expect(manualCutoverDisplay.canCompleteManualCutover).toBe(true);

  const recoveryFeedback = classifyAdminMutationResult({
    ...pendingResult,
    mutation: {
      ...runningMutation,
      status: 'recovery_required',
      stage: 'submission_unknown',
      recoveryCode: ADMIN_RECOVERY_CODES.SQL_SUBMISSION_UNKNOWN,
    },
  });
  expect(recoveryFeedback.recoveryRequired).toBe(true);
  expect(recoveryFeedback.tone).toBe('warning');
  expect(recoveryFeedback.description).toContain('Link Cloud SQL operation');
});

test('describeTransferIamCleanup and liveItemFromOperation surface cleanup warnings without overwriting terminal operation outcome', () => {
  expect(describeTransferIamCleanup(undefined).visible).toBe(false);
  expect(describeTransferIamCleanup({ status: 'complete', pendingGrantCount: 0, nextAttemptAt: null }).visible).toBe(false);

  const failedCleanup = describeTransferIamCleanup({
    status: 'failed',
    pendingGrantCount: 1,
    nextAttemptAt: '2026-11-27T17:00:00.000Z',
    warning: 'Could not revoke conditional GCS binding; retry scheduled.',
  });
  expect(failedCleanup.visible).toBe(true);
  expect(failedCleanup.tone).toBe('warning');
  expect(failedCleanup.summary).toContain('Could not revoke conditional GCS binding');

  const op: OperationRecord = {
    id: 'op-transfer-1',
    organizationId: 'org-1',
    operationType: 'db_export',
    ownership: 'managed',
    resourceId: 'db-1',
    resourceName: 'primary-db',
    cloudTargetId: 'ct-1',
    applicationId: 'app-1',
    environmentId: 'env-1',
    targetEnvironmentName: 'prod',
    status: 'succeeded',
    previewSummary: null,
    parameters: {},
    logs: ['Export completed.'],
    exitCode: 0,
    result: { gsUri: 'gs://b/dump.sql' },
    errorMessage: null,
    confirmedAt: null,
    createdAt: '2026-11-27T16:00:00.000Z',
    completedAt: '2026-11-27T16:02:00.000Z',
    transferIamCleanup: {
      status: 'failed',
      pendingGrantCount: 1,
      nextAttemptAt: '2026-11-27T16:10:00.000Z',
      warning: 'Temporary GCS grant revocation failed and will retry.',
    },
  };
  const liveItem = liveItemFromOperation(op, 'prod');
  expect(liveItem.phase).toBe('succeeded');
  expect(liveItem.status).toBe('succeeded');
  expect(liveItem.detail).toContain('Temporary GCS grant revocation failed');

  const promoteOp: OperationRecord = {
    ...op,
    id: 'op-promote-1',
    operationType: 'db_promote_replica',
    ownership: 'external',
    status: 'awaiting_confirmation',
    transferIamCleanup: undefined,
  };
  const promoteItem = liveItemFromOperation(promoteOp, 'prod');
  expect(promoteItem.title).toBe('Promote Replica primary-db');
  expect(promoteItem.phase).toBe('needs_confirmation');
});

test('generateNextReplicaName reserves suffix room, fills holes, and avoids primary and existing collisions', async () => {
  const { generateNextReplicaName } = await import('../apps/web/src/components/workspace/database-manage-model');

  // Basic sequence
  expect(generateNextReplicaName('orders', [])).toBe('orders-read-1');
  expect(generateNextReplicaName('orders', ['orders-read-1'])).toBe('orders-read-2');

  // Hole-filling after removing an earlier replica row
  expect(generateNextReplicaName('orders', ['orders-read-2'])).toBe('orders-read-1');
  expect(generateNextReplicaName('orders', ['orders-read-1', 'orders-read-3'])).toBe('orders-read-2');

  // 48-char primary name never truncates back to primary name
  const longPrimary = 'a'.repeat(48);
  const firstLong = generateNextReplicaName(longPrimary, []);
  expect(firstLong.length).toBeLessThanOrEqual(48);
  expect(firstLong).not.toBe(longPrimary);
  expect(firstLong).toMatch(/-read-1$/);

  const secondLong = generateNextReplicaName(longPrimary, [firstLong]);
  expect(secondLong.length).toBeLessThanOrEqual(48);
  expect(secondLong).not.toBe(longPrimary);
  expect(secondLong).not.toBe(firstLong);
  expect(secondLong).toMatch(/-read-2$/);

  // Hyphen right at truncation boundary does not produce double hyphens
  const hyphenBoundary = `${'a'.repeat(40)}-bbbbbbb`;
  expect(hyphenBoundary.length).toBe(48);
  const cleanName = generateNextReplicaName(hyphenBoundary, []);
  expect(cleanName).toBe(`${'a'.repeat(40)}-read-1`);
  expect(cleanName).not.toContain('--');

  // Empty primary name falls back to unique replica-N names
  expect(generateNextReplicaName('', [])).toBe('replica-1');
  expect(generateNextReplicaName('', ['replica-1'])).toBe('replica-2');
});

test('Delete is offered only on on-demand backups that Cloud SQL confirms, with a typed backup ID', () => {
  const live = (externalBackupId: string, type: string): LiveDatabaseBackup => ({
    sourceOwnership: 'managed', sourceDatabaseId: 'db-1', externalBackupId, sourceProjectId: 'proj-a',
    sourceNativeName: 'source-db', status: 'SUCCESSFUL', type, endTime: `2026-11-27T1${externalBackupId.slice(-1)}:00:00.000Z`,
  });
  const recordedOnly: DatabaseBackupRecord = {
    id: 'rec-1', organizationId: 'org-1', ownership: 'managed', databaseId: 'db-1', databaseName: 'source-db',
    sourceProjectId: 'proj-a', cloudTargetId: 'ct-1', environmentId: 'env-1', operationId: 'op-1',
    externalBackupId: '905', status: 'succeeded', sizeBytes: 0,
    createdAt: '2026-11-27T09:00:00.000Z', completedAt: '2026-11-27T09:01:00.000Z',
  };
  const items = mergeDatabaseBackups([recordedOnly], [live('901', 'ON_DEMAND'), live('902', 'AUTOMATED')],
    { projectId: 'proj-a', nativeName: 'source-db' });
  const byId = new Map(items.map(item => [item.externalBackupId, item]));
  expect(isDeletableBackup(byId.get('901')!)).toBe(true);
  expect(isDeletableBackup(byId.get('902')!)).toBe(false);
  // Recorded-only history defaults to ON_DEMAND for display, but Cloud SQL does not have it: no Delete.
  expect(byId.get('905')).toMatchObject({ backupType: 'ON_DEMAND', liveAvailability: 'deleted_in_gcp' });
  expect(isDeletableBackup(byId.get('905')!)).toBe(false);
  // Once Cloud SQL no longer lists a deleted backup, it leaves the merged list.
  expect(mergeDatabaseBackups([], [live('902', 'AUTOMATED')], { projectId: 'proj-a', nativeName: 'source-db' })
    .map(item => item.externalBackupId)).toEqual(['902']);

  const item = byId.get('901')!;
  expect(backupDeleteConfirmationMatches(item, '90')).toBe(false);
  expect(backupDeleteConfirmationMatches(item, ' 901 ')).toBe(true);
  expect(() => buildBackupDeleteRequestPayload(item, '900')).toThrow('Type the backup ID 901');
  expect(() => buildBackupDeleteRequestPayload(byId.get('902')!, '902')).toThrow('Only on-demand backups');
  expect(buildBackupDeleteRequestPayload(item, '901', 'env-1')).toEqual({ externalBackupId: '901', confirmation: '901', environmentId: 'env-1' });
  expect(buildBackupDeleteRequestPayload(item, '901', null)).toEqual({ externalBackupId: '901', confirmation: '901' });

  // Missing or unrecognised live backup types show "Unknown type" and are NEVER deletable,
  // even when matched with a Soldeck-recorded backup row.
  const recordedMatched: DatabaseBackupRecord = {
    ...recordedOnly,
    id: 'rec-unknown',
    externalBackupId: '906',
  };
  const unknownItems = mergeDatabaseBackups(
    [recordedMatched],
    [
      live('906', ''),
      live('907', 'UNKNOWN'),
      live('908', 'SQL_BACKUP_RUN_TYPE_UNSPECIFIED'),
      { ...live('909', 'ON_DEMAND'), type: undefined as unknown as string },
    ],
    { projectId: 'proj-a', nativeName: 'source-db' },
  );
  for (const unknown of unknownItems) {
    expect(unknown.backupType).not.toBe('ON_DEMAND');
    expect(formatBackupTypeLabel(unknown.backupType)).toBe('Unknown type');
    expect(isDeletableBackup(unknown)).toBe(false);
    expect(() => buildBackupDeleteRequestPayload(unknown, unknown.externalBackupId)).toThrow('Only on-demand backups');
  }
  expect(formatBackupTypeLabel('AUTOMATED')).toBe('Automated');
  expect(formatBackupTypeLabel('ON_DEMAND')).toBe('On-demand');
  expect(formatBackupTypeLabel(undefined)).toBe('Unknown type');
});

test('a protected backup delete asks for the Environment name as a destructive confirmation', () => {
  const op: OperationRecord = {
    id: 'op-del-1', organizationId: 'org-1', operationType: 'db_backup_delete', ownership: 'managed',
    resourceId: 'db-1', resourceName: 'primary-db', cloudTargetId: 'ct-1', applicationId: 'app-1', environmentId: 'env-1',
    targetEnvironmentName: 'prod', status: 'awaiting_confirmation', previewSummary: 'Delete on-demand backup 901',
    parameters: { externalBackupId: '901' }, logs: [], exitCode: null, result: null, errorMessage: null,
    confirmedAt: null, createdAt: '2026-11-27T16:00:00.000Z', completedAt: null,
  };
  const item = liveItemFromOperation(op, 'prod');
  expect(item.title).toBe('Delete Database backup primary-db');
  expect(item.confirmation).toMatchObject({ phrase: 'prod', destructive: true });
});

test('database recovery guidance uses plain words and never shows an API route', () => {
  const jargon = /mutation|cutover|reconcil|digest|\block\b|\bplan\b|OpenTofu|executor|\/api\/|POST |\u2014/i;
  const codes = [...Object.values(ADMIN_RECOVERY_CODES), undefined, 'SOMETHING_NEW'];
  for (const code of codes) {
    const note = recoveryInstructionsForCode(code);
    expect(note, String(code)).not.toMatch(jargon);
  }
  // Each note still says what happened and what to do next.
  expect(recoveryInstructionsForCode(ADMIN_RECOVERY_CODES.PASSWORD_REENTRY_REQUIRED)).toContain('unblocks the database');
  expect(recoveryInstructionsForCode(ADMIN_RECOVERY_CODES.CUTOVER_APPROVAL_REQUIRED)).toContain('Cloud SQL has not changed yet');
  expect(recoveryInstructionsForCode(ADMIN_RECOVERY_CODES.CUTOVER_APPROVAL_REQUIRED)).toContain('approve the switch-over');
  expect(recoveryInstructionsForCode(ADMIN_RECOVERY_CODES.MANUAL_CUTOVER_REQUIRED)).toContain('mark the switch-over complete');
  expect(recoveryInstructionsForCode(undefined)).toContain('"Check again"');

  const base: AdminMutationRecord = {
    id: '11111111-1111-4111-8111-111111111111', databaseId: '22222222-2222-4222-8222-222222222222',
    kind: 'rotate_password', name: 'app_user', status: 'running', stage: 'preparing_cutover', secretRollout: 'not_applicable',
  };
  for (const stage of ['preparing_cutover', 'awaiting_cutover_approval', 'cutover_approved', 'awaiting_manual_cutover']) {
    expect(describeAdminMutation({ ...base, stage }).stageLabel, stage).not.toMatch(jargon);
  }
  expect(describeAdminMutation({ ...base, stage: 'preparing_cutover' }).stageLabel).toBe('Preparing the switch-over');
  const recovery = classifyAdminMutationResult({ mutation: { ...base, status: 'recovery_required', stage: 'recovery_required' } } as AdminMutationResult);
  expect(recovery.description).not.toMatch(jargon);
  const awaiting = describeAdminMutation({ ...base, status: 'succeeded', stage: 'complete', secretRollout: 'awaiting_confirmation' });
  expect(awaiting.rolloutNote).not.toMatch(/pending plan/);
});

test('databaseRecoveryConsoleLinks builds direct Cloud SQL, audit log, and Secret Manager URLs', () => {
  expect(databaseRecoveryConsoleLinks({})).toBeNull();
  expect(databaseRecoveryConsoleLinks({ projectId: 'my-proj', instanceName: 'primary-db', secretId: 'projects/my-proj/secrets/db-pass' })).toEqual({
    sqlOperations: 'https://console.cloud.google.com/sql/instances/primary-db/operations?project=my-proj',
    sqlAuditLogs: 'https://console.cloud.google.com/logs/query;query=resource.type%3D%22cloudsql_database%22%0AlogName%3A%22cloudaudit.googleapis.com%22?project=my-proj',
    secretVersions: 'https://console.cloud.google.com/security/secret-manager/secret/db-pass/versions?project=my-proj',
  });
  expect(databaseRecoveryConsoleLinks({ projectId: 'my-proj' })).toEqual({
    sqlOperations: 'https://console.cloud.google.com/sql/instances?project=my-proj',
    sqlAuditLogs: 'https://console.cloud.google.com/logs/query;query=resource.type%3D%22cloudsql_database%22%0AlogName%3A%22cloudaudit.googleapis.com%22?project=my-proj',
    secretVersions: 'https://console.cloud.google.com/security/secret-manager?project=my-proj',
  });
});
