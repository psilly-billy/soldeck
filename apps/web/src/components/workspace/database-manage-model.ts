/**
 * Pure, testable helpers for the Database Manage sheet (users, secret ownership,
 * backup deduplication, restore provenance/payload construction, durable admin
 * mutation presentation, and transfer IAM cleanup warnings).
 */
import {
  ADMIN_RECOVERY_CODES,
  failedMutationMessage,
  type AdminMutationRecord,
  type AdminMutationResult,
  type DatabaseDetails,
  type DatabaseRecoveryWindow,
  type SecretRollout,
} from '../../../../../packages/core/src/database-admin';
import type {
  DatabaseMetricKey,
  DatabaseMetricPoint,
  DatabaseMetricSeries,
} from '../../../../../packages/core/src/database-metrics';
import type {
  DatabaseBackupRecord,
  LiveDatabaseBackup,
  LiveDatabaseBackupSelector,
  TransferIamCleanupSummary,
} from '../../../../../packages/core/src/operations';
import type { WorkspaceResource } from './model';

/** The database page's kind-specific tabs, in order. Ids are used in `?tab=`. */
export const DATABASE_TABS = [
  { id: 'connect', label: 'Connect' },
  { id: 'replicas', label: 'Replicas' },
  { id: 'databases', label: 'Databases' },
  { id: 'users', label: 'Users' },
  { id: 'transfer', label: 'Import / Export' },
  { id: 'backups', label: 'Backups' },
  { id: 'migrations', label: 'Migrations' },
] as const;
export type DatabaseTabId = typeof DATABASE_TABS[number]['id'];

const DECIMAL_BACKUP_ID = /^[1-9][0-9]*$/;

export interface UserConfirmationInput {
  protectionTier?: 'standard' | 'protected' | null;
  editing: boolean;
  builtIn: boolean;
  secretId: string;
}

/**
 * Protected environments require an Admin and typed environment confirmation for
 * password rotation AND for creating any built-in password user (M7).
 * Passwordless IAM users retain the standard policy.
 */
export function userRequiresConfirmation(input: UserConfirmationInput): boolean {
  if (input.protectionTier !== 'protected') return false;
  if (input.editing) return true;
  return input.builtIn || input.secretId.trim().length > 0;
}

/**
 * Only provisioned Managed Secrets belonging to the database's Environment are
 * eligible suggestions for storing a database password.
 */
export function managedSecretsForEnvironment(
  resources: readonly WorkspaceResource[],
  environmentId: string | null | undefined,
): WorkspaceResource[] {
  if (!environmentId) return [];
  return resources.filter(
    item =>
      item.kind === 'secret' &&
      item.origin === 'managed' &&
      item.provisioned &&
      (!item.managed || item.managed.environmentId === environmentId),
  );
}

export interface BackupDisplayItem {
  key: string;
  externalBackupId: string;
  sourceProjectId: string | null;
  sourceNativeName: string;
  origin: 'recorded' | 'live' | 'both';
  backupType: string;
  status: string;
  restorable: boolean;
  timestamp: string;
  description?: string;
  recordedBackupId?: string;
  recordedStatus?: DatabaseBackupRecord['status'];
  recordedHasProvenance?: boolean;
  liveSelector?: LiveDatabaseBackupSelector;
  /**
   * Set on Soldeck-recorded backups that the live Cloud SQL list does not confirm:
   * `deleted_in_gcp` when Cloud SQL was read and no longer has the backup, `unverified`
   * when Cloud SQL could not be read (or does not cover the backup's source instance).
   * Such rows are never restorable.
   */
  liveAvailability?: 'deleted_in_gcp' | 'unverified';
}

/** Whether the live Cloud SQL backup list was read for this request. */
export type LiveBackupListState = 'loaded' | 'unavailable';

function provenanceKey(projectId: string | null, instanceName: string, externalBackupId: string): string {
  return `${projectId ?? ''}::${instanceName}::${externalBackupId}`;
}

function isRestorableLiveBackup(item: LiveDatabaseBackup): boolean {
  return item.status === 'SUCCESSFUL' && DECIMAL_BACKUP_ID.test(item.externalBackupId);
}

function timestampValue(iso: string | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Merges live Cloud SQL backup runs with Soldeck-recorded backup history.
 * Deduplicates by `(sourceProjectId, sourceNativeName, externalBackupId)`,
 * preferring live status/metadata when both exist and never marking pending,
 * failed, invalid, or unknown-status live backups as restorable.
 *
 * Cloud SQL is the source of truth for what can be restored: a recorded backup
 * that the loaded live list of its instance does not contain was deleted in GCP,
 * and when the live list could not be read no recorded-only backup is offered.
 */
export function mergeDatabaseBackups(
  recorded: readonly DatabaseBackupRecord[],
  live: readonly LiveDatabaseBackup[],
  fallbackSource?: { projectId?: string | null; nativeName?: string },
  liveState: LiveBackupListState = 'loaded',
): BackupDisplayItem[] {
  const byTuple = new Map<string, BackupDisplayItem>();
  const liveByInstanceAndId = new Map<string, string>();

  for (const item of live) {
    const validId = DECIMAL_BACKUP_ID.test(item.externalBackupId);
    const key = provenanceKey(item.sourceProjectId, item.sourceNativeName, item.externalBackupId);
    const timestamp = item.endTime ?? item.startTime ?? '';
    byTuple.set(key, {
      key: `live:${key}`,
      externalBackupId: item.externalBackupId,
      sourceProjectId: item.sourceProjectId,
      sourceNativeName: item.sourceNativeName,
      origin: 'live',
      backupType: typeof item.type === 'string' && item.type.trim() ? item.type.trim() : 'UNKNOWN',
      status: item.status || 'UNKNOWN',
      restorable: isRestorableLiveBackup(item),
      timestamp,
      ...(item.description ? { description: item.description } : {}),
      ...(validId
        ? {
            liveSelector: {
              sourceOwnership: item.sourceOwnership,
              sourceDatabaseId: item.sourceDatabaseId,
              externalBackupId: item.externalBackupId,
            },
          }
        : {}),
    });
    liveByInstanceAndId.set(`${item.sourceNativeName}::${item.externalBackupId}`, key);
  }
  // The instance the live list was read from: the database's own source, or what the live rows report.
  const liveSource = fallbackSource?.projectId && fallbackSource.nativeName
    ? { projectId: fallbackSource.projectId, nativeName: fallbackSource.nativeName }
    : live[0] ? { projectId: live[0].sourceProjectId, nativeName: live[0].sourceNativeName } : null;

  for (const rec of recorded) {
    const directKey = provenanceKey(rec.sourceProjectId, rec.databaseName, rec.externalBackupId);
    let matchedKey = byTuple.has(directKey) ? directKey : undefined;
    if (!matchedKey && !rec.sourceProjectId && rec.externalBackupId) {
      const candidateKey = liveByInstanceAndId.get(`${rec.databaseName}::${rec.externalBackupId}`);
      if (candidateKey) {
        const candidate = byTuple.get(candidateKey);
        if (
          candidate &&
          (!fallbackSource?.projectId || candidate.sourceProjectId === fallbackSource.projectId)
        ) {
          matchedKey = candidateKey;
        }
      }
    }

    const recordedHasProvenance = Boolean(rec.sourceProjectId?.trim());

    if (matchedKey) {
      const existing = byTuple.get(matchedKey)!;
      byTuple.set(matchedKey, {
        ...existing,
        origin: 'both',
        timestamp: existing.timestamp || rec.createdAt,
        recordedBackupId: rec.id,
        recordedStatus: rec.status,
        recordedHasProvenance,
      });
      continue;
    }

    const fallbackKey = rec.externalBackupId
      ? directKey
      : `recorded-only::${rec.id}`;
    const liveAvailability = rec.status !== 'succeeded'
      ? undefined
      : liveState === 'loaded' && liveSource && rec.databaseName === liveSource.nativeName &&
          (rec.sourceProjectId ?? liveSource.projectId) === liveSource.projectId
        ? 'deleted_in_gcp' as const
        : 'unverified' as const;
    byTuple.set(fallbackKey, {
      key: `recorded:${rec.id}`,
      externalBackupId: rec.externalBackupId,
      sourceProjectId: rec.sourceProjectId,
      sourceNativeName: rec.databaseName,
      origin: 'recorded',
      backupType: 'ON_DEMAND',
      status: rec.status,
      // Only Cloud SQL can confirm a backup is still restorable, so a recorded-only row never is.
      restorable: false,
      timestamp: rec.createdAt,
      recordedBackupId: rec.id,
      recordedStatus: rec.status,
      recordedHasProvenance,
      ...(liveAvailability ? { liveAvailability } : {}),
    });
  }

  return [...byTuple.values()].sort((a, b) => timestampValue(b.timestamp) - timestampValue(a.timestamp));
}

export interface RestoreRequestPayload {
  targetEnvironmentId: string;
  targetDatabaseId: string;
  backupId?: string;
  liveBackup?: LiveDatabaseBackupSelector;
}

/**
 * Serializes a restore request using `backupId` for recorded selections with
 * provenance and `liveBackup` for live selections, validating target eligibility.
 */
export function buildRestoreRequestPayload(
  item: BackupDisplayItem,
  targetEnvironmentId: string,
  targetDatabaseId: string,
  eligibleTargets: readonly WorkspaceResource[],
): RestoreRequestPayload {
  if (!item.restorable) {
    throw new Error('Only successful backups with a valid backup ID can be restored.');
  }
  const selectedTarget = eligibleTargets.find(candidate => candidate.id === targetDatabaseId);
  if (!selectedTarget) {
    throw new Error('Select an eligible managed destination instance before restoring.');
  }
  if (item.origin === 'live') {
    if (!item.liveSelector) {
      throw new Error('Live backup selection is missing source metadata.');
    }
    return {
      targetEnvironmentId,
      targetDatabaseId,
      liveBackup: item.liveSelector,
    };
  }
  if (item.recordedBackupId && item.recordedHasProvenance && item.recordedStatus === 'succeeded') {
    return {
      targetEnvironmentId,
      targetDatabaseId,
      backupId: item.recordedBackupId,
    };
  }
  if (item.liveSelector) {
    return {
      targetEnvironmentId,
      targetDatabaseId,
      liveBackup: item.liveSelector,
    };
  }
  if (item.recordedBackupId) {
    return {
      targetEnvironmentId,
      targetDatabaseId,
      backupId: item.recordedBackupId,
    };
  }
  throw new Error('Backup selection cannot be serialized for restore.');
}

export interface RestoreConfirmationSummary {
  sourceLabel: string;
  targetLabel: string;
  routeLabel: string;
  warning: string;
}

export function formatRestoreConfirmationSummary(
  item: BackupDisplayItem,
  targetProjectId: string,
  targetInstanceName: string,
): RestoreConfirmationSummary {
  const sourceLabel = item.sourceProjectId
    ? `${item.sourceProjectId}/${item.sourceNativeName}`
    : item.sourceNativeName;
  const targetLabel = targetProjectId
    ? `${targetProjectId}/${targetInstanceName}`
    : targetInstanceName;
  const routeLabel = `${sourceLabel} → ${targetLabel}`;
  const when = item.timestamp ? ` (${item.timestamp})` : '';
  return {
    sourceLabel,
    targetLabel,
    routeLabel,
    warning: `Restoring backup ${item.externalBackupId}${when} (${routeLabel}) overwrites all existing data on ${targetLabel}.`,
  };
}

/** Human label for a Cloud SQL backup run type. Missing or unrecognised types never claim On-demand. */
export function formatBackupTypeLabel(backupType: string | null | undefined): string {
  if (backupType === 'AUTOMATED') return 'Automated';
  if (backupType === 'ON_DEMAND') return 'On-demand';
  return 'Unknown type';
}

const BACKUP_DATE = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC',
});

/**
 * What a person calls a backup: its type and when it was taken, never the raw Cloud SQL id
 * ("On-demand backup, 27 Nov 2026, 05:00 UTC"). The id stays available under Technical details.
 */
export function backupDisplayName(item: { backupType?: string | null; timestamp?: string | null }): string {
  const type = item.backupType === 'AUTOMATED' ? 'Automated backup'
    : item.backupType === 'ON_DEMAND' ? 'On-demand backup' : 'Backup';
  const time = item.timestamp ? Date.parse(item.timestamp) : Number.NaN;
  return Number.isFinite(time) ? `${type}, ${BACKUP_DATE.format(time)} UTC` : type;
}

/**
 * Delete is offered only for on-demand backups that the live Cloud SQL list confirms. Automated
 * backups, unknown-type runs, recorded-only history and rows whose live list could not be read never get Delete.
 * The server re-checks the type against Cloud SQL, so this only decides what the page shows.
 */
export function isDeletableBackup(item: BackupDisplayItem): boolean {
  return item.origin !== 'recorded' &&
    item.backupType === 'ON_DEMAND' &&
    Boolean(item.liveSelector) &&
    DECIMAL_BACKUP_ID.test(item.externalBackupId);
}

export interface BackupDeleteRequestPayload {
  externalBackupId: string;
  confirmation: string;
  environmentId?: string;
}

/** Typed confirmation: the visitor must type the exact backup ID, as the server also checks. */
export function backupDeleteConfirmationMatches(item: BackupDisplayItem, confirmation: string): boolean {
  return confirmation.trim() === item.externalBackupId;
}

export function buildBackupDeleteRequestPayload(
  item: BackupDisplayItem,
  confirmation: string,
  environmentId?: string | null,
): BackupDeleteRequestPayload {
  if (!isDeletableBackup(item)) {
    throw new Error('Only on-demand backups that exist in Cloud SQL can be deleted.');
  }
  if (!backupDeleteConfirmationMatches(item, confirmation)) {
    throw new Error(`Type the backup ID ${item.externalBackupId} to confirm.`);
  }
  return {
    externalBackupId: item.externalBackupId,
    confirmation: confirmation.trim(),
    ...(environmentId ? { environmentId } : {}),
  };
}

const ADMIN_STAGE_LABELS: Record<string, string> = {
  reserved: 'Reserved',
  validating: 'Validating target',
  staging_secret: 'Staging password in Secret Manager',
  secret_staged: 'Password staged',
  preparing_cutover: 'Preparing the switch-over',
  awaiting_cutover_approval: 'Waiting for switch-over approval',
  cutover_approved: 'Switch-over approved',
  submitting: 'Submitting to Cloud SQL',
  polling: 'Waiting on Cloud SQL operation',
  sql_succeeded: 'Cloud SQL updated',
  publishing_secret: 'Publishing destination secret',
  secret_published: 'Destination secret published',
  rollout_pending: 'Preparing workload rollout',
  rolling_out: 'Applying approved rollout',
  awaiting_manual_cutover: 'Waiting for the manual switch-over',
  complete: 'Completed',
  submission_unknown: 'Cloud SQL submission outcome unknown',
  recovery_required: 'Recovery required',
};

const ADMIN_KIND_LABELS: Record<AdminMutationRecord['kind'], string> = {
  create_database: 'Create database',
  delete_database: 'Delete database',
  create_user: 'Create user',
  delete_user: 'Delete user',
  rotate_password: 'Rotate password',
};

export function describeSecretRollout(
  secretRollout: SecretRollout,
  rolloutChangeId?: string,
  rolloutAppliedAt?: string,
  rolloutChangeStatus?: AdminMutationRecord['rolloutChangeStatus'],
): string | null {
  if (secretRollout === 'not_applicable') return null;
  if (rolloutChangeStatus === 'succeeded' || rolloutAppliedAt) {
    const appliedSuffix = rolloutAppliedAt ? ` at ${rolloutAppliedAt}` : '';
    return `Workload configuration rollout (${rolloutChangeId ?? 'change'}) applied${appliedSuffix}. Verify application connections separately.`;
  }
  if (rolloutChangeStatus === 'failed') {
    return `Workload configuration rollout (${rolloutChangeId ?? 'change'}) failed. Inspect workspace activity and re-apply the Secret to mount the new version.`;
  }
  if (rolloutChangeStatus === 'applying' || rolloutChangeStatus === 'planning') {
    return `Workload configuration rollout (${rolloutChangeId ?? 'change'}) is currently ${rolloutChangeStatus}. Workloads have not adopted the new secret version until it finishes applying.`;
  }
  // A change waits for approval in a Protected Environment, in one that reviews changes to resources, and
  // whenever it would undo something changed outside Soldeck: the change's own status says so.
  if (secretRollout === 'awaiting_confirmation' || rolloutChangeStatus === 'awaiting_confirmation') {
    return `Rollout waits for your approval${rolloutChangeId ? ` (change ${rolloutChangeId})` : ''}. Approve the pending change in Activity so the workloads that use this secret pick up the new version.`;
  }
  if (secretRollout === 'queued') {
    return `Rollout queued${rolloutChangeId ? ` (change ${rolloutChangeId})` : ''}. Workloads have not adopted the new secret version until the rollout finishes applying.`;
  }
  return 'Manual rollout required: Cloud SQL and Secret Manager were updated, but automatic rollout could not be queued. Re-apply or update the Secret once the Environment is free.';
}

export function recoveryInstructionsForCode(recoveryCode?: string): string {
  switch (recoveryCode) {
    case ADMIN_RECOVERY_CODES.PASSWORD_REENTRY_REQUIRED:
      return 'Soldeck stopped before it sent this change to Cloud SQL, and it did not keep the password. You can stop this change, which unblocks the database, or enter the password again to retry.';
    case ADMIN_RECOVERY_CODES.SQL_SUBMISSION_UNKNOWN:
      return 'Soldeck was interrupted while sending this change to Cloud SQL, before it saved the Cloud SQL operation name, so it does not know whether Cloud SQL received it. Check the Cloud SQL operations list and Cloud Audit Logs in Google Cloud. If Cloud SQL ran the change, attach the verified operation handle. Release it only if you have evidence that it was never sent.';
    case ADMIN_RECOVERY_CODES.SECRET_PUBLICATION_AMBIGUOUS:
      return 'Soldeck was interrupted while saving the new password to Secret Manager. Find the enabled, numbered version of the secret in Google Cloud, then adopt it. Soldeck checks that it holds the staged password before it continues.';
    case ADMIN_RECOVERY_CODES.STAGING_SECRET_AMBIGUOUS:
      return 'The staging secret had unexpected extra versions, so Soldeck stopped before it sent anything to Cloud SQL. You can stop this change. That removes the staging versions and unblocks the database.';
    case ADMIN_RECOVERY_CODES.CUTOVER_APPROVAL_REQUIRED:
      return 'The new password and the update for the apps that use it are ready. Cloud SQL has not changed yet. Check the apps listed below, then approve the switch-over to change the password and update them.';
    case ADMIN_RECOVERY_CODES.CUTOVER_ROLLOUT_FAILED:
      return 'Cloud SQL password rotation succeeded, but the workload rollout did not finish. Retry the rollout without repeating the Cloud SQL password update.';
    case ADMIN_RECOVERY_CODES.MANUAL_CUTOVER_REQUIRED:
      return 'Cloud SQL now uses the new password. You chose to switch the apps over yourself: give the new password to every app that connects to this database, check that they can connect, then mark the switch-over complete. Other changes to this database wait until you do.';
    default:
      return 'Soldeck could not finish this database change and cannot tell how far it got. Check the database in Cloud SQL and Secret Manager, then use "Check again".';
  }
}

export interface AdminMutationDisplay {
  id: string;
  title: string;
  status: AdminMutationRecord['status'];
  stageLabel: string;
  pending: boolean;
  needsRecovery: boolean;
  canCancelPreSubmission: boolean;
  canRetryWithPassword: boolean;
  canAttachProviderOperation: boolean;
  canReleaseUnsubmitted: boolean;
  canAdoptDestinationVersion: boolean;
  canConfirmCutover: boolean;
  canRetryRollout: boolean;
  canCompleteManualCutover: boolean;
  rolloutNote: string | null;
  cleanupWarning: string | null;
  recoveryNote: string | null;
  /** A failed change: why, and what to do (a read that stayed busy names the read and says to wait a minute). */
  failureNote: string | null;
  /** Failed because a read of Google Cloud stayed busy (recovery code GOOGLE_READ_BUSY): worth showing until it is tried again. */
  failedOnBusyRead: boolean;
}

export function describeAdminMutation(mutation: AdminMutationRecord): AdminMutationDisplay {
  const title = `${ADMIN_KIND_LABELS[mutation.kind]} ${mutation.name}`;
  const stageLabel = ADMIN_STAGE_LABELS[mutation.stage] ?? mutation.stage.replaceAll('_', ' ');
  const pending = mutation.status === 'running';
  const needsRecovery = mutation.status === 'recovery_required' || mutation.stage === 'submission_unknown';
  const canCancelPreSubmission =
    mutation.status === 'recovery_required' &&
    !mutation.providerOperation &&
    (mutation.recoveryCode === ADMIN_RECOVERY_CODES.PASSWORD_REENTRY_REQUIRED ||
      mutation.recoveryCode === ADMIN_RECOVERY_CODES.STAGING_SECRET_AMBIGUOUS ||
      (mutation.kind === 'rotate_password' && mutation.recoveryCode === ADMIN_RECOVERY_CODES.CUTOVER_APPROVAL_REQUIRED));
  const canRetryWithPassword =
    mutation.status === 'recovery_required' &&
    !mutation.providerOperation &&
    mutation.recoveryCode === ADMIN_RECOVERY_CODES.PASSWORD_REENTRY_REQUIRED;
  const canAttachProviderOperation =
    mutation.status === 'recovery_required' &&
    mutation.stage === 'submission_unknown' &&
    mutation.recoveryCode === ADMIN_RECOVERY_CODES.SQL_SUBMISSION_UNKNOWN;
  const canReleaseUnsubmitted = canAttachProviderOperation;
  const canAdoptDestinationVersion =
    mutation.status === 'recovery_required' &&
    Boolean(mutation.secretId) &&
    mutation.recoveryCode === ADMIN_RECOVERY_CODES.SECRET_PUBLICATION_AMBIGUOUS;
  const canConfirmCutover =
    mutation.status === 'recovery_required' &&
    mutation.kind === 'rotate_password' &&
    mutation.recoveryCode === ADMIN_RECOVERY_CODES.CUTOVER_APPROVAL_REQUIRED;
  const canRetryRollout =
    mutation.status === 'recovery_required' &&
    mutation.kind === 'rotate_password' &&
    mutation.recoveryCode === ADMIN_RECOVERY_CODES.CUTOVER_ROLLOUT_FAILED;
  const canCompleteManualCutover =
    mutation.status === 'recovery_required' &&
    mutation.kind === 'rotate_password' &&
    mutation.recoveryCode === ADMIN_RECOVERY_CODES.MANUAL_CUTOVER_REQUIRED;
  const rolloutNote = describeSecretRollout(
    mutation.secretRollout,
    mutation.rolloutChangeId,
    mutation.rolloutAppliedAt,
    mutation.rolloutChangeStatus,
  );
  const cleanupWarning = mutation.cleanupState === 'failed'
    ? 'Soldeck could not delete the temporary staging secret. The database change itself is not affected. Delete the staging secret in Secret Manager.'
    : mutation.cleanupState === 'pending'
      ? 'Temporary staging secret cleanup is pending retry.'
      : null;
  const recoveryNote = needsRecovery ? recoveryInstructionsForCode(mutation.recoveryCode) : null;
  const failedOnBusyRead = mutation.status === 'failed' && mutation.recoveryCode === ADMIN_RECOVERY_CODES.GOOGLE_READ_BUSY;
  const failureNote = mutation.status !== 'failed' ? null
    : failedOnBusyRead ? `${failedMutationMessage(mutation)} Cloud SQL was not changed.`
      : failedMutationMessage(mutation);

  return {
    id: mutation.id,
    title,
    status: mutation.status,
    stageLabel,
    pending,
    needsRecovery,
    canCancelPreSubmission,
    canRetryWithPassword,
    canAttachProviderOperation,
    canReleaseUnsubmitted,
    canAdoptDestinationVersion,
    canConfirmCutover,
    canRetryRollout,
    canCompleteManualCutover,
    rolloutNote,
    cleanupWarning,
    recoveryNote,
    failureNote,
    failedOnBusyRead,
  };
}

export interface AdminMutationSubmissionFeedback {
  pending: boolean;
  recoveryRequired: boolean;
  tone: 'info' | 'success' | 'warning';
  title: string;
  description: string;
}

/**
 * Interprets the response from a database administration write endpoint.
 * Never treats a 202 / `running` or `recovery_required` response as completed.
 */
export function classifyAdminMutationResult(result: AdminMutationResult): AdminMutationSubmissionFeedback {
  const display = describeAdminMutation(result.mutation);
  if (result.mutation.status === 'running') {
    return {
      pending: true,
      recoveryRequired: false,
      tone: 'info',
      title: `${display.title} in progress`,
      description: `Current stage: ${display.stageLabel}. Soldeck is checking Cloud SQL and will refresh automatically when it finishes.`,
    };
  }
  if (result.mutation.status === 'recovery_required') {
    return {
      pending: false,
      recoveryRequired: true,
      tone: 'warning',
      title: `${display.title} requires recovery`,
      description: display.recoveryNote ?? 'Check this change before it can continue.',
    };
  }
  if (result.mutation.status === 'failed') {
    return {
      pending: false,
      recoveryRequired: false,
      tone: 'warning',
      title: `${display.title} failed`,
      description: display.failureNote ?? failedMutationMessage(result.mutation),
    };
  }
  return {
    pending: false,
    recoveryRequired: false,
    tone: 'success',
    title: `${display.title} completed`,
    description: display.rolloutNote ?? `${display.title} finished in Cloud SQL.`,
  };
}

export interface TransferIamCleanupDisplay {
  visible: boolean;
  tone: 'warning' | 'info' | 'success';
  summary: string;
}

export function describeTransferIamCleanup(
  cleanup: TransferIamCleanupSummary | null | undefined,
): TransferIamCleanupDisplay {
  if (!cleanup || cleanup.status === 'not_required' || cleanup.status === 'complete') {
    return { visible: false, tone: 'success', summary: '' };
  }
  if (cleanup.status === 'failed') {
    return {
      visible: true,
      tone: 'warning',
      summary:
        cleanup.warning ||
        `Temporary Cloud Storage IAM cleanup failed (${cleanup.pendingGrantCount} grant${cleanup.pendingGrantCount === 1 ? '' : 's'} remaining). The transfer outcome was preserved; retry or revoke the conditional bucket binding.`,
    };
  }
  return {
    visible: true,
    tone: 'info',
    summary:
      cleanup.warning ||
      `Temporary Cloud Storage IAM cleanup is pending (${cleanup.pendingGrantCount} grant${cleanup.pendingGrantCount === 1 ? '' : 's'}${cleanup.nextAttemptAt ? `, next retry ${cleanup.nextAttemptAt}` : ''}).`,
  };
}

/* ------------------------------------------------------------------ */
/* PITR Clone Helpers                                                  */
/* ------------------------------------------------------------------ */

export type CloneMode = 'current' | 'pitr';

const STRICT_UTC_RFC3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;

export interface RecoveryWindowDisplay {
  available: boolean;
  badgeLabel: string;
  summary: string;
  boundsHint: string | null;
}

export function describeRecoveryWindow(
  details: Pick<DatabaseDetails, 'pointInTimeRecovery' | 'recoveryWindow'> | null | undefined,
): RecoveryWindowDisplay {
  const window: DatabaseRecoveryWindow | undefined = details?.recoveryWindow;
  if (!details || (!details.pointInTimeRecovery && !window?.enabled)) {
    return {
      available: false,
      badgeLabel: 'Point-in-time recovery off',
      summary: 'Point-in-time recovery is not turned on for this instance. Turn on automated backups and point-in-time recovery to clone to a specific UTC time.',
      boundsHint: null,
    };
  }
  if (window && !window.enabled) {
    return {
      available: false,
      badgeLabel: 'Point-in-time recovery off',
      summary: 'Point-in-time recovery is turned off for this instance.',
      boundsHint: null,
    };
  }
  const retentionNote =
    window?.transactionLogRetentionDays != null
      ? `Transaction logs configured for ${window.transactionLogRetentionDays} day${window.transactionLogRetentionDays === 1 ? '' : 's'}.`
      : 'Point-in-time recovery is enabled.';
  if (window?.boundsSource === 'provider' && (window.earliestRecoveryTime || window.latestRecoveryTime)) {
    return {
      available: true,
      badgeLabel: 'Point-in-time recovery on',
      summary: `${retentionNote} Provider-verified UTC recovery window is available.`,
      boundsHint: `Recoverable UTC window: ${window.earliestRecoveryTime ?? 'unknown'} → ${window.latestRecoveryTime ?? 'now'}`,
    };
  }
  return {
    available: true,
    badgeLabel: 'Point-in-time recovery on',
    summary: `${retentionNote} Exact provider bounds are currently unknown; Cloud SQL will validate the requested UTC timestamp before cloning.`,
    boundsHint: null,
  };
}

export interface CloneRequestInput {
  mode: CloneMode;
  sourceOwnership: 'managed' | 'external';
  sourceDatabaseId: string;
  targetEnvironmentId: string;
  targetInstanceName: string;
  pointInTime?: string;
  recoveryWindow?: DatabaseRecoveryWindow | null;
  pitrEnabled?: boolean;
  /** As typed: empty for the default (twice the clone's size, at least 100 GB), 0 for no limit. */
  storageGrowthLimitGb?: string;
}

export interface CloneRequestPayload {
  sourceOwnership: 'managed' | 'external';
  sourceDatabaseId: string;
  targetEnvironmentId: string;
  targetInstanceName: string;
  pointInTime?: string;
  storageGrowthLimitGb?: number;
}

/**
 * Builds the `db_clone` payload cleanly:
 * - Current-state clones omit `pointInTime` entirely.
 * - Point-in-time clones require an explicit UTC RFC3339 timestamp ending in `Z`
 *   (never converting timezone-free local input) and reject disabled PITR.
 */
export function buildCloneRequestPayload(input: CloneRequestInput): CloneRequestPayload {
  const targetInstanceName = input.targetInstanceName.trim();
  if (!targetInstanceName) {
    throw new Error('Enter a new Cloud SQL instance name for the clone.');
  }
  const limitText = (input.storageGrowthLimitGb ?? '').trim();
  const limit = limitText === '' ? undefined : Number(limitText);
  if (limit !== undefined && (!/^\d+$/.test(limitText) || limit > 65536)) {
    throw new Error('Enter the storage growth limit as a whole number of GB up to 65536, 0 for no limit, or leave it empty for the default.');
  }
  const base: CloneRequestPayload = {
    sourceOwnership: input.sourceOwnership,
    sourceDatabaseId: input.sourceDatabaseId,
    targetEnvironmentId: input.targetEnvironmentId,
    targetInstanceName,
    ...(limit === undefined ? {} : { storageGrowthLimitGb: limit }),
  };
  if (input.mode === 'current') {
    return base;
  }
  if (input.pitrEnabled === false || input.recoveryWindow?.enabled === false) {
    throw new Error('Point-in-time recovery is not enabled on this database instance.');
  }
  const raw = (input.pointInTime ?? '').trim();
  if (!raw) {
    throw new Error('Enter a UTC timestamp in RFC3339 format (for example 2026-11-26T14:30:00Z).');
  }
  if (!STRICT_UTC_RFC3339.test(raw)) {
    throw new Error('Use an explicit UTC RFC3339 timestamp ending in "Z" (for example 2026-11-26T14:30:00Z). Local timezone offsets and timezone-free times are not accepted.');
  }
  return {
    ...base,
    pointInTime: raw,
  };
}

/* ------------------------------------------------------------------ */
/* Cloud Monitoring Metrics Presentation & SVG Sparkline Helpers       */
/* ------------------------------------------------------------------ */

export interface MetricCardMetadata {
  key: DatabaseMetricKey;
  label: string;
  description: string;
}

export const DATABASE_METRIC_CARD_META: Record<DatabaseMetricKey, MetricCardMetadata> = {
  cpu: {
    key: 'cpu',
    label: 'CPU utilization',
    description: 'Average CPU use over the selected time range.',
  },
  memory: {
    key: 'memory',
    label: 'Memory utilization',
    description: 'Average memory use over the selected time range.',
  },
  disk: {
    key: 'disk',
    label: 'Disk utilization',
    description: 'Average disk use over the selected time range.',
  },
  connections: {
    key: 'connections',
    label: 'Connections',
    description: 'Open PostgreSQL connections, including idle ones.',
  },
  replicationLag: {
    key: 'replicationLag',
    label: 'Replication lag',
    description: 'Longest delay, in seconds, before a replica caught up, over the selected time range.',
  },
};

export function formatMetricValue(
  value: number | null,
  unit: DatabaseMetricSeries['unit'],
): string {
  if (value === null || !Number.isFinite(value)) return '—';
  if (unit === 'ratio') {
    const pct = value * 100;
    return `${pct >= 100 ? pct.toFixed(0) : pct.toFixed(1)}%`;
  }
  if (unit === 'count') {
    return Number.isInteger(value) ? String(value) : value.toFixed(1);
  }
  return value < 10 ? `${value.toFixed(2)}s` : `${value.toFixed(1)}s`;
}

/**
 * Usage levels for the CPU, memory and disk tiles (L14), as fractions of the instance's capacity.
 * Disk warns earlier: a full disk stops writes, and growing it takes time.
 */
export const DATABASE_METRIC_THRESHOLDS = {
  cpu: { warning: 0.8, critical: 0.95 },
  memory: { warning: 0.85, critical: 0.95 },
  disk: { warning: 0.75, critical: 0.9 },
} as const satisfies Partial<Record<DatabaseMetricKey, { warning: number; critical: number }>>;

export type DatabaseMetricLevel = 'normal' | 'warning' | 'critical';

export interface DatabaseMetricLevelView {
  level: DatabaseMetricLevel;
  /** Tone for the value, the line and the pill. `null` when usage is normal. */
  tone: 'warning' | 'danger' | null;
  /** Short text cue, so colour is never the only signal. */
  label: string | null;
  /** One sentence on why, for the pill tooltip and screen readers. */
  hint: string | null;
}

const NORMAL_LEVEL: DatabaseMetricLevelView = { level: 'normal', tone: null, label: null, hint: null };

/** How high the latest CPU, memory or disk reading is. Other metrics, and missing data, are always normal. */
export function databaseMetricLevel(
  series: Pick<DatabaseMetricSeries, 'key' | 'status' | 'current' | 'unit'>,
): DatabaseMetricLevelView {
  if (series.status !== 'ok' || series.unit !== 'ratio') return NORMAL_LEVEL;
  if (series.key !== 'cpu' && series.key !== 'memory' && series.key !== 'disk') return NORMAL_LEVEL;
  const value = series.current;
  if (value === null || !Number.isFinite(value)) return NORMAL_LEVEL;
  const limits = DATABASE_METRIC_THRESHOLDS[series.key];
  const used = `${formatMetricValue(value, 'ratio')} in use.`;
  if (value >= limits.critical) {
    const advice = series.key === 'disk' ? 'Add storage before the disk fills up.' : 'Consider a larger instance size.';
    return { level: 'critical', tone: 'danger', label: 'Very high', hint: `${used} ${advice}` };
  }
  if (value >= limits.warning) {
    return { level: 'warning', tone: 'warning', label: 'High', hint: `${used} Keep an eye on it.` };
  }
  return NORMAL_LEVEL;
}

export interface SparklinePointCoord {
  x: number;
  y: number;
  timestamp: string;
  value: number;
}

export type SparklineGeometry =
  | { kind: 'empty'; width: number; height: number; segments: SparklinePointCoord[][] }
  | { kind: 'single'; width: number; height: number; point: SparklinePointCoord; segments: SparklinePointCoord[][] }
  | {
      kind: 'flat';
      width: number;
      height: number;
      y: number;
      points: SparklinePointCoord[];
      segments: SparklinePointCoord[][];
      polyline: string;
    }
  | {
      kind: 'line';
      width: number;
      height: number;
      points: SparklinePointCoord[];
      segments: SparklinePointCoord[][];
      polyline: string;
    };

function splitSparklineSegments(
  coords: readonly SparklinePointCoord[],
  alignmentPeriodSeconds?: number,
): SparklinePointCoord[][] {
  if (coords.length === 0) return [];
  if (!alignmentPeriodSeconds || alignmentPeriodSeconds <= 0) {
    return [[...coords]];
  }
  const gapThresholdMs = alignmentPeriodSeconds * 1.5 * 1000;
  const segments: SparklinePointCoord[][] = [[coords[0]]];
  for (let i = 1; i < coords.length; i += 1) {
    const prevTs = Date.parse(coords[i - 1].timestamp);
    const currTs = Date.parse(coords[i].timestamp);
    if (currTs - prevTs > gapThresholdMs) {
      segments.push([coords[i]]);
    } else {
      segments[segments.length - 1].push(coords[i]);
    }
  }
  return segments;
}

/**
 * Projects metric points onto an inline SVG viewport without fabricating values
 * for missing intervals and without NaN coordinates on single-point or flat series.
 * When `alignmentPeriodSeconds` is provided, splits points into separate segments
 * across missing sampling buckets so gaps remain visible.
 */
export function buildSparklineGeometry(
  rawPoints: readonly DatabaseMetricPoint[],
  width = 220,
  height = 56,
  timeBounds?: { startTime?: string; endTime?: string; alignmentPeriodSeconds?: number },
): SparklineGeometry {
  const padX = 4;
  const padY = 6;
  const usableW = Math.max(width - padX * 2, 1);
  const usableH = Math.max(height - padY * 2, 1);

  const valid = [...rawPoints]
    .filter(p => Number.isFinite(p.value) && !Number.isNaN(Date.parse(p.timestamp)))
    .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));

  if (valid.length === 0) {
    return { kind: 'empty', width, height, segments: [] };
  }

  const parsedStart = timeBounds?.startTime ? Date.parse(timeBounds.startTime) : Number.NaN;
  const parsedEnd = timeBounds?.endTime ? Date.parse(timeBounds.endTime) : Number.NaN;
  const firstTs = Date.parse(valid[0].timestamp);
  const lastTs = Date.parse(valid[valid.length - 1].timestamp);
  const minTs = Number.isFinite(parsedStart) ? Math.min(parsedStart, firstTs) : firstTs;
  const maxTs = Number.isFinite(parsedEnd) ? Math.max(parsedEnd, lastTs) : lastTs;
  const spanTs = maxTs - minTs;

  const projectX = (ts: number, idx: number, total: number): number => {
    if (spanTs > 0) {
      return Number((padX + ((ts - minTs) / spanTs) * usableW).toFixed(2));
    }
    if (total === 1) {
      return Number((width / 2).toFixed(2));
    }
    return Number((padX + (idx / (total - 1)) * usableW).toFixed(2));
  };

  if (valid.length === 1) {
    const p = valid[0];
    const point: SparklinePointCoord = {
      x: projectX(Date.parse(p.timestamp), 0, 1),
      y: Number((height / 2).toFixed(2)),
      timestamp: p.timestamp,
      value: p.value,
    };
    return {
      kind: 'single',
      width,
      height,
      point,
      segments: [[point]],
    };
  }

  let minVal = valid[0].value;
  let maxVal = valid[0].value;
  for (const p of valid) {
    if (p.value < minVal) minVal = p.value;
    if (p.value > maxVal) maxVal = p.value;
  }

  if (maxVal === minVal) {
    const midY = Number((height / 2).toFixed(2));
    const coords = valid.map((p, idx) => ({
      x: projectX(Date.parse(p.timestamp), idx, valid.length),
      y: midY,
      timestamp: p.timestamp,
      value: p.value,
    }));
    return {
      kind: 'flat',
      width,
      height,
      y: midY,
      points: coords,
      segments: splitSparklineSegments(coords, timeBounds?.alignmentPeriodSeconds),
      polyline: coords.map(c => `${c.x},${c.y}`).join(' '),
    };
  }

  const valSpan = maxVal - minVal;
  const coords = valid.map((p, idx) => ({
    x: projectX(Date.parse(p.timestamp), idx, valid.length),
    y: Number((padY + (1 - (p.value - minVal) / valSpan) * usableH).toFixed(2)),
    timestamp: p.timestamp,
    value: p.value,
  }));

  return {
    kind: 'line',
    width,
    height,
    points: coords,
    segments: splitSparklineSegments(coords, timeBounds?.alignmentPeriodSeconds),
    polyline: coords.map(c => `${c.x},${c.y}`).join(' '),
  };
}

/**
 * Generates a unique, max-length-safe Cloud SQL read replica instance name
 * that never collides with the primary instance name or existing replica rows.
 */
export function generateNextReplicaName(
  primaryName: string,
  existingReplicaNames: readonly string[],
  maxLength = 48,
): string {
  const trimmedPrimary = primaryName.trim().toLowerCase();
  const used = new Set<string>();
  if (trimmedPrimary) used.add(trimmedPrimary);
  for (const name of existingReplicaNames) {
    const normalized = name.trim().toLowerCase();
    if (normalized) used.add(normalized);
  }
  for (let index = 1; index <= used.size + 1000; index++) {
    const suffix = trimmedPrimary ? `-read-${index}` : `replica-${index}`;
    const candidate = trimmedPrimary
      ? `${trimmedPrimary.slice(0, Math.max(1, maxLength - suffix.length)).replace(/-+$/, '') || 'db'}${suffix}`
      : suffix.slice(0, maxLength);
    if (!used.has(candidate)) {
      return candidate;
    }
  }
  return `replica-${Date.now()}`.slice(0, maxLength);
}
