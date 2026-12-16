import type { CloudSqlOperationHandle, CloudSqlOperationSnapshot } from './operations';
import type { StructuralChangeDiff, VerifyStructuralPlanBundle } from './managed-resources';

export type DatabaseUserType = 'BUILT_IN' | 'CLOUD_IAM_USER' | 'CLOUD_IAM_SERVICE_ACCOUNT';
export interface DatabaseTarget {
  organizationId: string;
  id: string; name: string; projectId: string; region: string; cloudTargetId: string;
  applicationId: string | null; environmentId: string | null; environmentName: string | null;
  protectionTier: 'standard' | 'protected' | null;
  /** This install's id, when known: secrets Soldeck creates for the database are labelled with it. */
  installId?: string;
}
export interface DatabaseRecoveryWindow {
  enabled: boolean;
  transactionLogRetentionDays: number | null;
  earliestRecoveryTime: string | null;
  latestRecoveryTime: string | null;
  boundsSource: 'provider' | 'unknown';
  checkedAt?: string;
}
export interface DatabaseReplicaSummary {
  name: string;
  region: string;
  state: string;
  masterInstanceName: string;
  connectionName: string;
  privateIp: string | null;
  directPrivateConnectionUrlTemplate: string | null;
  cloudSqlProxyCommand: string;
  connectionUrlTemplate: string;
  readOnly: true;
  management: 'managed' | 'external';
}
export interface DatabaseReplicaList { replicas: DatabaseReplicaSummary[] }
export interface DatabaseDetails {
  recoveryWindow?: DatabaseRecoveryWindow;
  instanceType?: string;
  masterInstanceName?: string | null;
  replicaNames?: string[];
  readOnly?: boolean;
  connectionName: string; privateIp: string | null; publicIp: string | null; state: string;
  activationPolicy: string; availabilityType: string; gceZone: string | null; databaseVersion: string;
  tier: string; diskSizeGb: number; diskAutoresize: boolean; backupEnabled: boolean;
  pointInTimeRecovery: boolean; iamAuthEnabled: boolean; serviceAccountEmailAddress: string | null;
  directPrivateConnectionUrlTemplate: string | null;
  cloudSqlProxyCommand: string; connectionUrlTemplate: string;
  sslMode?: string; requireSsl?: boolean;
  diskAutoresizeLimitGb?: number; backupRetentionCount?: number;
  databaseFlags?: { name: string; value: string }[];
}
export interface DatabaseUser { name: string; type: DatabaseUserType; host?: string }
export interface LogicalDatabase { name: string; charset?: string; collation?: string }
export type AdminMutationKind =
  | 'create_database' | 'delete_database'
  | 'create_user' | 'delete_user' | 'rotate_password';

export const ADMIN_RECOVERY_CODES = {
  PASSWORD_REENTRY_REQUIRED: 'PASSWORD_REENTRY_REQUIRED',
  SQL_SUBMISSION_UNKNOWN: 'SQL_SUBMISSION_UNKNOWN',
  SECRET_PUBLICATION_AMBIGUOUS: 'SECRET_PUBLICATION_AMBIGUOUS',
  STAGING_SECRET_AMBIGUOUS: 'STAGING_SECRET_AMBIGUOUS',
  CUTOVER_APPROVAL_REQUIRED: 'CUTOVER_APPROVAL_REQUIRED',
  CUTOVER_ROLLOUT_FAILED: 'CUTOVER_ROLLOUT_FAILED',
  MANUAL_CUTOVER_REQUIRED: 'MANUAL_CUTOVER_REQUIRED',
  /**
   * On a failed change: a read of Google Cloud it needed was still limited or unavailable after the
   * shared retries, so it stopped before changing Cloud SQL. `busyRead` says what could not be read.
   */
  GOOGLE_READ_BUSY: 'GOOGLE_READ_BUSY',
} as const;
export type AdminRecoveryCode = (typeof ADMIN_RECOVERY_CODES)[keyof typeof ADMIN_RECOVERY_CODES];

export type CutoverStrategy = 'managed_maintenance' | 'manual_maintenance';

export interface CutoverConsumerSnapshot {
  resourceId: string;
  resourceType: 'service' | 'job';
  name: string;
  secretVersion: string | null;
}

export interface OperationAuditEvidence {
  logEntryId: string;
  summary: string;
}

export interface OperationVerificationContext {
  objectName: string;
  userType?: DatabaseUserType | null;
  userHost?: string | null;
  expectedPrincipal?: string;
  startedAt: Date;
  endedAt?: Date;
  auditEvidence?: OperationAuditEvidence;
}

export interface UnsubmittedVerificationResult {
  verified: boolean;
  reason?: string;
  matchingOperationName?: string;
}

export type AdminMutationStatus = 'running' | 'succeeded' | 'failed' | 'recovery_required';
export type SecretRollout = 'queued' | 'awaiting_confirmation' | 'manual_required' | 'not_applicable';

export interface SecretVersionReference {
  secretId: string;
  secretVersion: string;
}

export interface DatabaseAdminExecutionDependencies {
  verifyPlanBundle?: VerifyStructuralPlanBundle;
}

export interface ConfirmCutoverRequest {
  action: 'confirm_cutover';
  planDigest: string;
  confirmation?: string;
  password?: string;
}

export interface AdminMutationRecord {
  id: string;
  databaseId: string;
  kind: AdminMutationKind;
  name: string;
  status: AdminMutationStatus;
  stage: string;
  providerOperation?: CloudSqlOperationHandle;
  secretId?: string;
  secretVersion?: string;
  secretRollout: SecretRollout;
  rolloutChangeId?: string;
  rolloutChangeStatus?: 'draft' | 'planning' | 'awaiting_confirmation' | 'applying' | 'succeeded' | 'failed' | 'recovery_required' | 'discarded';
  rolloutAppliedAt?: string;
  cleanupState?: 'not_required' | 'pending' | 'complete' | 'failed';
  recoveryCode?: string;
  cutoverStrategy?: CutoverStrategy;
  maintenanceAcknowledged?: boolean;
  cutoverPlanChangeId?: string;
  cutoverPlanDigest?: string;
  cutoverPlanDiff?: StructuralChangeDiff | null;
  cutoverPlanOutput?: string | null;
  cutoverConsumers?: CutoverConsumerSnapshot[];
  cutoverApprovedBy?: string;
  cutoverApprovedAt?: string;
  failureReason?: string;
  /** With recovery code GOOGLE_READ_BUSY: which read stayed busy, and to wait a minute and try again. */
  busyRead?: string;
  nextAttemptAt?: string;
  createdAt?: string;
  updatedAt?: string;
  completedAt?: string;
}

export interface AdminMutationResult {
  name: string;
  type?: DatabaseUserType;
  secretId?: string;
  secretVersion?: string;
  secretRollout: SecretRollout;
  mutation: AdminMutationRecord;
}

export type DatabaseAdminMutationInput =
  | { kind: 'create_database'; name: string; charset?: string; collation?: string }
  | { kind: 'delete_database'; name: string }
  | { kind: 'create_user'; user: DatabaseUser; password?: string }
  | { kind: 'delete_user'; name: string; host?: string }
  | { kind: 'rotate_password'; name: string; password: string; host?: string };

export interface DatabaseAdminPort {
  details(target: DatabaseTarget): Promise<DatabaseDetails>;
  listReplicas(target: DatabaseTarget): Promise<DatabaseReplicaSummary[]>;
  listDatabases(target: DatabaseTarget): Promise<LogicalDatabase[]>;
  listUsers(target: DatabaseTarget): Promise<DatabaseUser[]>;
  submitMutation(target: DatabaseTarget, mutation: DatabaseAdminMutationInput): Promise<CloudSqlOperationHandle>;
  getCloudSqlOperation(handle: CloudSqlOperationHandle): Promise<CloudSqlOperationSnapshot>;
  stagePassword(target: DatabaseTarget, mutationId: string, password: string): Promise<SecretVersionReference>;
  inspectStagingSecret(target: DatabaseTarget, mutationId: string, includeDisabled?: boolean): Promise<{ versions: SecretVersionReference[] }>;
  readStagedPassword(target: DatabaseTarget, ref: SecretVersionReference): Promise<string>;
  /**
   * Adds a version to a secret of the environment. `createMissing: false` refuses a secret that does not exist
   * (a Blueprint setup writes only to secrets OpenTofu made, never makes one beside it).
   */
  publishDestinationPassword(target: DatabaseTarget, secretId: string, password: string, confirmation?: unknown,
    options?: { createMissing?: boolean }): Promise<SecretVersionReference>;
  cleanupStagingSecret(target: DatabaseTarget, ref: SecretVersionReference): Promise<void>;
  validateDestinationSecret?(target: DatabaseTarget, secretId: string, confirmation?: unknown): Promise<void>;
  verifyDestinationSecretVersion?(target: DatabaseTarget, ref: SecretVersionReference, expectedPassword?: string): Promise<void>;
  disableDestinationSecretVersion?(target: DatabaseTarget, ref: SecretVersionReference): Promise<void>;
  /** Destroys a version of a secret of the environment (a destroyed version is no longer billed; a disabled one is). */
  destroyDestinationSecretVersion?(target: DatabaseTarget, ref: SecretVersionReference): Promise<void>;
  verifyMutationOperation?(target: DatabaseTarget, kind: AdminMutationKind, handle: CloudSqlOperationHandle, startedAt: Date, context?: OperationVerificationContext): Promise<void>;
  verifyNoMatchingOperation?(target: DatabaseTarget, kind: AdminMutationKind, context: OperationVerificationContext): Promise<UnsubmittedVerificationResult>;
}

/**
 * The message of a Google read that still failed after its retries (429 or 5xx), or null. The
 * worker's Google client marks such an error (`unavailableRead`); its message already names what
 * could not be read and says to wait a minute, so it is shown as it is, never replaced.
 */
export function unavailableReadMessage(error: unknown): string | null {
  return error instanceof Error && (error as { unavailableRead?: unknown }).unavailableRead === true ? error.message : null;
}

/**
 * What to tell the user about a failed database change. A change stopped by a read that stayed busy
 * (GOOGLE_READ_BUSY) says which read and to wait a minute and try again; any other failure points
 * at the Cloud SQL operation history.
 */
export function failedMutationMessage(mutation: Pick<AdminMutationRecord, 'recoveryCode' | 'busyRead'>): string {
  if (mutation.recoveryCode === ADMIN_RECOVERY_CODES.GOOGLE_READ_BUSY) {
    return mutation.busyRead
      ?? 'Soldeck could not read what this change needed from Google Cloud, because Google Cloud was busy, also after trying again for a while. Wait a minute, then try again.';
  }
  return 'Cloud SQL database administration failed. Check Cloud SQL operation history.';
}

/**
 * A definitive error means the provider did not accept the write. With `cause` a Google read that
 * still failed after its retries, the error keeps that read's plain message (and stays marked).
 */
export class DatabaseAdminProviderError extends Error {
  readonly unavailableRead: boolean;
  constructor(readonly definitive: boolean, cause?: unknown) {
    const read = unavailableReadMessage(cause);
    super(read ?? 'Database administration provider request failed.', cause === undefined ? undefined : { cause });
    this.unavailableRead = read !== null;
  }
}
export class DatabaseAdminError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}
export const LOGICAL_DATABASE_CHARSETS = ['UTF8', 'SQL_ASCII', 'LATIN1'] as const;
export type LogicalDatabaseCharset = (typeof LOGICAL_DATABASE_CHARSETS)[number];

export function databaseCharset(value: unknown): LogicalDatabaseCharset | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || value.trim() !== value) {
    throw new DatabaseAdminError(`Choose a supported charset: ${LOGICAL_DATABASE_CHARSETS.join(', ')}.`);
  }
  if (!(LOGICAL_DATABASE_CHARSETS as readonly string[]).includes(value)) {
    throw new DatabaseAdminError(`Choose a supported charset: ${LOGICAL_DATABASE_CHARSETS.join(', ')}.`);
  }
  return value as LogicalDatabaseCharset;
}

const COLLATION_PATTERN = /^(?:C|POSIX|[a-zA-Z]{2,3}(?:_[a-zA-Z0-9]{2,8})?(?:\.[a-zA-Z0-9-]{2,16})?(?:@[a-zA-Z0-9]{1,16})?|C\.[a-zA-Z0-9-]{2,16})$/;

export function databaseCollation(value: unknown): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (
    typeof value !== 'string' ||
    value.length > 64 ||
    value.trim() !== value ||
    /[\u0000-\u001f\u007f\s'"`;,\\/]/.test(value) ||
    !COLLATION_PATTERN.test(value)
  ) {
    throw new DatabaseAdminError('Provide a valid PostgreSQL collation (for example C, POSIX, C.UTF-8, or en_US.UTF8).');
  }
  return value;
}

export function databaseObjectName(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_-]{0,62}$/.test(value)) {
    throw new DatabaseAdminError('Use a name of 1–63 letters, numbers, underscores or hyphens, starting with a letter or underscore.');
  }
  return value;
}
export function databaseUserType(value: unknown): DatabaseUserType {
  if (value === undefined) return 'BUILT_IN';
  if (value === 'BUILT_IN' || value === 'CLOUD_IAM_USER' || value === 'CLOUD_IAM_SERVICE_ACCOUNT') return value;
  throw new DatabaseAdminError('Choose a built-in, Cloud IAM user or Cloud IAM service account.');
}
export function databaseUserName(value: unknown, type?: DatabaseUserType): string {
  if (type === 'BUILT_IN') return databaseObjectName(value);
  if (typeof value !== 'string' || value.length > 254 || !/^[a-zA-Z0-9_.@+-]+$/.test(value)) {
    throw new DatabaseAdminError('Provide a valid database user name.');
  }
  const email = /^[a-zA-Z0-9_+.-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/;
  if (type && (!email.test(value) || (type === 'CLOUD_IAM_SERVICE_ACCOUNT' && !/\.iam(?:\.gserviceaccount\.com)?$/.test(value)))) {
    throw new DatabaseAdminError('Provide the IAM principal email.');
  }
  return type === 'CLOUD_IAM_SERVICE_ACCOUNT' ? value.replace(/\.gserviceaccount\.com$/, '') : value;
}
export function requireDatabaseConfirmation(target: DatabaseTarget, value: unknown): void {
  if (target.protectionTier === 'protected' && (!target.environmentName || value !== target.environmentName)) {
    throw new DatabaseAdminError(`Type "${target.environmentName}" to confirm this change in the Protected Environment.`, 409);
  }
}

/**
 * Generates copyable PostgreSQL GRANT statements for a Cloud SQL IAM user/service-account role.
 * Defaults to least-privilege runtime access (`USAGE` + DML + sequences); pass `'migrations'`
 * to also grant `CREATE ON SCHEMA public`. `ownerRole` is the role that creates future tables
 * (for `ALTER DEFAULT PRIVILEGES FOR ROLE ...`).
 */
export function iamUserGrantSql(
  roleName: string,
  mode: 'app' | 'migrations' = 'app',
  ownerRole = 'postgres',
): string {
  const quoted = `"${roleName.replaceAll('"', '""')}"`;
  const owner = `"${ownerRole.replaceAll('"', '""')}"`;
  const schemaPriv = mode === 'migrations' ? 'USAGE, CREATE' : 'USAGE';
  return [
    `GRANT ${schemaPriv} ON SCHEMA public TO ${quoted};`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${quoted};`,
    `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${quoted};`,
    `ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${quoted};`,
    `ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${quoted};`,
  ].join('\n');
}
