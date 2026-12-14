/** The fake adapters of ../database-deletion.ts, for the fake cloud (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. Only the files in FAKE_OR_REAL_CHOOSERS (eslint.config.mjs) may import them. */
import type { RetainedDatabaseBackup, RetainedDatabaseBackupPort } from '../database-deletion';

/** In-memory adapter for tests and SOLDECK_USE_FAKE_CLOUD. */
export class FakeRetainedDatabaseBackupAdapter implements RetainedDatabaseBackupPort {
  readonly backups = new Map<string, RetainedDatabaseBackup[]>();
  readonly deleted: { projectId: string; backupId: string }[] = [];

  async listDeletedInstanceBackups(projectId: string) {
    return (this.backups.get(projectId) ?? []).filter(backup => backup.instanceDeletedAt !== null).map(backup => ({ ...backup }));
  }

  async getBackup(projectId: string, backupId: string) {
    const found = (this.backups.get(projectId) ?? []).find(backup => backup.id === backupId);
    return found ? { ...found } : null;
  }

  async deleteBackup(projectId: string, backupId: string) {
    this.deleted.push({ projectId, backupId });
    this.backups.set(projectId, (this.backups.get(projectId) ?? []).filter(backup => backup.id !== backupId));
    return { operation: null };
  }
}
