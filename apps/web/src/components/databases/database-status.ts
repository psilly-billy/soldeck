import type { OperationRecord } from '@soldeck/core';
import {
  statusFromCloudSqlState, statusFromExternalResource, statusFromStructuralResource, type ResourceStatus,
} from '@/lib/status';
import type { WorkspaceResource } from '@/components/workspace/model';
import type { LiveDatabaseState } from '@/components/workspace/workspace-context';

const ACTIVE_OPERATION = new Set<string>(['awaiting_confirmation', 'queued', 'running']);
const LIFECYCLE_OPERATIONS = new Set<string>(['db_start', 'db_stop', 'db_restart', 'db_failover']);

/**
 * Canonical status of a Database: a lifecycle Operation in flight wins, then the live Cloud SQL
 * state (Healthy / Stopped / Updating / Needs attention / Failed), then discovery metadata, then
 * structural status. Uses the single shared status vocabulary.
 */
export function databaseDisplayStatus(
  resource: WorkspaceResource,
  operations: readonly OperationRecord[],
  liveDatabaseStates: Readonly<Record<string, LiveDatabaseState>>,
): ResourceStatus {
  if (resource.kind === 'database' && resource.provisioned && !resource.busy) {
    const activeLifecycle = operations.find(operation =>
      operation.resourceId === resource.id &&
      ACTIVE_OPERATION.has(operation.status) &&
      LIFECYCLE_OPERATIONS.has(operation.operationType),
    );
    if (activeLifecycle) {
      return statusFromCloudSqlState({ activeOperation: activeLifecycle, provisioned: true });
    }
    const liveDb = liveDatabaseStates[resource.id];
    if (liveDb) {
      return statusFromCloudSqlState({
        state: liveDb.state,
        activationPolicy: liveDb.activationPolicy,
        provisioned: true,
      });
    }
    const metaPolicy = typeof resource.external?.metadata?.activationPolicy === 'string'
      ? resource.external.metadata.activationPolicy
      : undefined;
    if (metaPolicy) {
      return statusFromCloudSqlState({
        state: resource.status,
        activationPolicy: metaPolicy,
        provisioned: true,
      });
    }
  }
  if (resource.statusInfo) return resource.statusInfo;
  if (resource.busy) {
    return statusFromExternalResource({ resourceType: 'database', status: resource.statusLabel || 'updating' });
  }
  return resource.origin === 'managed'
    ? statusFromStructuralResource({ status: resource.status, provisioned: resource.provisioned })
    : statusFromExternalResource({ resourceType: 'database', status: resource.status });
}
