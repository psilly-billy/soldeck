/**
 * Backups that outlive their Cloud SQL instance (final backups, and retained automated or
 * on-demand backups), read and deleted through the project-level Cloud SQL Backups API:
 * `GET/DELETE https://sqladmin.googleapis.com/v1/projects/{project}/backups[/{id}]`.
 *
 * Permissions: cloudsql.backupRuns.list / get / delete (all part of roles/cloudsql.admin), held by
 * the signed-in Google account or Google refuses with its own reason.
 */
import {
  RETAINED_BACKUP_ID, RetainedBackupError,
  type RetainedDatabaseBackup, type RetainedDatabaseBackupPort,
} from '../../core/src/database-deletion';
import { GcpApiError } from './gcp-api-error';
import { GcpUserTokenProvider } from './gcp-token-provider';

const API = 'https://sqladmin.googleapis.com/v1/projects/';

interface BackupResource {
  name?: string;
  instance?: string;
  type?: string;
  state?: string;
  expiryTime?: string;
  instanceDeletionTime?: string;
  maxChargeableBytes?: string;
  description?: string;
  databaseVersion?: string;
  location?: string;
  backupInterval?: { startTime?: string; endTime?: string };
}

export function toRetainedBackup(resource: BackupResource): RetainedDatabaseBackup | null {
  const name = resource.name ?? '';
  const id = name.split('/').pop() ?? '';
  if (!/^projects\/[^/]+\/backups\/[^/]+$/.test(name) || !RETAINED_BACKUP_ID.test(id) || !resource.instance) return null;
  const bytes = resource.maxChargeableBytes !== undefined ? Number(resource.maxChargeableBytes) : NaN;
  return {
    id, name, instanceName: resource.instance,
    type: resource.type ?? 'UNKNOWN',
    state: resource.state ?? 'UNKNOWN',
    takenAt: resource.backupInterval?.startTime ?? null,
    expiresAt: resource.expiryTime ?? null,
    instanceDeletedAt: resource.instanceDeletionTime ?? null,
    sizeBytes: Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null,
    description: resource.description ?? null,
    databaseVersion: resource.databaseVersion ?? null,
    location: resource.location ?? null,
  };
}

function providerError(error: unknown): never {
  if (error instanceof GcpApiError && error.status === 403) {
    // Google's reason in plain words (packages/gcp/src/gcp-denied.ts), shown as is.
    throw new RetainedBackupError('permission_denied', 403, error.message);
  }
  if (error instanceof GcpApiError && error.status === 404) {
    throw new RetainedBackupError('not_found', 404, 'Cloud SQL has no such backup.');
  }
  throw new RetainedBackupError('provider_error', 502, 'Google Cloud did not answer the request about Cloud SQL backups. Try again.');
}

export class GcpRetainedDatabaseBackupAdapter implements RetainedDatabaseBackupPort {
  constructor(private readonly tokens: Pick<GcpUserTokenProvider, 'requestJson'> = new GcpUserTokenProvider()) {}

  async listDeletedInstanceBackups(projectId: string): Promise<RetainedDatabaseBackup[]> {
    const backups: RetainedDatabaseBackup[] = [];
    const seen = new Set<string>();
    const url = new URL(`${API}${encodeURIComponent(projectId)}/backups`);
    url.searchParams.set('pageSize', '500');
    for (let page = 0; page < 20; page += 1) {
      let response: { backups?: BackupResource[]; nextPageToken?: string };
      try {
        response = await this.tokens.requestJson(projectId, url.toString());
      } catch (error) {
        providerError(error);
      }
      for (const resource of response.backups ?? []) {
        const backup = toRetainedBackup(resource);
        if (backup?.instanceDeletedAt) backups.push(backup);
      }
      if (!response.nextPageToken || seen.has(response.nextPageToken)) break;
      seen.add(response.nextPageToken);
      url.searchParams.set('pageToken', response.nextPageToken);
    }
    return backups.sort((a, b) => (b.instanceDeletedAt ?? '').localeCompare(a.instanceDeletedAt ?? '') || a.id.localeCompare(b.id));
  }

  async getBackup(projectId: string, backupId: string): Promise<RetainedDatabaseBackup | null> {
    if (!RETAINED_BACKUP_ID.test(backupId)) return null;
    try {
      return toRetainedBackup(await this.tokens.requestJson<BackupResource>(projectId,
        `${API}${encodeURIComponent(projectId)}/backups/${encodeURIComponent(backupId)}`));
    } catch (error) {
      if (error instanceof GcpApiError && error.status === 404) return null;
      providerError(error);
    }
  }

  async deleteBackup(projectId: string, backupId: string): Promise<{ operation: string | null }> {
    try {
      const operation = await this.tokens.requestJson<{ name?: string }>(projectId,
        `${API}${encodeURIComponent(projectId)}/backups/${encodeURIComponent(backupId)}`, { method: 'DELETE' });
      return { operation: operation?.name ?? null };
    } catch (error) {
      providerError(error);
    }
  }
}
