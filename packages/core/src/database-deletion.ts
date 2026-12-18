/**
 * What happens to a Cloud SQL instance's data when Soldeck deletes the instance.
 *
 * Cloud SQL deletes every automated and on-demand backup together with the instance. The only
 * backups that survive are a final backup taken at deletion time and, when the instance had
 * `retainBackupsOnDelete` set, its existing backups. Soldeck therefore never deletes a Cloud SQL
 * instance without an explicit, recorded choice: keep a final backup (and for how long), or
 * delete without one. The choice is required by the API, stored with the staged removal and
 * checked again by the worker right before anything is deleted.
 */

export const FINAL_BACKUP_DEFAULT_DAYS = 30;
export const FINAL_BACKUP_MIN_DAYS = 1;
export const FINAL_BACKUP_MAX_DAYS = 365;

/** The backup choice for one deletion. There is no default: callers must send one of these. */
export type DatabaseDeletionBackup =
  | { mode: 'final_backup'; retentionDays: number; keepExistingBackups: boolean }
  | { mode: 'none' };

/** The choice as stored with a staged removal (and read back by the worker). */
export interface DatabaseDeletionChoice {
  backup: DatabaseDeletionBackup;
  confirmedBy: string;
  confirmedAt: string;
  /**
   * The user confirmed, by name, that Soldeck turns this database's deletion protection off just
   * before it deletes it (a checkbox in the delete or teardown dialog). Never set in a Protected
   * environment, where Soldeck never deletes a database with deletion protection on.
   */
  turnOffDeletionProtection?: true;
}

/** One Cloud SQL instance the worker may delete, with the choice that was confirmed for it. */
export interface CloudSqlInstanceDeletion {
  instanceName: string;
  backup: DatabaseDeletionBackup;
  /** See `DatabaseDeletionChoice.turnOffDeletionProtection`. */
  turnOffDeletionProtection?: true;
}

export interface DatabaseDeleteRequest {
  databaseNameConfirmation: string;
  backup: DatabaseDeletionBackup;
  /** True when the request confirms turning deletion protection off first (`"turnOffDeletionProtection": true`). */
  turnOffDeletionProtection: boolean;
}

export class DatabaseDeleteRequestError extends Error {
  readonly status = 400;
  constructor(readonly code: 'database_name_confirmation_required' | 'backup_choice_required' | 'invalid_backup_choice'
    | 'deletion_protection_confirmation_required',
    message: string) {
    super(message);
    this.name = 'DatabaseDeleteRequestError';
  }
}

function plainObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

const BACKUP_CHOICE_REQUIRED = 'Choose what happens to the data: keep a final backup (and for how many days), ' +
  'or delete without a final backup.';

/**
 * Parses the backup choice. `undefined`/missing is refused: there is no silent default.
 * Accepted shapes: `{ mode: 'final_backup', retentionDays: 1..365, keepExistingBackups?: boolean }`
 * and `{ mode: 'none' }`.
 */
export function parseDatabaseDeletionBackup(input: unknown): DatabaseDeletionBackup {
  const body = plainObject(input);
  if (!body || body.mode === undefined) throw new DatabaseDeleteRequestError('backup_choice_required', BACKUP_CHOICE_REQUIRED);
  if (body.mode === 'none') {
    if (Object.keys(body).length !== 1) {
      throw new DatabaseDeleteRequestError('invalid_backup_choice', 'Deleting without a final backup takes no other settings.');
    }
    return { mode: 'none' };
  }
  if (body.mode !== 'final_backup') throw new DatabaseDeleteRequestError('backup_choice_required', BACKUP_CHOICE_REQUIRED);
  const allowed = new Set(['mode', 'retentionDays', 'keepExistingBackups']);
  if (Object.keys(body).some(key => !allowed.has(key))) {
    throw new DatabaseDeleteRequestError('invalid_backup_choice', 'The final backup choice has an unknown setting.');
  }
  const days = body.retentionDays;
  if (typeof days !== 'number' || !Number.isInteger(days) || days < FINAL_BACKUP_MIN_DAYS || days > FINAL_BACKUP_MAX_DAYS) {
    throw new DatabaseDeleteRequestError('invalid_backup_choice',
      `Keep the final backup for ${FINAL_BACKUP_MIN_DAYS} to ${FINAL_BACKUP_MAX_DAYS} days.`);
  }
  if (body.keepExistingBackups !== undefined && typeof body.keepExistingBackups !== 'boolean') {
    throw new DatabaseDeleteRequestError('invalid_backup_choice', 'Choose whether to keep the existing backups.');
  }
  return { mode: 'final_backup', retentionDays: days, keepExistingBackups: body.keepExistingBackups === true };
}

/** The DELETE body for one managed database: the typed instance name plus the backup choice. */
export function parseDatabaseDeleteRequest(input: unknown, instanceName: string): DatabaseDeleteRequest {
  const body = plainObject(input);
  if (!body || body.databaseNameConfirmation !== instanceName) {
    throw new DatabaseDeleteRequestError('database_name_confirmation_required',
      `Enter "${instanceName}" exactly to delete this database.`);
  }
  if (Object.keys(body).some(key => !['databaseNameConfirmation', 'backup', 'turnOffDeletionProtection'].includes(key))) {
    throw new DatabaseDeleteRequestError('invalid_backup_choice', 'The delete request has an unknown setting.');
  }
  if (body.turnOffDeletionProtection !== undefined && typeof body.turnOffDeletionProtection !== 'boolean') {
    throw new DatabaseDeleteRequestError('invalid_backup_choice', 'Send turnOffDeletionProtection as true or false.');
  }
  return {
    databaseNameConfirmation: instanceName, backup: parseDatabaseDeletionBackup(body.backup),
    turnOffDeletionProtection: body.turnOffDeletionProtection === true,
  };
}

/**
 * The databases a teardown request confirms turning deletion protection off for
 * (`"turnOffDeletionProtection": ["orders-db"]`). Missing means none.
 */
export function parseTeardownProtectionConsent(input: unknown): Set<string> {
  const value = plainObject(input)?.turnOffDeletionProtection;
  if (value === undefined) return new Set();
  if (!Array.isArray(value) || value.some(name => typeof name !== 'string' || !name)) {
    throw new DatabaseDeleteRequestError('invalid_backup_choice',
      'Send turnOffDeletionProtection as a list of database names.');
  }
  return new Set(value as string[]);
}

/** Reads a stored choice back strictly; anything malformed counts as no choice. */
export function parseStoredDeletionChoice(value: unknown): DatabaseDeletionChoice | null {
  const stored = plainObject(value);
  if (!stored || typeof stored.confirmedBy !== 'string' || typeof stored.confirmedAt !== 'string') return null;
  try {
    return {
      backup: parseDatabaseDeletionBackup(stored.backup), confirmedBy: stored.confirmedBy, confirmedAt: stored.confirmedAt,
      ...(stored.turnOffDeletionProtection === true ? { turnOffDeletionProtection: true as const } : {}),
    };
  } catch {
    return null;
  }
}

/** One plain sentence for previews, audit entries and toasts. */
export function describeDeletionBackup(instanceName: string, backup: DatabaseDeletionBackup): string {
  if (backup.mode === 'none') {
    return `${instanceName} is deleted without a final backup. Its data and all of its backups are gone for good.`;
  }
  const days = `${backup.retentionDays} ${backup.retentionDays === 1 ? 'day' : 'days'}`;
  return `A final backup of ${instanceName} is kept for ${days} after deletion` +
    (backup.keepExistingBackups ? ', and its existing backups are kept too.' : '. Its other backups are deleted with it.');
}

// ---------------------------------------------------------------------------------------------
// Backups that outlive their instance ("Backups of deleted databases")
// ---------------------------------------------------------------------------------------------

export interface RetainedDatabaseBackup {
  /** Last segment of `projects/{project}/backups/{id}`. */
  id: string;
  /** Full resource name, as gcloud and the restore command take it. */
  name: string;
  instanceName: string;
  /** FINAL, AUTOMATED or ON_DEMAND (as Cloud SQL reports it). */
  type: string;
  state: string;
  takenAt: string | null;
  expiresAt: string | null;
  instanceDeletedAt: string | null;
  sizeBytes: number | null;
  description: string | null;
  databaseVersion: string | null;
  location: string | null;
}

export interface RetainedDatabaseBackupPort {
  /** Backups of instances that no longer exist (they carry `instanceDeletionTime`). */
  listDeletedInstanceBackups(projectId: string): Promise<RetainedDatabaseBackup[]>;
  /** One backup by id, or null when Cloud SQL has no such backup. */
  getBackup(projectId: string, backupId: string): Promise<RetainedDatabaseBackup | null>;
  /** Sends the delete; resolves once Cloud SQL accepted it. */
  deleteBackup(projectId: string, backupId: string): Promise<{ operation: string | null }>;
}

export class RetainedBackupError extends Error {
  constructor(readonly code: string, readonly status: number, message: string) {
    super(message);
    this.name = 'RetainedBackupError';
  }
}

export const RETAINED_BACKUP_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function parseRetainedBackupDeleteRequest(input: unknown, instanceName: string): void {
  const body = plainObject(input);
  if (!body || Object.keys(body).length !== 1 || body.instanceNameConfirmation !== instanceName) {
    throw new RetainedBackupError('instance_name_confirmation_required', 400,
      `Enter "${instanceName}" exactly to delete this backup.`);
  }
}

/** The command that restores a kept backup into a new Cloud SQL instance. */
export function retainedBackupRestoreCommand(projectId: string, backupName: string, newInstanceName = 'NEW_INSTANCE_NAME') {
  return `gcloud sql backups restore ${backupName} --restore-instance=${newInstanceName} --project=${projectId}`;
}


/** "flow-db", "a and b", "a, b and c". */
function listNames(names: readonly string[]): string {
  return names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/**
 * Why a teardown or a delete is refused when a database with deletion protection on was not
 * confirmed: names each one and the confirmation that lets Soldeck turn the protection off itself.
 */
export function deletionProtectionConsentRequired(databaseNames: readonly string[], teardown: boolean): string {
  const one = databaseNames.length === 1;
  const names = listNames(databaseNames);
  return `${one ? 'Database' : 'Databases'} ${names} ${one ? 'has' : 'have'} deletion protection on. Nothing was deleted. `
    + `Confirm that Soldeck turns deletion protection off and deletes ${one ? 'it' : 'them'}`
    + `${teardown ? ' with this teardown' : ''} (the checkbox in the dialog, or "turnOffDeletionProtection" in an API request).`;
}

/**
 * Why a database with deletion protection on is never deleted in a Protected environment, where the
 * protection is always on: this rule cannot be confirmed past.
 */
export function protectedEnvironmentDatabaseRefusal(databaseNames: readonly string[], environmentName: string): string {
  const one = databaseNames.length === 1;
  return `${environmentName} is a Protected environment: deletion protection is always on for its databases, and Soldeck never `
    + `deletes ${one ? 'the database' : 'the databases'} ${listNames(databaseNames)} there. Switch the environment to Standard `
    + '(Settings, Change protection) and wait for that change to apply first.';
}

/** The preview line for a database whose deletion protection the user confirmed Soldeck turns off. */
export function confirmedProtectionLine(name: string): string {
  return `Database ${name} has deletion protection on. You confirmed that Soldeck turns it off just before it deletes ${name}.`;
}

/** The data of the databases a teardown deletes, in words that agree with how many there are. */
export function teardownDatabaseWords(databaseNames: readonly string[]) {
  const one = databaseNames.length === 1;
  return { names: listNames(databaseNames), their: one ? 'its' : 'their', Their: one ? 'Its' : 'Their' };
}
