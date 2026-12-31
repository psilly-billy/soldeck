import type { OperationRecord } from '@soldeck/core';
import {
  statusFromBucket,
  statusFromExternalResource,
  statusFromSecretPresence,
  statusFromStructuralResource,
  type ResourceStatus,
} from '@/lib/status';
import { databaseDisplayStatus } from '@/components/databases/database-status';
import { secretNeedsValue, type WorkspaceResource } from './model';
import type { LiveDatabaseState } from './workspace-context';

export * from '@/lib/status';

/**
 * The one canonical status shown for a resource wherever it is listed (Resources rows, Map list &
 * diagram, detail headers, Overview KPIs, and Cost & Billing audit lists).
 *
 * - Databases follow active lifecycle Operations, live Cloud SQL state, then structural/external status.
 * - A Managed Secret without a value reports `Needs value`.
 * - Everything else maps from its structural or discovered status through the shared status vocabulary.
 */
export function resourceDisplayStatus(
  resource: WorkspaceResource,
  operations: readonly OperationRecord[] = [],
  liveDatabaseStates: Readonly<Record<string, LiveDatabaseState>> = {},
): ResourceStatus {
  if (resource.kind === 'database') {
    return databaseDisplayStatus(resource, operations, liveDatabaseStates);
  }
  if (resource.kind === 'secret' && resource.provisioned && !resource.busy && resource.status === 'healthy' && secretNeedsValue(resource)) {
    return statusFromSecretPresence({ hasValue: false, provisioned: true });
  }
  if (resource.statusInfo) {
    return resource.statusInfo;
  }
  if (resource.busy) {
    // A topic or alert has no status of an existing resource to fall back on: Soldeck lists only ones it created.
    return resource.kind === 'topic' || resource.kind === 'alert'
      ? statusFromStructuralResource({ status: resource.statusLabel || 'updating', provisioned: resource.provisioned })
      : statusFromExternalResource({ resourceType: resource.kind, status: resource.statusLabel || 'updating' });
  }
  if (resource.kind === 'bucket') {
    return statusFromBucket({ status: resource.status, provisioned: resource.provisioned });
  }
  return resource.origin === 'managed' || resource.kind === 'topic' || resource.kind === 'alert'
    ? statusFromStructuralResource({ status: resource.status, provisioned: resource.provisioned })
    : statusFromExternalResource({ resourceType: resource.kind, status: resource.status });
}
