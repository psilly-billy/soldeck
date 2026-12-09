import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { ActorContext } from '../../core/src/actor';
import { isUuid } from '../../core/src/applications';
import {
  RETAINED_BACKUP_ID, RetainedBackupError, parseRetainedBackupDeleteRequest, retainedBackupRestoreCommand,
  type RetainedDatabaseBackup, type RetainedDatabaseBackupPort,
} from '../../core/src/database-deletion';
import { requireOverrides, splitConfirmOverrides } from '../../core/src/overrides';
import { refuseHidden } from './project-reach';

export interface DeletedDatabaseBackups {
  cloudTargetId: string;
  projectId: string;
  backups: (RetainedDatabaseBackup & { restoreCommand: string })[];
}

/**
 * "Backups of deleted databases" for one project: final backups Soldeck asked for when it deleted
 * a Cloud SQL instance, and any other backup Cloud SQL kept after its instance was deleted.
 * Deleting one needs the typed instance name to match; Google decides whether the signed-in account
 * may. A backup whose instance still exists is deleted only after an "Are you sure?" (`in_use`).
 * Restoring is done with gcloud.
 */
export function retainedDatabaseBackups(pool: Pool, actor: ActorContext, port: RetainedDatabaseBackupPort) {
  async function target(cloudTargetId: string) {
    const missing = () => new RetainedBackupError('not_found', 404, 'Project was not found.');
    if (!isUuid(cloudTargetId)) throw missing();
    // A project the account cannot reach is answered like one that does not exist.
    await refuseHidden(pool, actor, cloudTargetId, missing);
    const { rows: [row] } = await pool.query<{ projectId: string; disconnected: boolean }>(
      `SELECT project_id AS "projectId", disconnected_at IS NOT NULL AS disconnected FROM cloud_targets
       WHERE organization_id = $1 AND id = $2`, [actor.organizationId, cloudTargetId]);
    if (!row) throw missing();
    if (row.disconnected) throw new RetainedBackupError('target_disconnected', 409, 'Connect the project first.');
    return row;
  }

  async function audit(cloudTargetId: string, action: string, outcome: string, details: object) {
    await pool.query(`INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
      VALUES ($1, $2, $3, $4, $5, $6)`, [actor.organizationId, cloudTargetId, actor.actor, action, outcome, details]);
  }

  return {
    async list(cloudTargetId: string): Promise<DeletedDatabaseBackups> {
      const { projectId } = await target(cloudTargetId);
      const backups = await port.listDeletedInstanceBackups(projectId);
      return {
        cloudTargetId, projectId,
        backups: backups.map(backup => ({ ...backup, restoreCommand: retainedBackupRestoreCommand(projectId, backup.name) })),
      };
    },

    async delete(cloudTargetId: string, backupId: string, raw: unknown) {
      const { body: input, confirmed } = splitConfirmOverrides(raw);
      if (!RETAINED_BACKUP_ID.test(backupId)) throw new RetainedBackupError('not_found', 404, 'Cloud SQL has no such backup.');
      const { projectId } = await target(cloudTargetId);
      const backup = await port.getBackup(projectId, backupId);
      if (!backup) throw new RetainedBackupError('not_found', 404, 'Cloud SQL has no such backup. It may have expired or been deleted already.');
      parseRetainedBackupDeleteRequest(input, backup.instanceName);
      const acceptedOverrides = requireOverrides(confirmed, [!backup.instanceDeletedAt && {
        code: 'in_use',
        message: `The database ${backup.instanceName} still exists. This deletes one of its backups for good.`,
      }]).map(warning => warning.code);
      const correlationId = randomUUID();
      const details = {
        correlationId, projectId, backupId, backupName: backup.name, instanceName: backup.instanceName, backupType: backup.type,
        ...(acceptedOverrides.length ? { acceptedOverrides } : {}),
      };
      await audit(cloudTargetId, 'retained_backup_delete_requested', 'requested', details);
      try {
        const { operation } = await port.deleteBackup(projectId, backupId);
        await audit(cloudTargetId, 'retained_backup_delete', 'succeeded', { ...details, operation });
        return { deleted: true, backupId, instanceName: backup.instanceName };
      } catch (error) {
        await audit(cloudTargetId, 'retained_backup_delete', 'failed', {
          ...details, error: error instanceof Error ? error.message : 'unknown',
        });
        // Google's own refusal (403) reaches the user as is (`gcp_permission_denied`).
        if (error instanceof RetainedBackupError || (error as { status?: unknown } | null)?.status === 403) throw error;
        throw new RetainedBackupError('provider_error', 502, 'Google Cloud did not delete the backup. Try again.');
      }
    },
  };
}
