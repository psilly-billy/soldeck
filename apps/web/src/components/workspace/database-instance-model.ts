import type { ObservedDatabaseOverview } from '@soldeck/core';
import { databaseVersionLabel } from '../../../../../packages/core/src/database-engines';
import { parseTimestamp } from '@/lib/time';
import { humanizeStatus } from './model';
import type { InstanceDetails } from './database-panel-parts';

function engineLabel(version: string | undefined): string | undefined {
  return version ? databaseVersionLabel(version) : undefined;
}

function availabilityLabel(type: string | undefined): string | undefined {
  return type === 'REGIONAL' ? 'Regional HA' : type === 'ZONAL' ? 'Zonal' : type;
}

export function formatOpType(type: string): string {
  switch (type.toUpperCase()) {
    case 'CREATE': return 'Create instance';
    case 'UPDATE': return 'Update settings / power';
    case 'RESTART': return 'Restart instance';
    case 'BACKUP_VOLUME': return 'Backup';
    case 'RESTORE_VOLUME': return 'Restore backup';
    case 'EXPORT': return 'Export to GCS';
    case 'IMPORT': return 'Import from GCS';
    case 'CREATE_CLONE': return 'Clone instance';
    case 'FAILOVER': return 'HA failover';
    default: return humanizeStatus(type);
  }
}

export function formatDuration(startedAt: string, endedAt?: string): string | null {
  if (!endedAt) return null;
  const start = parseTimestamp(startedAt)?.getTime();
  const end = parseTimestamp(endedAt)?.getTime();
  if (!start || !end || end < start) return null;
  const secs = Math.round((end - start) / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

/**
 * Instance facts, shown once on the Overview. The Cloud SQL Admin API read (`details`) wins; the
 * observation read (`observed`) fills in what only it reports (backup window, deletion protection)
 * and stands in while `details` is loading or failed.
 */
export function databaseInstanceFacts(
  details: InstanceDetails | null,
  observed: ObservedDatabaseOverview | undefined,
): Array<[string, string]> {
  const diskSizeGb = details ? (details.diskSizeGb > 0 ? details.diskSizeGb : undefined) : observed?.diskSizeGb;
  const diskAutoresize = details ? details.diskAutoresize : observed?.diskAutoresize;
  const diskAutoresizeLimitGb = details ? details.diskAutoresizeLimitGb : observed?.diskAutoresizeLimitGb;
  const backupEnabled = details ? details.backupEnabled : observed?.backupEnabled;
  const backupRetentionCount = details ? details.backupRetentionCount : observed?.backupRetentionCount;
  const databaseFlags = details ? details.databaseFlags : observed?.databaseFlags;
  const pointInTimeRecovery = details ? details.pointInTimeRecovery : observed?.pointInTimeRecovery;
  const iamAuthEnabled = details ? details.iamAuthEnabled : observed?.iamAuthEnabled;
  const privateIp = details ? details.privateIp : observed?.privateIp;
  const publicIp = details ? details.publicIp : observed?.publicIp;
  const connectionName = details?.connectionName || observed?.connectionName;
  const info: Array<[string, string | undefined]> = [
    ['Version', engineLabel(details?.databaseVersion ?? observed?.databaseVersion)],
    ['Machine size', details?.tier ?? observed?.tier],
    ['Availability', availabilityLabel(details?.availabilityType ?? observed?.availabilityType)],
    ['Zone', details?.gceZone ?? observed?.gceZone ?? undefined],
    ['Storage', diskSizeGb !== undefined
      ? `${diskSizeGb} GB${diskAutoresize === true ? ' · automatic growth' : diskAutoresize === false ? ' · fixed' : ''}`
      : undefined],
    ['Storage growth limit', diskAutoresize && diskAutoresizeLimitGb !== undefined
      ? diskAutoresizeLimitGb === 0 ? 'No limit' : `${diskAutoresizeLimitGb} GB` : undefined],
    ['Private IP', privateIp ?? 'None'],
    ['Public IP', publicIp ?? 'Disabled'],
    ['Connection name', connectionName || undefined],
    ['Automated backups', backupEnabled === undefined
      ? undefined
      : backupEnabled
        ? `Enabled${observed?.backupStartTime ? ` (${observed.backupStartTime} UTC)` : ''}`
        : 'Disabled'],
    ['Retained backups', backupEnabled && backupRetentionCount !== undefined ? String(backupRetentionCount) : undefined],
    ['Point-in-time recovery', pointInTimeRecovery === undefined ? undefined : pointInTimeRecovery ? 'Enabled' : 'Disabled'],
    ['Role', details
      ? details.instanceType === 'READ_REPLICA_INSTANCE' ? `Read replica (primary: ${details.masterInstanceName ?? 'unknown'})` : 'Primary'
      : undefined],
    ['Read replicas', details?.replicaNames && details.replicaNames.length > 0 ? details.replicaNames.join(', ') : undefined],
    ['IAM authentication', iamAuthEnabled === undefined ? undefined : iamAuthEnabled ? 'Enabled' : 'Disabled'],
    ['Deletion protection', observed?.deletionProtection === undefined ? undefined : observed.deletionProtection ? 'Enabled' : 'Disabled'],
    ['Database flags', databaseFlags?.length ? databaseFlags.map(flag => `${flag.name}=${flag.value}`).join(', ') : undefined],
  ];
  return info.filter((entry): entry is [string, string] => Boolean(entry[1]));
}
