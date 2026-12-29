'use client';

import { useEffect, useState, type ReactNode } from 'react';
import type { DatabaseBackupRecord, LiveDatabaseBackup, LogicalDatabase } from '@soldeck/core';
import type { AdminMutationRecord, DatabaseReplicaList } from '../../../../../packages/core/src/database-admin';
import { DATABASE_BACKUPS_TAB, DATABASE_CONNECTIONS_TAB } from '@/components/resource-detail/detail-tabs';
import { useProjectAccess } from '@/components/project-access';
import { errorMessage, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import {
  classifyAdminMutationResult, describeAdminMutation, managedSecretsForEnvironment, resolvedDatabaseEngine, type DatabaseTabId,
} from './database-manage-model';
import type { WorkspaceResource } from './model';
import { InlineAlert } from './primitives';
import { WorkerWaitNoteWhenStopped } from '../worker-status';
import { useWorkspace } from './workspace-context';
import {
  type InstanceDetails, type QueueOperation, useDatabaseRead, type ReportAdminResult, ReadState,
} from './database-panel-parts';
import { type DatabaseUser, Users } from './database-users';
import { AdminMutationBanner } from './database-admin-mutation-banner';
import { Connect } from './database-connect';
import { Replicas } from './database-replicas';
import { LogicalDatabases } from './database-logical-databases';
import { Transfer } from './database-transfer';
import { Backups } from './database-backups';
import { Migrations } from './database-migrations';
import { ACTIVE_OPERATION_STATES } from '@/lib/active-states';
export type { InstanceDetails, QueueOperation } from './database-panel-parts';
export { databaseInstanceFacts } from './database-instance-model';
export { DatabaseInstanceOverview } from './database-instance-overview';
export { AdminMutationBanner } from './database-admin-mutation-banner';

// The tab list lives in the plain model module so pages can read it at module evaluation time
// without depending on this client module's evaluation order.
export { DATABASE_TABS, type DatabaseTabId } from './database-manage-model';

type ReadResult<T> = { data: T | null; error: string } | null;

export interface DatabaseManageState {
  /** Cloud SQL Admin API read of the instance. */
  details: ReadResult<InstanceDetails>;
  /** True while this page submits, an Operation or admin mutation runs, or a structural change touches the resource. */
  busy: boolean;
  queue: QueueOperation;
  /** Re-reads every Cloud SQL panel. */
  reload: () => void;
  /** Clears the last request error, for example when the visitor switches tabs. */
  clearError: () => void;
  /** In-progress note, admin mutation recovery banner, and the last request error. */
  notices: ReactNode;
  /** Content of each kind-specific tab. */
  panels: Record<DatabaseTabId, ReactNode>;
}

/**
 * State and panels of the database page (formerly the Manage sheet). Each panel loads lazily: a
 * tab's Cloud SQL read starts only while `tab` is that tab. Every operation goes through `queue`
 * (day-2 Operation) or `mutate` (admin mutation) with the same gates as before.
 */
/** Changing a database (users, logical databases, replicas, transfers) needs this permission. */
export const DATABASE_CHANGE_PERMISSION = 'cloudsql.instances.update';

export function useDatabaseManage(resource: WorkspaceResource, tab: string): DatabaseManageState {
  const { environment, protectedEnvironment, changes, refresh, resources, operations, runOperation, notify, openActivity, reportDatabaseState } = useWorkspace();
  const [reload, setReload] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [reconcilingId, setReconcilingId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const changeReason = useProjectAccess().gate(DATABASE_CHANGE_PERMISSION);
  const root = `/api/databases/${encodeURIComponent(resource.id)}`;
  const endpoint = (path: string) => `${root}/${path}?ownership=${resource.origin}`;
  const operationsForInstance = operations.filter(operation => operation.resourceId === resource.id);
  const activeOperation = operationsForInstance.some(operation => ACTIVE_OPERATION_STATES.has(operation.status));
  const revision = `${reload}/${resource.updatedAt}/${operationsForInstance[0]?.id ?? ''}/${operationsForInstance[0]?.status ?? ''}`;
  const details = useDatabaseRead<InstanceDetails>(endpoint('details'), revision);
  const mutations = useDatabaseRead<{ mutations: AdminMutationRecord[] }>(`${root}/mutations`, revision);
  const mutationList = mutations?.data?.mutations ?? [];
  const activeAdminMutation = mutationList.some(item => item.status === 'running');
  const active = activeOperation || activeAdminMutation;
  const busy = submitting || active || resource.busy;
  const instanceTransitioning = Boolean(details?.data && details.data.state !== 'RUNNABLE');

  useEffect(() => {
    const data = details?.data;
    if (data?.state) {
      reportDatabaseState(resource.id, { state: data.state, activationPolicy: data.activationPolicy, diskSizeGb: data.diskSizeGb });
    }
  }, [details?.data, reportDatabaseState, resource.id]);

  useEffect(() => {
    if (!active && !instanceTransitioning) return;
    const intervalMs = activeAdminMutation ? 3_000 : 10_000;
    const timer = setInterval(() => setReload(current => current + 1), intervalMs);
    return () => clearInterval(timer);
  }, [active, activeAdminMutation, instanceTransitioning]);

  // Each group tab reads only what its sections show, and only while it is open.
  const onConnections = tab === DATABASE_CONNECTIONS_TAB;
  const onBackups = tab === DATABASE_BACKUPS_TAB;
  const databases = useDatabaseRead<{ databases: LogicalDatabase[] }>(onConnections || onBackups ? endpoint('logical-databases') : null, revision);
  const users = useDatabaseRead<{ users: DatabaseUser[] }>(onConnections ? endpoint('users') : null, revision);
  const replicas = useDatabaseRead<DatabaseReplicaList>(onConnections ? `${root}/replicas` : null, revision);
  const backups = useDatabaseRead<{
    backups: DatabaseBackupRecord[];
    liveBackups?: LiveDatabaseBackup[];
    liveBackupsError?: string;
  }>(onBackups ? endpoint('backups') : null, revision);
  const retry = () => setReload(current => current + 1);
  const protectionTier: 'standard' | 'protected' | null = details?.data
    ? details.data.protectionTier
    : resource.origin === 'managed'
      ? (protectedEnvironment ? 'protected' : 'standard')
      : null;
  const actualEnvironmentName = details?.data?.environmentName
    ?? (resource.origin === 'managed' ? environment.name : undefined);
  const protectedEnvironmentName = protectionTier === 'protected' ? actualEnvironmentName : undefined;
  const environmentSecrets = managedSecretsForEnvironment(
    resources,
    resource.origin === 'managed' ? (resource.managed?.environmentId ?? environment.id) : null,
  );
  const engine = resolvedDatabaseEngine(details?.data, resource);

  const reportAdminResult: ReportAdminResult = result => {
    const feedback = classifyAdminMutationResult(result);
    notify({
      tone: feedback.tone === 'warning' ? 'danger' : feedback.tone,
      title: feedback.title,
      description: feedback.description,
    });
  };

  async function reconcileMutation(mutationId: string, body: Record<string, unknown> = {}) {
    setReconcilingId(mutationId);
    setError('');
    try {
      const updated = await sendWithOverrides<AdminMutationRecord>(
        `${root}/mutations/${encodeURIComponent(mutationId)}/reconcile`,
        body,
      );
      const display = describeAdminMutation(updated);
      notify({
        tone: display.needsRecovery ? 'danger' : display.pending ? 'info' : 'success',
        title: `${display.title}: ${display.stageLabel}`,
        description: display.recoveryNote ?? display.rolloutNote ?? 'Soldeck checked this change again.',
      });
      setReload(current => current + 1);
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setError(errorMessage(failure, 'Soldeck could not check this change again.'));
    } finally {
      setReconcilingId(null);
    }
  }

  async function mutate(action: () => Promise<void>) {
    if (busy) return false;
    setSubmitting(true);
    setError('');
    try {
      await action();
      setReload(current => current + 1);
      return true;
    } catch (failure) {
      // "Are you sure?" answered with Cancel: nothing was sent, nothing to say.
      if (isOverrideCancelled(failure)) return false;
      setError(errorMessage(failure, 'The request could not be completed.'));
      setReload(current => current + 1);
      return false;
    } finally {
      setSubmitting(false);
    }
  }

  const queue: QueueOperation = (operationType, fields) => mutate(async () => {
    const operation = await runOperation({
      operationType, ownership: resource.origin, resourceId: resource.id, ...fields,
    });
    if (operation.status === 'awaiting_confirmation') {
      // The typed confirmation lives on the live activity item; the page shows it focused.
      openActivity({ itemId: `operation:${operation.id}` });
    } else if (operation.status === 'queued' || operation.status === 'running') {
      notify({ tone: 'info', title: 'Operation started', description: 'Follow its progress in workspace activity.' });
    }
  });

  const notices = (active || error || mutationList.length > 0) ? <>
    {active && <p role="status" className="text-xs text-muted-foreground">A change to this database is in progress. Other changes are paused until it finishes.</p>}
    <WorkerWaitNoteWhenStopped inProgress={active} />
    <AdminMutationBanner
      mutations={mutationList}
      reconcilingId={reconcilingId}
      onReconcile={(id, body) => void reconcileMutation(id, body)}
      projectId={details?.data?.projectId}
      instanceName={details?.data?.connectionName?.split(':').at(-1) ?? resource.name}
      environmentName={actualEnvironmentName}
      protectionTier={protectionTier}
      structuralChanges={changes}
      onRefreshWorkspace={async () => {
        await refresh();
        setReload(current => current + 1);
      }}
    />
    {error && <InlineAlert>{error}</InlineAlert>}
  </> : null;

  const panels: Record<DatabaseTabId, ReactNode> = {
    connect: <ReadState result={details} onRetry={retry} what="connection details">{data => <Connect details={data} />}</ReadState>,
    replicas: onConnections && <ReadState result={replicas} onRetry={retry} what="read replicas">
      {data => <Replicas resource={resource} details={details?.data ?? null} data={data} queue={queue} busy={busy} />}
    </ReadState>,
    databases: <ReadState result={databases} onRetry={retry} what="logical databases">
      {data => <LogicalDatabases url={endpoint('logical-databases')} data={data.databases} engine={engine} environmentName={protectedEnvironmentName} busy={busy} mutate={mutate} reportAdminResult={reportAdminResult} />}
    </ReadState>,
    users: onConnections && <ReadState result={users} onRetry={retry} what="database users">
      {data => <Users url={endpoint('users')} data={data.users} engine={engine} environmentName={actualEnvironmentName} protectionTier={protectionTier} isManaged={resource.origin === 'managed'} busy={busy} mutate={mutate} reportAdminResult={reportAdminResult}
        secrets={environmentSecrets} iamAuthEnabled={details?.data?.iamAuthEnabled} />}
    </ReadState>,
    transfer: <Transfer details={details?.data ?? null} engine={engine} queue={queue} busy={busy}
      databases={databases?.data?.databases ?? []} buckets={resources.filter(item => item.kind === 'bucket' && item.provisioned)} />,
    backups: <ReadState result={backups} onRetry={retry} what="backups">
      {data => <Backups data={data.backups} liveBackups={data.liveBackups ?? []} liveBackupsError={data.liveBackupsError} sourceProjectId={details?.data?.projectId} details={details?.data ?? null} resource={resource} queue={queue} busy={busy} />}
    </ReadState>,
    migrations: <Migrations resource={resource} busy={busy} />,
  };

  // Without cloudsql.instances.update the account can read every section but change nothing: the
  // whole section is disabled natively and says why. Unknown access blocks nothing.
  if (changeReason) {
    for (const id of Object.keys(panels) as DatabaseTabId[]) {
      if (id === 'connect' || !panels[id]) continue;
      panels[id] = <fieldset disabled className="m-0 grid min-w-0 gap-3 border-0 p-0" data-access-gated>
        <p role="note" className="text-xs text-muted-foreground">{changeReason}</p>
        {panels[id]}
      </fieldset>;
    }
  }

  return {
    details,
    busy,
    queue,
    reload: retry,
    clearError: () => setError(''),
    notices,
    panels,
  };
}
