'use client';

import { useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';
import Link from 'next/link';
import { Copy } from 'lucide-react';
import {
  iamUserGrantSql,
  type Application,
  type CloudTarget,
  type DatabaseBackupRecord,
  type DatabaseDetails,
  type DatabaseTarget,
  type Environment,
  type LiveDatabaseBackup,
  type LogicalDatabase,
  type ManagedResource,
  type ObservedDatabaseOverview,
  type OperationType,
  type StructuralChange,
  defaultDiskGrowthLimitGb,
} from '@soldeck/core';
import {
  ADMIN_RECOVERY_CODES,
  LOGICAL_DATABASE_CHARSETS,
  type AdminMutationRecord,
  type AdminMutationResult,
  type DatabaseReplicaList,
  type SecretRollout,
} from '../../../../../packages/core/src/database-admin';
import { BackupConfirmDialog, backupStoppedReason } from '@/components/databases/backup-confirm';
import { Sensitive, SensitiveServiceAccount } from '@/components/sensitive';
import { DetailErrorState, DetailLoadingState } from '@/components/resource-detail/detail-states';
import { DATABASE_BACKUPS_TAB, DATABASE_CONNECTIONS_TAB } from '@/components/resource-detail/detail-tabs';
import { RelativeTime } from '@/components/relative-time';
import { Button } from '@/components/ui/button';
import { useProjectAccess } from '@/components/project-access';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { errorMessage, fetchJson, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import { parseTimestamp } from '@/lib/time';
import { resourceDetailHref } from '@/lib/workspace-urls';
import {
  buildCloneRequestPayload,
  buildRestoreRequestPayload,
  buildBackupDeleteRequestPayload,
  backupDeleteConfirmationMatches,
  isDeletableBackup,
  classifyAdminMutationResult,
  describeAdminMutation,
  describeRecoveryWindow,
  describeSecretRollout,
  backupDisplayName,
  formatBackupTypeLabel,
  formatRestoreConfirmationSummary,
  managedSecretsForEnvironment,
  mergeDatabaseBackups,
  userRequiresConfirmation,
  type BackupDisplayItem,
  type CloneMode,
  type DatabaseTabId,
} from './database-manage-model';
import { humanizeStatus, toneForStatus, type WorkspaceResource } from './model';
import { Field, InlineAlert, StatusBadge, StatusPill } from './primitives';
import { statusFromCloudSqlState, statusFromStructuralResource } from './resource-status';
import { specList } from './resource-list';
import { StructuralRecoveryControls } from './structural-recovery-controls';
import { BoundWorkloadsFact } from './bound-workloads';
import { useWorkspace } from './workspace-context';

export type InstanceDetails = DatabaseDetails & Pick<DatabaseTarget, 'projectId' | 'environmentName' | 'protectionTier'>;
interface DatabaseUser { name: string; type: string; host?: string }

export type QueueOperation = (operationType: OperationType, fields?: Record<string, unknown>) => Promise<boolean>;
type Mutate = (action: () => Promise<void>) => Promise<boolean>;
type ReportAdminResult = (result: AdminMutationResult) => void;
const instanceNamePattern = '[a-z]([a-z0-9\\-]{0,61}[a-z0-9])?';
const userTypes = [
  ['BUILT_IN', 'Built-in'],
  ['CLOUD_IAM_USER', 'IAM user'],
  ['CLOUD_IAM_SERVICE_ACCOUNT', 'IAM service account'],
] as const;

function useDatabaseRead<T>(url: string | null, revision: string) {
  const [result, setResult] = useState<{ url: string; data: T | null; error: string } | null>(null);
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    void fetchJson<T>(url, { signal: controller.signal }).then(
      data => { if (!controller.signal.aborted) setResult({ url, data, error: '' }); },
      error => {
        if (!controller.signal.aborted) {
          setResult(previous => ({
            url, data: previous?.url === url ? previous.data : null,
            error: errorMessage(error, 'Cloud SQL data could not be loaded.'),
          }));
        }
      },
    );
    return () => controller.abort();
  }, [url, revision]);
  return result && result.url === url ? result : null;
}

/** One Cloud SQL read: the shared loading line, the shared error state with "Try again", or the content. */
function ReadState<T>({ result, children, onRetry, what = 'Cloud SQL data' }: {
  result: { data: T | null; error: string } | null;
  children: (data: T) => ReactNode;
  onRetry?: () => void;
  /** What the read returns, for the loading and error messages. */
  what?: string;
}) {
  if (!result) return <DetailLoadingState>Loading {what}…</DetailLoadingState>;
  if (!result.data) {
    return <DetailErrorState title={`Could not load ${what}`} cause={result.error || undefined} onRetry={onRetry} />;
  }
  return <>
    {result.error && <InlineAlert tone="warning" title="Could not refresh">{result.error}</InlineAlert>}
    {children(result.data)}
  </>;
}

function Section({ title, children, status }: { title: string; children: ReactNode; status?: ReactNode }) {
  return (
    <section className="grid gap-3 rounded-lg border border-border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold tracking-tight text-foreground">{title}</h3>
        {status}
      </div>
      {children}
    </section>
  );
}

function CopyValue({ label, value, sensitive, serviceAccount }: {
  label: string; value: string; sensitive?: string; serviceAccount?: boolean;
}) {
  const [status, setStatus] = useState('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setStatus('Copied');
    } catch {
      setStatus('Select the text to copy it.');
    }
  }
  return (
    <div className="grid gap-1.5">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <div className="flex items-start gap-2 rounded-md border border-border bg-background p-2">
        <code className="flex-1 whitespace-pre-wrap break-all text-xs">
          {serviceAccount
            ? <SensitiveServiceAccount email={value} className="break-all" />
            : sensitive
              ? <Sensitive value={value} what={sensitive} className="break-all" />
              : value}
        </code>
        <Button type="button" size="icon-sm" variant="ghost" aria-label={`Copy ${label}`} onClick={() => void copy()}><Copy size={14} /></Button>
      </div>
      {status && <span role="status" className="text-xs text-muted-foreground">{status}</span>}
    </div>
  );
}

/** `POSTGRES_16` → `PostgreSQL 16`. */
function engineLabel(version: string | undefined): string | undefined {
  return version ? version.replace(/^POSTGRES_(\d+)$/, 'PostgreSQL $1') : undefined;
}

function availabilityLabel(type: string | undefined): string | undefined {
  return type === 'REGIONAL' ? 'Regional HA' : type === 'ZONAL' ? 'Zonal' : type;
}

function formatOpType(type: string): string {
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

function formatDuration(startedAt: string, endedAt?: string): string | null {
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

/**
 * Instance lifecycle controls. Each one asks for an inline confirmation first: Stop, Restart and
 * Fail over disconnect clients (destructive), and Start resumes billing for the instance.
 */
const instanceActions = [
  {
    type: 'db_start', label: 'Start', destructive: false,
    warning: (name: string) => `Starting ${name} resumes billing for the instance: compute charges resume while it runs.`,
  },
  { type: 'db_stop', label: 'Stop', destructive: true, warning: () => 'Stopping this instance disconnects clients until it starts again.' },
  { type: 'db_restart', label: 'Restart', destructive: true, warning: () => 'Restarting temporarily disconnects clients.' },
  {
    type: 'db_failover', label: 'Fail over', destructive: true,
    warning: () => 'Failover moves the primary to the standby zone and temporarily disconnects clients.',
  },
] as const;

/**
 * The one instance overview of a database: runtime state, facts, the Start / Stop / Restart /
 * Fail over controls, bound workloads, and recent Cloud SQL operations. Lives on the Overview tab
 * of the database page; the Connect tab only explains how to connect.
 */
export function DatabaseInstanceOverview({ resource, details, observed, queue, busy }: {
  resource: WorkspaceResource;
  /** Cloud SQL Admin API read. `null` while it loads or after it failed. */
  details: InstanceDetails | null;
  /** Observation read: backup window, deletion protection, recent operations. */
  observed?: ObservedDatabaseOverview;
  queue: QueueOperation;
  busy: boolean;
}) {
  const [pending, setPending] = useState<typeof instanceActions[number] | null>(null);
  const state = details?.state ?? observed?.state;
  const activationPolicy = details?.activationPolicy ?? observed?.activationPolicy;
  const canChangeState = details?.state === 'RUNNABLE';
  const runnable = state === 'RUNNABLE';
  const stopped = runnable && activationPolicy === 'NEVER';
  const actionDisabled = (type: typeof instanceActions[number]['type']) =>
    !details || busy || !canChangeState || (type === 'db_start' ? !stopped : stopped) ||
    (type === 'db_failover' && details.availabilityType !== 'REGIONAL');
  const info = databaseInstanceFacts(details, observed);
  // Storage that grows on its own with no limit: said here, because Soldeck keeps it until someone sets one.
  const unlimitedGrowth = (details ? details.diskAutoresize : observed?.diskAutoresize) === true
    && (details ? details.diskAutoresizeLimitGb : observed?.diskAutoresizeLimitGb) === 0;
  const bound = specList(resource.managed?.spec?.boundWorkloads);
  const recentOperations = observed?.recentOperations ?? [];
  const activePending = pending && !actionDisabled(pending.type) ? pending : null;
  return <>
    <Section title="Instance" status={
      <div className="flex flex-wrap items-center gap-1.5">
        {details?.readOnly && <StatusPill tone="neutral">Read-only replica</StatusPill>}
        {state && <StatusBadge status={statusFromCloudSqlState({ state, activationPolicy, provisioned: true })} />}
      </div>
    }>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
        {info.map(([label, value]) => {
          const sensitiveWhat = label === 'Private IP' && value !== 'None'
            ? 'private IP address'
            : label === 'Public IP' && value !== 'Disabled'
              ? 'public IP address'
              : label === 'Connection name'
                ? 'connection name'
                : null;
          return (
            <div key={label} className="min-w-0">
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="break-all font-mono text-xs">
                {sensitiveWhat ? <Sensitive value={value} what={sensitiveWhat} className="break-all" /> : value}
              </dd>
            </div>
          );
        })}
      </dl>
      {unlimitedGrowth && (
        <p className="text-xs leading-relaxed text-warning" data-testid="unlimited-storage-growth">
          Storage on this database increases on its own with no limit, and Cloud SQL storage can never be made smaller.
          {resource.managed
            ? ' Soldeck keeps it this way until you set a storage growth limit in the database settings; new databases get a limit by default.'
            : ' Set a storage growth limit in Google Cloud to cap it.'}
        </p>
      )}
      {bound.length > 0 && <BoundWorkloadsFact resource={resource} />}
      {details && (
        <div className="flex flex-wrap gap-2 border-t border-border pt-3">
          {instanceActions.map(action => <Button key={action.type} type="button" size="sm" variant="outline"
            disabled={actionDisabled(action.type)}
            onClick={() => setPending(action)}
          >{action.label}</Button>)}
        </div>
      )}
      {details && !canChangeState && (
        <p className="text-xs leading-relaxed text-muted-foreground">
          Cloud SQL is currently transitioning this instance ({humanizeStatus(details.state)}). Controls re-enable automatically once it is ready.
        </p>
      )}
      {activePending && <div className="grid gap-2">
        <InlineAlert tone={activePending.destructive ? 'warning' : 'info'}>{activePending.warning(resource.name)}</InlineAlert>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant={activePending.destructive ? 'destructive' : 'default'} disabled={busy || actionDisabled(activePending.type)} onClick={async () => {
            if (await queue(activePending.type)) setPending(null);
          }}>{activePending.label} instance</Button>
          <Button size="sm" variant="outline" onClick={() => setPending(null)}>Cancel</Button>
        </div>
      </div>}
    </Section>
    {recentOperations.length > 0 && (
      <Section title="Recent Cloud SQL operations" status={
        <span className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] font-medium leading-none tabular-nums text-muted-foreground">
          {recentOperations.length}
        </span>
      }>
        <ul className="divide-y divide-border">
          {recentOperations.map(op => {
            const duration = formatDuration(op.startedAt, op.endedAt);
            return (
              <li key={op.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-foreground">{formatOpType(op.operationType)}</p>
                  <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[11px] text-muted-foreground">
                    <RelativeTime value={op.startedAt} />
                    {duration && (
                      <>
                        <span aria-hidden="true" className="text-muted-foreground/50">·</span>
                        <span className="font-mono">{duration}</span>
                      </>
                    )}
                  </p>
                </div>
                <StatusPill tone={toneForStatus(op.status === 'done' ? 'succeeded' : op.status)}>
                  {op.status === 'done' ? 'Done' : humanizeStatus(op.status)}
                </StatusPill>
              </li>
            );
          })}
        </ul>
      </Section>
    )}
  </>;
}

/** The Connect tab: how to reach the instance. The instance facts live on the Overview. */
function Connect({ details }: { details: InstanceDetails }) {
  return (
    <Section title="Connection details">
      {details.cloudSqlProxyCommand && <CopyValue label="Cloud SQL Auth Proxy command" value={details.cloudSqlProxyCommand} sensitive="Cloud SQL Auth Proxy command" />}
      {details.connectionName && <CopyValue label="Instance connection name" value={details.connectionName} sensitive="connection name" />}
      {details.connectionUrlTemplate && <CopyValue label="Cloud SQL Auth Proxy URL template" value={details.connectionUrlTemplate} sensitive="connection URL" />}
      {details.directPrivateConnectionUrlTemplate ? (
        <CopyValue label="Direct Private-VPC URL template" value={details.directPrivateConnectionUrlTemplate} sensitive="connection URL" />
      ) : (
        <p className="text-xs leading-relaxed text-muted-foreground">
          Direct Private-VPC URL template is unavailable because no private IP address is currently assigned to this instance.
        </p>
      )}
      <p className="text-xs leading-relaxed text-muted-foreground">
        <code className="font-mono">cloud-sql-proxy --private-ip</code> uses Application Default Credentials and requires network reachability to the instance&apos;s private VPC, such as a connected VPC workload, VPN, or Interconnect.
      </p>
      <p className="text-xs leading-relaxed text-muted-foreground">
        The Direct Private-VPC URL template also requires private-network reachability (for example, from a Cloud Run service or job bound to this database&apos;s VPC).
      </p>
    </Section>
  );
}

function DeletePrompt({ label, environmentName, busy, cancel, remove }: {
  label: string; environmentName?: string; busy: boolean; cancel: () => void; remove: (confirmation: string) => void;
}) {
  const [confirmation, setConfirmation] = useState('');
  return <form className="grid gap-3 rounded-md border border-destructive/25 p-3" onSubmit={event => {
    event.preventDefault();
    if (!environmentName || confirmation === environmentName) remove(confirmation);
  }}>
    <p>Delete <span className="font-mono">{label}</span>? This cannot be undone.</p>
    {environmentName && <Field label={`Type ${environmentName} to confirm`}>
      <Input value={confirmation} onChange={event => setConfirmation(event.target.value)} required autoComplete="off" />
    </Field>}
    <div className="flex gap-2">
      <Button type="submit" size="sm" variant="destructive" disabled={busy || (!!environmentName && confirmation !== environmentName)}>Delete</Button>
      <Button type="button" size="sm" variant="outline" onClick={cancel}>Cancel</Button>
    </div>
  </form>;
}

type RecoveryPanelMode =
  | null
  | 'attach'
  | 'release'
  | 'adopt'
  | 'password'
  | 'confirm_cutover'
  | 'complete_manual';

function MutationRecoveryControls({
  item,
  display,
  projectId,
  environmentName,
  protectionTier,
  reconciling,
  onReconcile,
}: {
  item: AdminMutationRecord;
  display: ReturnType<typeof describeAdminMutation>;
  projectId?: string;
  environmentName?: string;
  protectionTier?: 'standard' | 'protected' | null;
  reconciling: boolean;
  onReconcile: (mutationId: string, body?: Record<string, unknown>) => void;
}) {
  const [mode, setMode] = useState<RecoveryPanelMode>(null);
  const [operationName, setOperationName] = useState('');
  const [auditLogEntryId, setAuditLogEntryId] = useState('');
  const [auditSummary, setAuditSummary] = useState('');
  const [secretVersion, setSecretVersion] = useState('');
  const [password, setPassword] = useState('');
  const [mutationConfirmation, setMutationConfirmation] = useState('');
  const [evidenceRef, setEvidenceRef] = useState('');
  const [explanation, setExplanation] = useState('');
  const [auditCoverageVerified, setAuditCoverageVerified] = useState(false);
  const [executorStoppedVerified, setExecutorStoppedVerified] = useState(false);
  const [confirmation, setConfirmation] = useState('');
  const [verificationNote, setVerificationNote] = useState('');
  const [localError, setLocalError] = useState('');

  const requiresProtectedConfirmation = protectionTier === 'protected';
  const needsAuditForAttach = item.kind === 'rotate_password';


  function submitAttach(event: FormEvent) {
    event.preventDefault();
    const op = operationName.trim();
    const pid = projectId?.trim() ?? '';
    if (!op || !/^[a-zA-Z0-9._-]{1,256}$/.test(op)) {
      setLocalError('Enter a valid Cloud SQL operation name.');
      return;
    }
    if (!pid) {
      setLocalError('Project ID is unavailable for this database.');
      return;
    }
    const logId = auditLogEntryId.trim();
    const summary = auditSummary.trim();
    if (needsAuditForAttach && (!logId || !summary)) {
      setLocalError('Password rotation attachment requires both Audit Log entry ID and summary.');
      return;
    }
    if ((logId && !summary) || (!logId && summary)) {
      setLocalError('Provide both Audit Log entry ID and summary when supplying audit evidence.');
      return;
    }
    setLocalError('');
    onReconcile(item.id, {
      action: 'attach_provider_operation',
      providerOperation: { projectId: pid, operationName: op },
      ...(logId && summary ? { auditEvidence: { logEntryId: logId, summary } } : {}),
    });
  }

  function submitRelease(event: FormEvent) {
    event.preventDefault();
    if (mutationConfirmation.trim() !== item.id) {
      setLocalError(`Type this change's ID (${item.id}) to confirm the release.`);
      return;
    }
    if (!evidenceRef.trim()) {
      setLocalError('Enter an audit or incident evidence reference.');
      return;
    }
    if (explanation.trim().length < 10) {
      setLocalError('Provide an explanation of at least 10 characters.');
      return;
    }
    if (!auditCoverageVerified || !executorStoppedVerified) {
      setLocalError('Confirm both the audit log coverage and that the original Soldeck worker has stopped.');
      return;
    }
    if (requiresProtectedConfirmation && (!environmentName || confirmation !== environmentName)) {
      setLocalError(`Type "${environmentName ?? ''}" to confirm Protected Environment release.`);
      return;
    }
    setLocalError('');
    onReconcile(item.id, {
      action: 'release_unsubmitted',
      mutationConfirmation: mutationConfirmation.trim(),
      evidenceRef: evidenceRef.trim(),
      explanation: explanation.trim(),
      auditCoverageVerified: true,
      executorStoppedVerified: true,
      ...(requiresProtectedConfirmation ? { confirmation } : {}),
    });
  }

  function submitAdopt(event: FormEvent) {
    event.preventDefault();
    const ver = secretVersion.trim();
    if (!/^[1-9][0-9]*$/.test(ver)) {
      setLocalError('Enter a positive numeric Secret Manager version (for example 2).');
      return;
    }
    setLocalError('');
    onReconcile(item.id, { action: 'adopt_destination_version', secretVersion: ver });
  }

  function submitRetryPassword(event: FormEvent) {
    event.preventDefault();
    if (password.length < 8 || password.length > 1024) {
      setLocalError('Enter a password between 8 and 1024 characters.');
      return;
    }
    const submitted = password;
    setPassword('');
    setLocalError('');
    onReconcile(item.id, { action: 'retry_with_password', password: submitted });
  }

  function submitConfirmCutover(event: FormEvent) {
    event.preventDefault();
    if (!item.cutoverPlanDigest) {
      setLocalError('The switch-over preview is missing. Refresh the page and use "Check again" before you approve.');
      return;
    }
    const needsManualPassword = item.cutoverStrategy === 'manual_maintenance' && !item.secretId;
    if (needsManualPassword && (password.length < 8 || password.length > 1024)) {
      setLocalError('Enter the new password (8 to 1024 characters) to do the manual switch-over.');
      return;
    }
    if (requiresProtectedConfirmation && (!environmentName || confirmation !== environmentName)) {
      setLocalError(`Type "${environmentName ?? ''}" to confirm the switch-over in this Protected Environment.`);
      return;
    }
    const submittedPassword = password;
    setPassword('');
    setLocalError('');
    onReconcile(item.id, {
      action: 'confirm_cutover',
      planDigest: item.cutoverPlanDigest,
      ...(needsManualPassword ? { password: submittedPassword } : {}),
      ...(requiresProtectedConfirmation ? { confirmation } : {}),
    });
  }

  function submitCompleteManual(event: FormEvent) {
    event.preventDefault();
    if (verificationNote.trim().length < 8) {
      setLocalError('Provide a verification note of at least 8 characters.');
      return;
    }
    if (requiresProtectedConfirmation && (!environmentName || confirmation !== environmentName)) {
      setLocalError(`Type "${environmentName ?? ''}" to confirm Protected Environment completion.`);
      return;
    }
    setLocalError('');
    onReconcile(item.id, {
      action: 'complete_manual_cutover',
      verificationNote: verificationNote.trim(),
      ...(requiresProtectedConfirmation ? { confirmation } : {}),
    });
  }

  return (
    <div className="grid gap-2">
      {item.cutoverPlanDigest && item.secretVersion && (
        <p className="text-[11px] text-muted-foreground">
          The new password is saved as secret version{' '}
          {item.secretVersion.includes('projects/')
            ? <Sensitive value={item.secretVersion} what="secret version path" className="break-all" />
            : item.secretVersion}.
        </p>
      )}
      {item.cutoverPlanDiff && (
        <p className="text-[11px] text-muted-foreground">
          Change preview: {item.cutoverPlanDiff.toAdd} to add, {item.cutoverPlanDiff.toChange} to change, {item.cutoverPlanDiff.toDestroy} to remove.
        </p>
      )}
      {item.cutoverConsumers && item.cutoverConsumers.length > 0 && (
        <p className="text-[11px] text-muted-foreground">
          Apps that use this password: {item.cutoverConsumers.map(c => `${c.name} (${c.resourceType})`).join(', ')}
        </p>
      )}
      {item.cutoverPlanOutput && (
        <details className="text-[11px] text-muted-foreground">
          <summary className="cursor-pointer select-none">Show the full change preview</summary>
          <pre className="mt-1 max-h-36 overflow-auto rounded-md border border-border bg-background/80 p-2 font-mono text-[11px] whitespace-pre-wrap text-foreground">
            {item.cutoverPlanOutput}
          </pre>
        </details>
      )}
      <div className="flex flex-wrap gap-2">
        {display.canConfirmCutover && (
          <Button
            type="button"
            size="xs"
            variant={mode === 'confirm_cutover' ? 'secondary' : 'default'}
            disabled={reconciling}
            onClick={() => { setLocalError(''); setMode(current => current === 'confirm_cutover' ? null : 'confirm_cutover'); }}
          >
            Approve switch-over
          </Button>
        )}
        {display.canRetryRollout && (
          <Button
            type="button"
            size="xs"
            variant="default"
            disabled={reconciling}
            onClick={() => onReconcile(item.id, { action: 'retry_rollout' })}
          >
            {reconciling ? 'Retrying rollout…' : 'Retry rollout'}
          </Button>
        )}
        {display.canCompleteManualCutover && (
          <Button
            type="button"
            size="xs"
            variant={mode === 'complete_manual' ? 'secondary' : 'default'}
            disabled={reconciling}
            onClick={() => { setLocalError(''); setMode(current => current === 'complete_manual' ? null : 'complete_manual'); }}
          >
            Complete manual switch-over
          </Button>
        )}
        {display.canAttachProviderOperation && (
          <Button
            type="button"
            size="xs"
            variant={mode === 'attach' ? 'secondary' : 'outline'}
            disabled={reconciling}
            onClick={() => { setLocalError(''); setMode(current => current === 'attach' ? null : 'attach'); }}
          >
            Attach Cloud SQL operation
          </Button>
        )}
        {display.canReleaseUnsubmitted && (
          <Button
            type="button"
            size="xs"
            variant={mode === 'release' ? 'secondary' : 'destructive'}
            disabled={reconciling}
            onClick={() => { setLocalError(''); setMode(current => current === 'release' ? null : 'release'); }}
          >
            Release unsubmitted
          </Button>
        )}
        {display.canAdoptDestinationVersion && (
          <Button
            type="button"
            size="xs"
            variant={mode === 'adopt' ? 'secondary' : 'outline'}
            disabled={reconciling}
            onClick={() => { setLocalError(''); setMode(current => current === 'adopt' ? null : 'adopt'); }}
          >
            Adopt secret version
          </Button>
        )}
        {display.canRetryWithPassword && (
          <Button
            type="button"
            size="xs"
            variant={mode === 'password' ? 'secondary' : 'outline'}
            disabled={reconciling}
            onClick={() => { setLocalError(''); setMode(current => current === 'password' ? null : 'password'); }}
          >
            Retry with password
          </Button>
        )}
        {display.canCancelPreSubmission && (
          <Button
            type="button"
            size="xs"
            variant="destructive"
            disabled={reconciling}
            onClick={() => onReconcile(item.id, { action: 'cancel' })}
          >
            {reconciling ? 'Stopping…' : 'Stop this change and unblock the database'}
          </Button>
        )}
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={reconciling}
          onClick={() => onReconcile(item.id)}
        >
          {reconciling ? 'Checking…' : 'Check again'}
        </Button>
      </div>

      {localError && <p role="alert" className="text-xs font-medium text-destructive">{localError}</p>}

      {mode === 'attach' && (
        <form className="grid gap-2 rounded-md border border-border bg-background/80 p-2.5" onSubmit={submitAttach}>
          <Field label="Cloud SQL operation name">
            <Input
              aria-label="Cloud SQL operation name"
              value={operationName}
              onChange={e => setOperationName(e.target.value)}
              placeholder="operation-12345"
              autoComplete="off"
            />
          </Field>
          <Field
            label="Cloud Audit Log entry ID"
            optional={!needsAuditForAttach}
            hint={needsAuditForAttach ? 'Required for password rotations to identify the target SQL user.' : 'Required if multiple operations match this window.'}
          >
            <Input
              aria-label="Cloud Audit Log entry ID"
              value={auditLogEntryId}
              onChange={e => setAuditLogEntryId(e.target.value)}
              placeholder="audit-entry-id"
              autoComplete="off"
            />
          </Field>
          <Field label="Audit evidence summary" optional={!needsAuditForAttach}>
            <Input
              aria-label="Audit evidence summary"
              value={auditSummary}
              onChange={e => setAuditSummary(e.target.value)}
              placeholder="Verified UPDATE_USER for app_user"
              autoComplete="off"
            />
          </Field>
          <div className="flex gap-2">
            <Button type="submit" size="xs" disabled={reconciling}>Submit operation handle</Button>
            <Button type="button" size="xs" variant="ghost" onClick={() => setMode(null)}>Close</Button>
          </div>
        </form>
      )}

      {mode === 'release' && (
        <form className="grid gap-2 rounded-md border border-destructive/30 bg-background/80 p-2.5" onSubmit={submitRelease}>
          <Field label={`Type this change's ID to confirm (${item.id})`}>
            <Input
              aria-label="Change ID confirmation"
              value={mutationConfirmation}
              onChange={e => setMutationConfirmation(e.target.value)}
              placeholder={item.id}
              autoComplete="off"
            />
          </Field>
          <Field label="Audit evidence reference">
            <Input
              aria-label="Audit evidence reference"
              value={evidenceRef}
              onChange={e => setEvidenceRef(e.target.value)}
              placeholder="gcp-audit-query-2026-11-27"
              autoComplete="off"
            />
          </Field>
          <Field label="Non-submission explanation">
            <Input
              aria-label="Non-submission explanation"
              value={explanation}
              onChange={e => setExplanation(e.target.value)}
              placeholder="Worker crashed before sending request; audit logs show no Cloud SQL call."
              autoComplete="off"
            />
          </Field>
          <label className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={auditCoverageVerified} onChange={e => setAuditCoverageVerified(e.target.checked)} />
            Verified complete Cloud Audit Log coverage for the submission window
          </label>
          <label className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={executorStoppedVerified} onChange={e => setExecutorStoppedVerified(e.target.checked)} />
            Verified that the Soldeck worker that started this change has stopped, and the time it could still have sent the request has passed
          </label>
          {requiresProtectedConfirmation && environmentName && (
            <Field label={`Type ${environmentName} to confirm`}>
              <Input
                aria-label="Protected environment confirmation"
                value={confirmation}
                onChange={e => setConfirmation(e.target.value)}
                autoComplete="off"
              />
            </Field>
          )}
          <div className="flex gap-2">
            <Button type="submit" size="xs" variant="destructive" disabled={reconciling}>Confirm unsubmitted release</Button>
            <Button type="button" size="xs" variant="ghost" onClick={() => setMode(null)}>Close</Button>
          </div>
        </form>
      )}

      {mode === 'adopt' && (
        <form className="grid gap-2 rounded-md border border-border bg-background/80 p-2.5" onSubmit={submitAdopt}>
          <Field label="Destination Secret Manager version (numeric)">
            <Input
              aria-label="Destination secret version"
              value={secretVersion}
              onChange={e => setSecretVersion(e.target.value)}
              placeholder="2"
              autoComplete="off"
            />
          </Field>
          <div className="flex gap-2">
            <Button type="submit" size="xs" disabled={reconciling}>Verify & adopt version</Button>
            <Button type="button" size="xs" variant="ghost" onClick={() => setMode(null)}>Close</Button>
          </div>
        </form>
      )}

      {mode === 'password' && (
        <form className="grid gap-2 rounded-md border border-border bg-background/80 p-2.5" onSubmit={submitRetryPassword}>
          <Field label="Re-enter password">
            <Input
              aria-label="Retry password"
              type="password"
              autoComplete="new-password"
              value={password}
              onChange={e => setPassword(e.target.value)}
            />
          </Field>
          <div className="flex gap-2">
            <Button type="submit" size="xs" disabled={reconciling}>Submit password retry</Button>
            <Button type="button" size="xs" variant="ghost" onClick={() => { setPassword(''); setMode(null); }}>Close</Button>
          </div>
        </form>
      )}

      {mode === 'confirm_cutover' && (
        <form className="grid gap-2 rounded-md border border-border bg-background/80 p-2.5" onSubmit={submitConfirmCutover}>
          <p className="text-xs text-muted-foreground">
            Approving changes the password in Cloud SQL, then updates the listed apps straight away. There is no second confirmation.
          </p>
          {item.cutoverStrategy === 'manual_maintenance' && !item.secretId && (
            <Field label="Rotation password">
              <Input
                aria-label="Manual switch-over password"
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={e => setPassword(e.target.value)}
              />
            </Field>
          )}
          {requiresProtectedConfirmation && environmentName && (
            <Field label={`Type ${environmentName} to confirm the switch-over`}>
              <Input
                aria-label="Protected switch-over confirmation"
                value={confirmation}
                onChange={e => setConfirmation(e.target.value)}
                autoComplete="off"
              />
            </Field>
          )}
          <div className="flex gap-2">
            <Button type="submit" size="xs" disabled={reconciling || !item.cutoverPlanDigest}>Approve and switch over</Button>
            <Button type="button" size="xs" variant="ghost" onClick={() => { setPassword(''); setMode(null); }}>Close</Button>
          </div>
        </form>
      )}

      {mode === 'complete_manual' && (
        <form className="grid gap-2 rounded-md border border-border bg-background/80 p-2.5" onSubmit={submitCompleteManual}>
          <Field label="How you checked the switch-over">
            <Input
              aria-label="Manual switch-over verification note"
              value={verificationNote}
              onChange={e => setVerificationNote(e.target.value)}
              placeholder="Updated application credentials and verified healthy DB connections."
              autoComplete="off"
            />
          </Field>
          {requiresProtectedConfirmation && environmentName && (
            <Field label={`Type ${environmentName} to confirm completion`}>
              <Input
                aria-label="Protected manual completion confirmation"
                value={confirmation}
                onChange={e => setConfirmation(e.target.value)}
                autoComplete="off"
              />
            </Field>
          )}
          <div className="flex gap-2">
            <Button type="submit" size="xs" disabled={reconciling}>Record switch-over as complete</Button>
            <Button type="button" size="xs" variant="ghost" onClick={() => setMode(null)}>Close</Button>
          </div>
        </form>
      )}
    </div>
  );
}

export function AdminMutationBanner({
  mutations,
  reconcilingId,
  onReconcile,
  projectId,
  environmentName,
  protectionTier,
  structuralChanges = [],
  onRefreshWorkspace,
}: {
  mutations: readonly AdminMutationRecord[];
  reconcilingId: string | null;
  onReconcile: (mutationId: string, body?: Record<string, unknown>) => void;
  projectId?: string;
  environmentName?: string;
  protectionTier?: 'standard' | 'protected' | null;
  structuralChanges?: readonly StructuralChange[];
  onRefreshWorkspace?: () => Promise<void>;
}) {
  const notable = mutations.filter(
    (item, index) =>
      // A change stopped by a busy read of Google Cloud stays visible until the same change is tried again.
      (item.status === 'failed' && item.recoveryCode === ADMIN_RECOVERY_CODES.GOOGLE_READ_BUSY &&
        mutations.findIndex(other => other.kind === item.kind && other.name === item.name) === index) ||
      item.status === 'running' ||
      item.status === 'recovery_required' ||
      item.cleanupState === 'pending' ||
      item.cleanupState === 'failed' ||
      (item.status === 'succeeded' && item.secretRollout !== 'not_applicable'),
  ).slice(0, 3);

  if (notable.length === 0) return null;

  return (
    <div className="grid gap-2">
      {notable.map(item => {
        const display = describeAdminMutation(item);
        const linkedRecoveryChange = structuralChanges.find(
          change =>
            change.status === 'recovery_required' &&
            (change.id === item.rolloutChangeId || change.id === item.cutoverPlanChangeId),
        );
        const tone = display.needsRecovery || display.failedOnBusyRead || item.rolloutChangeStatus === 'failed' || Boolean(linkedRecoveryChange)
          ? 'warning'
          : display.pending
            ? 'info'
            : display.cleanupWarning
              ? 'warning'
              : 'success';
        return (
          <InlineAlert
            key={item.id}
            tone={tone}
            title={`${display.title} · ${display.stageLabel}`}
          >
            <div className="grid gap-1.5 text-xs">
              {display.pending && (
                <p>
                  This change is still running in the background. Soldeck is checking Cloud SQL and will refresh automatically.
                </p>
              )}
              {display.failedOnBusyRead && display.failureNote && <p>{display.failureNote}</p>}
              {display.rolloutNote && <p>{display.rolloutNote}</p>}
              {display.cleanupWarning && <p>{display.cleanupWarning}</p>}
              {linkedRecoveryChange && environmentName && onRefreshWorkspace && (
                <div className="grid gap-1.5 rounded-md border border-border bg-background/60 p-2">
                  <p className="font-medium text-foreground">
                    The update for the apps that use this password stopped partway. Recover it below before it can be retried.
                  </p>
                  <StructuralRecoveryControls
                    change={linkedRecoveryChange}
                    environmentName={environmentName}
                    protectionTier={protectionTier === 'protected' ? 'protected' : 'standard'}
                    onRecovered={onRefreshWorkspace}
                  />
                </div>
              )}
              {display.recoveryNote && (
                <div className="grid gap-1.5">
                  <p>{display.recoveryNote}</p>
                  <details className="text-[11px] text-muted-foreground">
                    <summary className="cursor-pointer select-none">Technical details</summary>
                    <p className="mt-1 break-all">
                      Change ID <code className="font-mono text-foreground">{item.id}</code>
                      {item.recoveryCode && <> · Recovery code <code className="font-mono text-foreground">{item.recoveryCode}</code></>}
                      {item.cutoverPlanDigest && <> · Preview fingerprint <code className="font-mono text-foreground">{item.cutoverPlanDigest}</code></>}
                    </p>
                  </details>
                  <MutationRecoveryControls
                    item={item}
                    display={display}
                    projectId={projectId}
                    environmentName={environmentName}
                    protectionTier={protectionTier}
                    reconciling={reconcilingId === item.id}
                    onReconcile={onReconcile}
                  />
                </div>
              )}
            </div>
          </InlineAlert>
        );
      })}
    </div>
  );
}

function LogicalDatabases({ url, data, environmentName, busy, mutate, reportAdminResult }: {
  url: string; data: LogicalDatabase[]; environmentName?: string; busy: boolean; mutate: Mutate; reportAdminResult: ReportAdminResult;
}) {
  const [name, setName] = useState('');
  const [charset, setCharset] = useState('');
  const [collation, setCollation] = useState('');
  const [deleting, setDeleting] = useState<string | null>(null);
  async function add(event: FormEvent) {
    event.preventDefault();
    const payload: Record<string, string> = { name: name.trim() };
    if (charset) payload.charset = charset;
    if (collation.trim()) payload.collation = collation.trim();
    if (await mutate(async () => {
      const result = await sendWithOverrides<AdminMutationResult>(url, payload);
      if (result?.mutation) reportAdminResult(result);
    })) {
      setName('');
      setCharset('');
      setCollation('');
    }
  }
  return <Section title="Logical databases">
    {data.length === 0 && <p className="text-muted-foreground">This instance has no databases.</p>}
    <ul className="divide-y divide-border">
      {data.map(database => <li key={database.name} className="flex items-center justify-between gap-2 py-2">
        <div className="min-w-0">
          <p className="break-all font-mono">{database.name}</p>
          <p className="text-xs text-muted-foreground">{[database.charset, database.collation].filter(Boolean).join(' · ')}</p>
        </div>
        {!['postgres', 'template0', 'template1'].includes(database.name.toLowerCase()) && !/^(cloudsql|pg_)/i.test(database.name) &&
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDeleting(database.name)}>Delete</Button>}
      </li>)}
    </ul>
    {deleting && <DeletePrompt key={deleting} label={deleting} environmentName={environmentName} busy={busy} cancel={() => setDeleting(null)}
      remove={confirmation => void mutate(async () => {
        const result = await sendWithOverrides<AdminMutationResult>(url, { name: deleting, confirmation }, { method: 'DELETE' });
        if (result?.mutation) reportAdminResult(result);
        setDeleting(null);
      })} />}
    <form className="grid gap-3 border-t border-border pt-3 sm:grid-cols-3 sm:items-end" onSubmit={event => void add(event)}>
      <Field label="New database name">
        <Input required value={name} onChange={event => setName(event.target.value)} autoComplete="off" />
      </Field>
      <Field label="Charset" optional>
        <NativeSelect value={charset} onChange={event => setCharset(event.target.value)}>
          <NativeSelectOption value="">Cloud SQL default</NativeSelectOption>
          {LOGICAL_DATABASE_CHARSETS.map(item => (
            <NativeSelectOption key={item} value={item}>{item}</NativeSelectOption>
          ))}
        </NativeSelect>
      </Field>
      <Field label="Collation" optional hint="Must match Cloud SQL template1 (typically en_US.UTF8).">
        <Input
          value={collation}
          onChange={event => setCollation(event.target.value)}
          placeholder="en_US.UTF8"
          maxLength={64}
          autoComplete="off"
          className="font-mono text-xs"
        />
      </Field>
      <div className="sm:col-span-3">
        <Button type="submit" size="sm" disabled={busy || !name.trim()}>Create database</Button>
      </div>
    </form>
  </Section>;
}

function Users({ url, data, environmentName, protectionTier, isManaged, busy, mutate, reportAdminResult, secrets, iamAuthEnabled }: {
  url: string;
  data: DatabaseUser[];
  environmentName?: string;
  protectionTier?: 'standard' | 'protected' | null;
  isManaged: boolean;
  busy: boolean;
  mutate: Mutate;
  reportAdminResult: ReportAdminResult;
  secrets: WorkspaceResource[];
  iamAuthEnabled?: boolean;
}) {
  const [name, setName] = useState('');
  const [type, setType] = useState('BUILT_IN');
  const [password, setPassword] = useState('');
  const [secretId, setSecretId] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [cutoverStrategy, setCutoverStrategy] = useState<'managed_maintenance' | 'manual_maintenance'>('managed_maintenance');
  const [maintenanceAcknowledged, setMaintenanceAcknowledged] = useState(false);
  const [savedSecret, setSavedSecret] = useState<{
    secretId: string;
    version?: string;
    rollout: SecretRollout;
    rolloutChangeId?: string;
    rolloutChangeStatus?: AdminMutationRecord['rolloutChangeStatus'];
    rolloutAppliedAt?: string;
    pending: boolean;
  } | null>(null);
  const [grantRole, setGrantRole] = useState('');
  const [grantMode, setGrantMode] = useState<'app' | 'migrations'>('app');
  const [editing, setEditing] = useState<DatabaseUser | null>(null);
  const [deleting, setDeleting] = useState<DatabaseUser | null>(null);
  const builtIn = type === 'BUILT_IN';
  const authenticationAvailable = builtIn || iamAuthEnabled !== false;
  const effectiveSecretId = isManaged ? secretId : '';
  const needsConfirmation = userRequiresConfirmation({
    protectionTier,
    editing: Boolean(editing),
    builtIn,
    secretId: effectiveSecretId,
  });
  const deleteConfirmationEnvironment = protectionTier === 'protected' ? environmentName : undefined;
  const readyCredentials = !builtIn || !!password || (isManaged && !!effectiveSecretId.trim());
  const effectiveCutoverStrategy = isManaged && effectiveSecretId.trim() ? cutoverStrategy : 'manual_maintenance';
  const readyCutover = !editing || maintenanceAcknowledged;

  function clearCredentials() {
    setPassword('');
    setSecretId('');
    setConfirmation('');
    setMaintenanceAcknowledged(false);
    setCutoverStrategy('managed_maintenance');
    setSavedSecret(null);
  }

  function resetUser(user: DatabaseUser | null) {
    setEditing(user);
    setName(user?.name ?? '');
    setType(user?.type ?? 'BUILT_IN');
    clearCredentials();
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!readyCredentials || !readyCutover || !authenticationAvailable || (needsConfirmation && (!environmentName || confirmation !== environmentName))) return;
    const body = {
      name: name.trim(), type,
      ...(editing?.host ? { host: editing.host } : {}),
      ...(builtIn && password ? { password } : {}),
      ...(builtIn && isManaged && effectiveSecretId.trim() ? { secretId: effectiveSecretId.trim() } : {}),
      ...(editing ? { cutoverStrategy: effectiveCutoverStrategy, maintenanceAcknowledged: true } : {}),
      ...(needsConfirmation ? { confirmation } : {}),
    };
    setPassword('');
    setSavedSecret(null);
    await mutate(async () => {
      const result = await sendWithOverrides<AdminMutationResult>(url, body, { method: editing ? 'PATCH' : 'POST' });
      resetUser(null);
      if (result?.mutation) {
        reportAdminResult(result);
      }
      if (result?.secretId) {
        setSavedSecret({
          secretId: result.secretId,
          version: result.secretVersion,
          rollout: result.secretRollout,
          rolloutChangeId: result.mutation?.rolloutChangeId,
          rolloutChangeStatus: result.mutation?.rolloutChangeStatus,
          rolloutAppliedAt: result.mutation?.rolloutAppliedAt,
          pending: result.mutation?.status === 'running',
        });
      }
      if (!editing && result?.name && result.type && result.type !== 'BUILT_IN') {
        setGrantRole(result.name);
        setGrantMode('app');
      }
    });
  }

  return <>
    <Section title="Database users">
      {data.length === 0 && <p className="text-muted-foreground">This instance has no users.</p>}
      <ul className="divide-y divide-border">
        {data.map(user => <li key={`${user.name}/${user.type}/${user.host ?? ''}`} className="flex flex-wrap items-center justify-between gap-2 py-2">
          <div className="min-w-0">
            <p className="break-all font-mono">
              {user.type === 'CLOUD_IAM_SERVICE_ACCOUNT'
                ? <SensitiveServiceAccount email={user.name} className="break-all" />
                : <Sensitive value={user.name} what="database user" className="break-all" />}
            </p>
            <p className="text-xs text-muted-foreground">{userTypes.find(([value]) => value === user.type)?.[1] ?? user.type}</p>
          </div>
          <div className="flex flex-wrap gap-1">
            {user.type === 'BUILT_IN' && <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => resetUser(user)}>Rotate password</Button>}
            {(user.type === 'CLOUD_IAM_USER' || user.type === 'CLOUD_IAM_SERVICE_ACCOUNT') && (
              <Button type="button" size="sm" variant="ghost" onClick={() => setGrantRole(current => current === user.name ? '' : user.name)}>
                {grantRole === user.name ? 'Hide SQL GRANTs' : 'SQL GRANTs'}
              </Button>
            )}
            {user.name.toLowerCase() !== 'postgres' && !/^(cloudsql|pg_)/i.test(user.name) &&
              !['CLOUD_IAM_GROUP_USER', 'CLOUD_IAM_GROUP_SERVICE_ACCOUNT'].includes(user.type) &&
              <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setDeleting(user)}>Delete</Button>}
          </div>
        </li>)}
      </ul>
      {grantRole && (
        <div className="grid gap-2.5 rounded-lg border border-border bg-muted/20 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-medium text-foreground">
              PostgreSQL permissions for{' '}
              <code className="font-mono">
                {grantRole.includes('gserviceaccount.com')
                  ? <SensitiveServiceAccount email={grantRole} />
                  : <Sensitive value={grantRole} what="database user" />}
              </code>
            </p>
            <div className="flex items-center gap-1">
              <Button type="button" size="xs" variant={grantMode === 'app' ? 'secondary' : 'ghost'} onClick={() => setGrantMode('app')}>
                App runtime
              </Button>
              <Button type="button" size="xs" variant={grantMode === 'migrations' ? 'secondary' : 'ghost'} onClick={() => setGrantMode('migrations')}>
                Migrations / DDL
              </Button>
              <Button type="button" size="xs" variant="ghost" onClick={() => setGrantRole('')}>Dismiss</Button>
            </div>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {isManaged
              ? <>When a Soldeck Service or Job is bound to this Managed Database with IAM auth enabled, Soldeck grants <code className="font-mono">roles/cloudsql.instanceUser</code> only to that bound workload&apos;s dedicated runtime Service Account. External workloads or human IAM users need <code className="font-mono">roles/cloudsql.instanceUser</code> granted separately in GCP IAM.</>
              : <>This is an External Database. Ensure <code className="font-mono">{grantRole.includes('gserviceaccount.com') ? <SensitiveServiceAccount email={grantRole} /> : <Sensitive value={grantRole} what="database user" />}</code> has <code className="font-mono">roles/cloudsql.instanceUser</code> in GCP IAM before connecting.</>}
          </p>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Run these statements once in your target database as <code className="font-mono">postgres</code>. Note: <code className="font-mono">ALTER DEFAULT PRIVILEGES FOR ROLE</code> only applies to future tables created by that owner role — replace <code className="font-mono">&quot;postgres&quot;</code> if a separate migration role creates your tables.
          </p>
          <CopyValue label={grantMode === 'migrations' ? 'SQL GRANT snippet (with schema CREATE)' : 'SQL GRANT snippet (least-privilege runtime)'} value={iamUserGrantSql(grantRole, grantMode)} sensitive="SQL GRANT snippet" />
        </div>
      )}
      {deleting && <DeletePrompt key={`${deleting.name}/${deleting.type}/${deleting.host ?? ''}`} label={deleting.name} environmentName={deleteConfirmationEnvironment} busy={busy} cancel={() => setDeleting(null)}
        remove={confirmationText => void mutate(async () => {
          const result = await sendWithOverrides<AdminMutationResult>(url, { name: deleting.name, type: deleting.type, ...(deleting.host ? { host: deleting.host } : {}), confirmation: confirmationText }, { method: 'DELETE' });
          if (result?.mutation) reportAdminResult(result);
          setDeleting(null);
        })} />}
    </Section>
    {savedSecret && (
      <InlineAlert
        tone={savedSecret.pending ? 'info' : 'success'}
        title={savedSecret.pending ? 'Password update in progress' : 'Password stored in Secret Manager'}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span>
            {savedSecret.pending ? (
              <>
                Waiting for Cloud SQL to finish before publishing to <code className="font-mono">{savedSecret.secretId}</code>.
                Destination secret remains unchanged until Cloud SQL succeeds.
              </>
            ) : (
              <>
                Saved as {savedSecret.version ? (
                  <>version <code className="font-mono">{savedSecret.version.includes('projects/') ? <Sensitive value={savedSecret.version} what="secret version path" className="break-all" /> : savedSecret.version}</code> of </>
                ) : <>a new version of </>}
                <code className="font-mono">{savedSecret.secretId}</code> (never echoed in API responses).{' '}
                {describeSecretRollout(savedSecret.rollout, savedSecret.rolloutChangeId, savedSecret.rolloutAppliedAt, savedSecret.rolloutChangeStatus) ?? ''}
              </>
            )}
          </span>
          <Button type="button" size="xs" variant="outline" onClick={() => setSavedSecret(null)}>Dismiss</Button>
        </div>
      </InlineAlert>
    )}
    <Section title={editing ? `Rotate password for ${editing.name}` : 'Create user'}>
      <form className="grid gap-3" onSubmit={event => void save(event)}>
        {!editing && <>
          <Field label="Authentication">
            <NativeSelect value={type} onChange={event => { setType(event.target.value); clearCredentials(); }}>
              {userTypes.map(([value, label]) => <NativeSelectOption key={value} value={value}>{label}</NativeSelectOption>)}
            </NativeSelect>
          </Field>
          <Field label={builtIn ? 'Username' : 'IAM principal'} hint={builtIn ? undefined : 'Use the principal’s email address.'}>
            <Input value={name} onChange={event => setName(event.target.value)} required autoComplete="off" />
          </Field>
        </>}
        {!authenticationAvailable && <InlineAlert tone="warning">Enable IAM database authentication in the instance settings before adding IAM users.</InlineAlert>}
        {builtIn && <>
          <Field
            label="Password"
            optional={isManaged}
            hint={isManaged
              ? 'Enter a password (8–1024 characters), or leave blank and provide a Secret Manager secret ID below to generate and store one. Passwords are never echoed back.'
              : 'Enter a password (8–1024 characters). Passwords are never echoed back. Secret Manager storage is only available for Soldeck Managed Databases.'}
          >
            <Input type="password" autoComplete="new-password" minLength={8} maxLength={1024} required={!isManaged} value={password} onChange={event => setPassword(event.target.value)} />
          </Field>
          {isManaged && <>
            <Field
              label="Secret Manager secret ID"
              optional={!!password}
              hint={password
                ? 'Optional: also store this password in Secret Manager after Cloud SQL succeeds. Existing secrets must belong to this Environment.'
                : 'Required when leaving Password blank so the generated password is staged and published after Cloud SQL succeeds.'}
            >
              <Input list="database-secret-ids" value={secretId} onChange={event => setSecretId(event.target.value)} required={!password} autoComplete="off" />
            </Field>
            <datalist id="database-secret-ids">
              {secrets.map(secret => <option key={secret.key} value={secret.name} />)}
            </datalist>
          </>}
        </>}
        {editing && (
          <div className="grid gap-2.5 rounded-md border border-border bg-muted/20 p-3">
            <Field
              label="How apps switch to the new password"
              hint={isManaged && effectiveSecretId.trim()
                ? 'Soldeck prepares the update for the apps that use this secret before it changes the password in Cloud SQL, then applies it once you approve.'
                : 'You confirm in Soldeck once every app that connects to this database uses the new password.'}
            >
              <NativeSelect
                value={effectiveCutoverStrategy}
                disabled={!isManaged || !effectiveSecretId.trim()}
                onChange={event => setCutoverStrategy(event.target.value === 'manual_maintenance' ? 'manual_maintenance' : 'managed_maintenance')}
              >
                <NativeSelectOption value="managed_maintenance">Soldeck updates the apps (prepared switch-over)</NativeSelectOption>
                <NativeSelectOption value="manual_maintenance">I update the apps myself (manual switch-over)</NativeSelectOption>
              </NativeSelect>
            </Field>
            <label className="flex items-start gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={maintenanceAcknowledged}
                onChange={event => setMaintenanceAcknowledged(event.target.checked)}
                className="mt-0.5"
              />
              <span>I acknowledge that rotating a built-in database password can interrupt new application connections until every app uses the new password.</span>
            </label>
          </div>
        )}
        {needsConfirmation && environmentName && <Field label={`Type ${environmentName} to confirm`}>
          <Input value={confirmation} onChange={event => setConfirmation(event.target.value)} required autoComplete="off" />
        </Field>}
        <div className="flex gap-2">
          <Button type="submit" size="sm" disabled={busy || !name.trim() || !readyCredentials || !readyCutover || !authenticationAvailable || (needsConfirmation && (!environmentName || confirmation !== environmentName))}>
            {editing ? 'Prepare password rotation' : 'Create user'}
          </Button>
          {editing && <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => resetUser(null)}>Cancel</Button>}
        </div>
      </form>
    </Section>
  </>;
}

function Transfer({ details, queue, busy, databases, buckets }: {
  details: InstanceDetails | null; queue: QueueOperation; busy: boolean; databases: LogicalDatabase[]; buckets: WorkspaceResource[];
}) {
  const [direction, setDirection] = useState<'db_import' | 'db_export'>('db_export');
  const [fileType, setFileType] = useState<'SQL' | 'CSV'>('SQL');
  const [gsUri, setGsUri] = useState('');
  const [databaseName, setDatabaseName] = useState('postgres');
  const [tableName, setTableName] = useState('');
  const importing = direction === 'db_import';
  return <Section title="Import or export">
    <form className="grid gap-3" onSubmit={event => {
      event.preventDefault();
      void queue(direction, {
        gsUri: gsUri.trim(), databaseName: databaseName.trim(), fileType,
        ...(fileType === 'CSV' ? { tableName: tableName.trim() } : {}),
      });
    }}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Direction">
          <NativeSelect value={direction} onChange={event => setDirection(event.target.value === 'db_import' ? 'db_import' : 'db_export')}>
            <NativeSelectOption value="db_export">Export to Cloud Storage</NativeSelectOption>
            <NativeSelectOption value="db_import">Import from Cloud Storage</NativeSelectOption>
          </NativeSelect>
        </Field>
        <Field label="File format">
          <NativeSelect value={fileType} onChange={event => setFileType(event.target.value === 'CSV' ? 'CSV' : 'SQL')}>
            <NativeSelectOption value="SQL">SQL</NativeSelectOption>
            <NativeSelectOption value="CSV">CSV</NativeSelectOption>
          </NativeSelect>
        </Field>
      </div>
      <Field label="Cloud Storage object">
        <Input value={gsUri} onChange={event => setGsUri(event.target.value)} list="database-transfer-buckets" required placeholder="gs://bucket/path/data.sql" />
      </Field>
      <datalist id="database-transfer-buckets">
        {buckets.map(bucket => <option key={bucket.key} value={`gs://${bucket.name}/`} />)}
      </datalist>
      <Field label="Database name">
        <Input value={databaseName} onChange={event => setDatabaseName(event.target.value)} list="database-transfer-names" required />
      </Field>
      <datalist id="database-transfer-names">
        {databases.map(database => <option key={database.name} value={database.name} />)}
      </datalist>
      {fileType === 'CSV' && <Field label="Table name" hint="Use schema.table when the table is outside the default schema.">
        <Input value={tableName} onChange={event => setTableName(event.target.value)} required />
      </Field>}
      {details?.serviceAccountEmailAddress && <CopyValue label="Cloud SQL service account" value={details.serviceAccountEmailAddress} serviceAccount />}
      <p className="text-xs text-muted-foreground">Soldeck grants the Cloud SQL service account a temporary conditional bucket binding (requiring uniform bucket-level access) and revokes it automatically once the transfer finishes.</p>
      {importing && <InlineAlert tone="warning">Import writes to the selected database. Check the file and destination before continuing.</InlineAlert>}
      <Button type="submit" size="sm" className="justify-self-start" disabled={busy}>{importing ? 'Start import' : 'Start export'}</Button>
    </form>
  </Section>;
}

function Backups({ data, liveBackups, liveBackupsError, sourceProjectId, details, resource, queue, busy }: {
  data: DatabaseBackupRecord[];
  liveBackups: LiveDatabaseBackup[];
  liveBackupsError?: string;
  sourceProjectId?: string;
  details: InstanceDetails | null;
  resource: WorkspaceResource;
  queue: QueueOperation;
  busy: boolean;
}) {
  const { target: cloudTarget, environment, environments, resources } = useWorkspace();
  const projectEnvironments = environments && environments.length > 0 ? environments : [environment];
  const siblingEnvironments = projectEnvironments.filter(item => item.id !== environment.id);
  const siblingEnvKey = siblingEnvironments.map(item => item.id).join(',');

  const [siblingRestoreTargets, setSiblingRestoreTargets] = useState<
    Array<{ resource: WorkspaceResource; environmentId: string; environmentName: string }>
  >([]);
  const [cloneEnvChoices, setCloneEnvChoices] = useState<Array<{ id: string; label: string }>>(() =>
    projectEnvironments.map(env => ({ id: env.id, label: `${cloudTarget.projectId} / ${env.name}` })),
  );

  // Load managed databases from sibling environments in the same GCP project so backups can be restored across environments.
  useEffect(() => {
    if (!siblingEnvKey) {
      setSiblingRestoreTargets([]);
      return;
    }
    const controller = new AbortController();
    const siblings = projectEnvironments.filter(item => item.id !== environment.id);
    void Promise.all(
      siblings.map(async env => {
        const list = await fetchJson<ManagedResource[]>(
          `/api/environments/${encodeURIComponent(env.id)}/databases`,
          { signal: controller.signal },
        ).catch(() => [] as ManagedResource[]);
        return list
          // Stricter than the current environment's list: without its change history, only a healthy instance is known to exist.
          .filter(db => !db.releasedAt && db.status === 'healthy')
          .map(db => {
            const dbStatus = statusFromStructuralResource({ status: db.status, provisioned: true });
            return {
            environmentId: env.id,
            environmentName: env.name,
            resource: {
              key: `managed:${db.id}`,
              id: db.id,
              origin: 'managed' as const,
              kind: 'database' as const,
              name: db.name,
              region: cloudTarget.defaultRegion,
              status: db.status,
              tone: dbStatus.tone,
              statusLabel: dbStatus.label,
              statusInfo: dbStatus,
              consoleUrl: db.consoleUrl,
              updatedAt: db.updatedAt,
              provisioned: true,
              busy: false,
              lastError: null,
              managed: db,
            } satisfies WorkspaceResource,
          };
          });
      }),
    ).then(groups => {
      if (!controller.signal.aborted) setSiblingRestoreTargets(groups.flat());
    });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [siblingEnvKey, cloudTarget.defaultRegion]);

  // Load connected environments in the same region across the organization for cross-environment cloning.
  useEffect(() => {
    const fallback = projectEnvironments.map(env => ({ id: env.id, label: `${cloudTarget.projectId} / ${env.name}` }));
    setCloneEnvChoices(fallback);
    const controller = new AbortController();
    const opts = { signal: controller.signal };
    void Promise.all([
      fetchJson<CloudTarget[]>('/api/cloud-targets', opts),
      fetchJson<Application[]>('/api/applications', opts),
    ]).then(async ([targets, applications]) => {
      if (!Array.isArray(targets) || !Array.isArray(applications)) return;
      const targetById = new Map(targets.map(item => [item.id, item]));
      const envLists = await Promise.all(
        applications.map(app =>
          fetchJson<Environment[]>(`/api/applications/${encodeURIComponent(app.id)}/environments`, opts).catch(() => [] as Environment[]),
        ),
      );
      if (controller.signal.aborted) return;
      const seen = new Set<string>(fallback.map(item => item.id));
      const extras: Array<{ id: string; label: string }> = [];
      for (const env of envLists.flat()) {
        if (seen.has(env.id)) continue;
        const targetInfo = targetById.get(env.cloudTargetId);
        if (!targetInfo) continue;
        if (resource.region && targetInfo.defaultRegion && targetInfo.defaultRegion !== resource.region) continue;
        seen.add(env.id);
        extras.push({ id: env.id, label: `${targetInfo.projectId} / ${env.name}` });
      }
      if (extras.length > 0) {
        setCloneEnvChoices([...fallback, ...extras]);
      }
    }).catch(() => undefined);
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [environment.id, cloudTarget.projectId, resource.region, siblingEnvKey]);

  const currentEnvRestoreTargets = resources
    .filter(item => item.kind === 'database' && item.origin === 'managed' && item.provisioned && !item.busy)
    .map(item => ({ resource: item, environmentId: environment.id, environmentName: environment.name }));
  const seenRestoreIds = new Set(currentEnvRestoreTargets.map(item => item.resource.id));
  const restoreTargetEntries = [
    ...currentEnvRestoreTargets,
    ...siblingRestoreTargets.filter(item => !seenRestoreIds.has(item.resource.id)),
  ];
  const restoreTargets = restoreTargetEntries.map(item => item.resource);
  const multipleProjectEnvs = projectEnvironments.length > 1;
  const items = mergeDatabaseBackups(data, liveBackups, {
    projectId: sourceProjectId ?? cloudTarget.projectId,
    nativeName: resource.name,
  }, liveBackupsError ? 'unavailable' : 'loaded');
  const [selectedBackup, setSelectedBackup] = useState<BackupDisplayItem | null>(null);
  const [deletingBackup, setDeletingBackup] = useState<BackupDisplayItem | null>(null);
  const [deleteConfirmation, setDeleteConfirmation] = useState('');
  const [target, setTarget] = useState(resource.origin === 'managed' ? resource.id : '');
  const [cloneTargetEnvId, setCloneTargetEnvId] = useState(environment.id);
  const [clone, setClone] = useState('');
  const [cloneMode, setCloneMode] = useState<CloneMode>('current');
  const [pointInTime, setPointInTime] = useState('');
  const [cloneGrowthLimit, setCloneGrowthLimit] = useState('');
  const [cloneValidationError, setCloneValidationError] = useState('');
  const recovery = describeRecoveryWindow(details);
  const [confirmingBackup, setConfirmingBackup] = useState(false);
  const backupReasonId = useId();
  const backupBlocked = backupStoppedReason(details);
  const activeBackup = selectedBackup
    ? items.find(item => item.key === selectedBackup.key && item.restorable) ?? null
    : null;
  const activeDelete = deletingBackup
    ? items.find(item => item.key === deletingBackup.key && isDeletableBackup(item)) ?? null
    : null;
  const deleteEnvironmentId = resource.origin === 'managed' ? (resource.managed?.environmentId ?? environment.id) : null;
  const selectedTargetEntry = restoreTargetEntries.find(item => item.resource.id === target) ?? null;
  const selectedTarget = selectedTargetEntry?.resource ?? null;
  const confirmationSummary = activeBackup && selectedTarget
    ? formatRestoreConfirmationSummary(activeBackup, cloudTarget.projectId, selectedTarget.name)
    : null;
  return <>
    <Section title="Backups">
      <span title={backupBlocked ?? undefined} className={backupBlocked ? 'inline-flex cursor-not-allowed justify-self-start' : 'inline-flex justify-self-start'}>
        <Button
          size="sm"
          variant="outline"
          disabled={busy || backupBlocked !== null}
          aria-describedby={backupBlocked ? backupReasonId : undefined}
          onClick={() => setConfirmingBackup(true)}
        >
          Back up now
        </Button>
        {backupBlocked && <span id={backupReasonId} className="sr-only">{backupBlocked}</span>}
      </span>
      <BackupConfirmDialog
        open={confirmingBackup}
        onOpenChange={setConfirmingBackup}
        databaseName={resource.name}
        onConfirm={() => queue('db_backup')}
      />
      <p className="text-xs leading-relaxed text-muted-foreground" data-backups-deleted-with-instance="">
        Cloud SQL deletes these backups, including on-demand ones, when the database itself is deleted. When you delete the
        database from Soldeck you choose whether Cloud SQL keeps a final backup.
      </p>
      {liveBackupsError && <InlineAlert tone="warning">{liveBackupsError}</InlineAlert>}
      {items.length === 0 && <p className="text-muted-foreground">No live or recorded backups were found for this instance.</p>}
      <ul className="divide-y divide-border">
        {items.map(item => <li key={item.key} className="flex items-center justify-between gap-2 py-2">
          <div className="min-w-0">
            <p className="font-medium text-foreground">{backupDisplayName(item)}</p>
            <p className="text-xs text-muted-foreground">
              {/* The name already says Automated or On-demand; only an unknown type needs saying here. */}
              {item.backupType !== 'AUTOMATED' && item.backupType !== 'ON_DEMAND' && <>{formatBackupTypeLabel(item.backupType)} · </>}
              {item.liveAvailability === 'deleted_in_gcp'
                ? 'No longer in Cloud SQL'
                : item.liveAvailability === 'unverified'
                  ? 'Not confirmed in Cloud SQL'
                  : `${humanizeStatus(item.status)}${item.origin === 'recorded' ? '' : ' in Cloud SQL'}`}
              {item.timestamp && <> · <RelativeTime value={item.timestamp} /></>}
            </p>
            {item.externalBackupId && (
              <details className="mt-1 text-xs text-muted-foreground">
                <summary className="cursor-pointer select-none">Technical details</summary>
                <p className="mt-1">
                  Backup ID <code className="break-all font-mono text-foreground">{item.externalBackupId}</code>
                  {item.origin !== 'live' && ' · recorded by Soldeck'}
                </p>
              </details>
            )}
          </div>
          <div className="flex shrink-0 gap-1">
            {item.restorable && restoreTargets.length > 0 &&
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setDeletingBackup(null); setSelectedBackup(item); }}>Restore</Button>}
            {isDeletableBackup(item) &&
              <Button size="sm" variant="ghost" disabled={busy} aria-label={`Delete backup ${item.externalBackupId}`}
                onClick={() => { setSelectedBackup(null); setDeleteConfirmation(''); setDeletingBackup(item); }}>Delete</Button>}
          </div>
        </li>)}
      </ul>
      {activeDelete && <form className="grid gap-3 border-t border-border pt-3" onSubmit={async event => {
        event.preventDefault();
        if (!backupDeleteConfirmationMatches(activeDelete, deleteConfirmation)) return;
        const payload = buildBackupDeleteRequestPayload(activeDelete, deleteConfirmation, deleteEnvironmentId);
        if (await queue('db_backup_delete', payload as unknown as Record<string, unknown>)) {
          setDeletingBackup(null);
          setDeleteConfirmation('');
        }
      }}>
        <InlineAlert tone="warning">
          Deleting on-demand backup <code className="font-mono">{activeDelete.externalBackupId}</code> of{' '}
          <code className="font-mono">{activeDelete.sourceProjectId ? `${activeDelete.sourceProjectId}/` : ''}{activeDelete.sourceNativeName}</code>{' '}
          permanently removes it from Cloud SQL. It can no longer be restored.
        </InlineAlert>
        <Field label={`Type ${activeDelete.externalBackupId} to confirm`}>
          <Input aria-label="Backup ID confirmation" value={deleteConfirmation} onChange={event => setDeleteConfirmation(event.target.value)} required autoComplete="off" />
        </Field>
        <div className="flex gap-2">
          <Button type="submit" size="sm" variant="destructive"
            disabled={busy || !backupDeleteConfirmationMatches(activeDelete, deleteConfirmation)}>Delete backup</Button>
          <Button type="button" size="sm" variant="outline" onClick={() => { setDeletingBackup(null); setDeleteConfirmation(''); }}>Cancel</Button>
        </div>
      </form>}
      {activeBackup && <form className="grid gap-3 border-t border-border pt-3" onSubmit={async event => {
        event.preventDefault();
        if (!selectedTarget || !selectedTargetEntry) return;
        const payload = buildRestoreRequestPayload(activeBackup, selectedTargetEntry.environmentId, selectedTarget.id, restoreTargets);
        if (await queue('db_restore', payload as unknown as Record<string, unknown>)) setSelectedBackup(null);
      }}>
        <Field label="Restore destination">
          <NativeSelect value={selectedTarget ? selectedTarget.id : ''} onChange={event => setTarget(event.target.value)} required>
            <NativeSelectOption value="">Select a managed instance</NativeSelectOption>
            {restoreTargetEntries.map(entry => (
              <NativeSelectOption key={entry.resource.key} value={entry.resource.id}>
                {multipleProjectEnvs ? `${entry.resource.name} (${entry.environmentName})` : entry.resource.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
        {confirmationSummary ? (
          <InlineAlert tone="warning">
            <div className="grid gap-1">
              <p className="font-medium">Source → Destination: <code className="font-mono">{confirmationSummary.routeLabel}</code></p>
              <p>{confirmationSummary.warning}</p>
            </div>
          </InlineAlert>
        ) : (
          <InlineAlert tone="warning">
            Select an eligible destination instance to review the restore source and destination before continuing.
          </InlineAlert>
        )}
        <div className="flex gap-2">
          <Button type="submit" size="sm" variant="destructive" disabled={busy || !selectedTarget}>Restore backup</Button>
          <Button type="button" size="sm" variant="outline" onClick={() => setSelectedBackup(null)}>Cancel</Button>
        </div>
      </form>}
    </Section>
    <Section title="Clone to a new instance" status={<StatusPill tone={recovery.available ? 'success' : 'neutral'}>{recovery.badgeLabel}</StatusPill>}>
      <p className="text-xs leading-relaxed text-muted-foreground">{recovery.summary}</p>
      {recovery.boundsHint && <p className="font-mono text-xs text-muted-foreground">{recovery.boundsHint}</p>}
      <form className="grid gap-3" onSubmit={event => {
        event.preventDefault();
        setCloneValidationError('');
        try {
          const payload = buildCloneRequestPayload({
            mode: cloneMode,
            sourceOwnership: resource.origin,
            sourceDatabaseId: resource.id,
            targetEnvironmentId: cloneTargetEnvId,
            targetInstanceName: clone,
            pointInTime,
            recoveryWindow: details?.recoveryWindow,
            pitrEnabled: details?.pointInTimeRecovery,
            storageGrowthLimitGb: cloneGrowthLimit,
          });
          void queue('db_clone', payload as unknown as Record<string, unknown>).then(queued => {
            if (queued) {
              setClone('');
              setPointInTime('');
              setCloneGrowthLimit('');
            }
          });
        } catch (err) {
          setCloneValidationError(errorMessage(err, 'Provide valid clone settings.'));
        }
      }}>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Clone recovery mode">
          <Button
            type="button"
            size="xs"
            variant={cloneMode === 'current' ? 'secondary' : 'outline'}
            aria-pressed={cloneMode === 'current'}
            onClick={() => { setCloneMode('current'); setCloneValidationError(''); }}
          >
            Current state
          </Button>
          <Button
            type="button"
            size="xs"
            variant={cloneMode === 'pitr' ? 'secondary' : 'outline'}
            aria-pressed={cloneMode === 'pitr'}
            disabled={!recovery.available}
            onClick={() => { setCloneMode('pitr'); setCloneValidationError(''); }}
          >
            Point in time (UTC)
          </Button>
        </div>
        {cloneEnvChoices.length > 1 && (
          <Field label="Target environment">
            <NativeSelect value={cloneTargetEnvId} onChange={event => setCloneTargetEnvId(event.target.value)} required>
              {cloneEnvChoices.map(choice => (
                <NativeSelectOption key={choice.id} value={choice.id}>{choice.label}</NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
        )}
        <Field label="New Cloud SQL instance name" hint="Cloud SQL creates a billable copy in the target environment's project.">
          <Input value={clone} onChange={event => setClone(event.target.value)} required pattern={instanceNamePattern} maxLength={63} />
        </Field>
        {cloneMode === 'pitr' && (
          <Field
            label="Recovery timestamp (UTC RFC3339)"
            hint="Enter an explicit UTC timestamp ending in Z (for example 2026-11-26T14:30:00Z). Browser local time is never implicitly converted."
          >
            <Input
              value={pointInTime}
              onChange={event => setPointInTime(event.target.value)}
              placeholder="2026-11-26T14:30:00Z"
              required
              autoComplete="off"
              className="font-mono text-xs"
            />
          </Field>
        )}
        <Field
          label="Storage growth limit of the clone (GB)"
          hint={'Empty: twice the clone\'s disk size, at least 100 GB'
            + (details && details.diskSizeGb > 0 ? ` (${defaultDiskGrowthLimitGb(details.diskSizeGb)} GB for this database's ${details.diskSizeGb} GB)` : '')
            + '. 0 means no limit. Cloud SQL storage can never be made smaller.'}
        >
          <Input
            value={cloneGrowthLimit}
            onChange={event => setCloneGrowthLimit(event.target.value)}
            inputMode="numeric"
            placeholder="Default"
            autoComplete="off"
          />
        </Field>
        {cloneValidationError && <InlineAlert>{cloneValidationError}</InlineAlert>}
        <Button type="submit" size="sm" className="justify-self-start" disabled={busy || !clone.trim() || (cloneMode === 'pitr' && !pointInTime.trim())}>
          {cloneMode === 'pitr' ? 'Clone to point in time' : 'Clone instance'}
        </Button>
      </form>
    </Section>
  </>;
}

function Replicas({
  resource,
  details,
  data,
  queue,
  busy,
}: {
  resource: WorkspaceResource;
  details: InstanceDetails | null;
  data: DatabaseReplicaList;
  queue: QueueOperation;
  busy: boolean;
}) {
  const { locked, openForm } = useWorkspace();
  const [confirmPromote, setConfirmPromote] = useState(false);
  const isExternalReplica =
    resource.origin === 'external' &&
    details?.instanceType === 'READ_REPLICA_INSTANCE' &&
    Boolean(details.masterInstanceName);

  return (
    <div className="grid gap-4">
      {isExternalReplica && (
        <Section title="Promote external read replica" status={<StatusPill tone="warning">Read-only replica</StatusPill>}>
          <p className="text-xs leading-relaxed text-muted-foreground">
            This External Cloud SQL instance is replicating from <code className="font-mono">{details?.masterInstanceName}</code>.
            Promoting it converts it into a writable standalone primary instance permanently.
          </p>
          {!confirmPromote ? (
            <Button type="button" size="sm" variant="destructive" className="justify-self-start" disabled={busy} onClick={() => setConfirmPromote(true)}>
              Promote replica to standalone
            </Button>
          ) : (
            <div className="grid gap-2">
              <InlineAlert tone="warning">
                Promotion is irreversible and stops replication from <code className="font-mono">{details?.masterInstanceName}</code>. Check replication lag before promoting; workloads are not redirected automatically.
              </InlineAlert>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  disabled={busy}
                  onClick={async () => {
                    if (await queue('db_promote_replica')) setConfirmPromote(false);
                  }}
                >
                  Confirm promotion
                </Button>
                <Button type="button" size="sm" variant="outline" onClick={() => setConfirmPromote(false)}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </Section>
      )}

      <Section title="Read replicas">
        {data.replicas.length === 0 ? (
          <p className="text-sm text-muted-foreground">No read replicas are attached to this instance.</p>
        ) : (
          <ul className="grid gap-3">
            {data.replicas.map(replica => (
              <li key={replica.name} className="grid gap-2 rounded-md border border-border bg-background p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="break-all font-mono text-sm font-medium">{replica.name}</p>
                    <p className="text-xs text-muted-foreground">
                      {replica.region} · {replica.management === 'managed' ? 'Created by Soldeck' : 'Existing in GCP'}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <StatusPill tone="neutral">Read-only</StatusPill>
                    <StatusBadge status={statusFromCloudSqlState({ state: replica.state, provisioned: true })} />
                  </div>
                </div>
                {replica.connectionName && <CopyValue label="Read-only connection name" value={replica.connectionName} sensitive="connection name" />}
                {replica.directPrivateConnectionUrlTemplate && (
                  <CopyValue label="Read-only Direct Private-VPC URL template" value={replica.directPrivateConnectionUrlTemplate} sensitive="connection URL" />
                )}
                {replica.cloudSqlProxyCommand && (
                  <CopyValue label="Read-only Auth Proxy command" value={replica.cloudSqlProxyCommand} sensitive="Cloud SQL Auth Proxy command" />
                )}
              </li>
            ))}
          </ul>
        )}
        {resource.origin === 'managed' && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
            <p className="text-xs text-muted-foreground">
              Soldeck creates and removes read replicas of this database with a preview of changes you review first.
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={locked}
              onClick={() => openForm('database', resource)}
            >
              Configure read replicas
            </Button>
          </div>
        )}
      </Section>
    </div>
  );
}

function Migrations({ resource, busy }: { resource: WorkspaceResource; busy: boolean }) {
  const { locked, openForm, resources } = useWorkspace();
  const bound = resource.managed?.spec.boundWorkloads;
  const jobs = resources.filter(item => item.kind === 'job' && item.provisioned);
  return <Section title="Cloud Run migration jobs">
    <p className="text-muted-foreground">
      Run a job that contains your migration command. For a managed database, bind the job in the database settings to give it private network access.
    </p>
    {jobs.length === 0 && <p className="text-muted-foreground">No eligible jobs are provisioned.</p>}
    <ul className="divide-y divide-border">
      {jobs.map(job => <li key={job.key} className="flex items-center justify-between gap-2 py-2">
        <span className="break-all font-mono">
          {job.name}
          {job.origin === 'managed' && Array.isArray(bound) && bound.includes(job.name) &&
            <span className="ml-2 font-sans text-xs text-muted-foreground">Bound to this database</span>}
        </span>
        {busy || job.busy ? (
          <Button type="button" size="sm" variant="outline" disabled>Run job</Button>
        ) : (
          <Link
            href={resourceDetailHref({ kind: 'job', origin: job.origin, id: job.id }, { action: 'run' })}
            className="inline-flex h-8 items-center justify-center rounded-lg border border-border bg-background px-2.5 text-[13px] font-medium text-foreground transition-colors hover:bg-muted"
          >
            Run job
          </Link>
        )}
      </li>)}
    </ul>
    <Button type="button" size="sm" className="justify-self-start" disabled={locked} onClick={() => openForm('job')}>Create migration job</Button>
  </Section>;
}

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
  const activeOperation = operationsForInstance.some(operation => ['awaiting_confirmation', 'queued', 'running'].includes(operation.status));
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
    <AdminMutationBanner
      mutations={mutationList}
      reconcilingId={reconcilingId}
      onReconcile={(id, body) => void reconcileMutation(id, body)}
      projectId={details?.data?.projectId}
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
      {data => <LogicalDatabases url={endpoint('logical-databases')} data={data.databases} environmentName={protectedEnvironmentName} busy={busy} mutate={mutate} reportAdminResult={reportAdminResult} />}
    </ReadState>,
    users: onConnections && <ReadState result={users} onRetry={retry} what="database users">
      {data => <Users url={endpoint('users')} data={data.users} environmentName={actualEnvironmentName} protectionTier={protectionTier} isManaged={resource.origin === 'managed'} busy={busy} mutate={mutate} reportAdminResult={reportAdminResult}
        secrets={environmentSecrets} iamAuthEnabled={details?.data?.iamAuthEnabled} />}
    </ReadState>,
    transfer: <Transfer details={details?.data ?? null} queue={queue} busy={busy}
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
