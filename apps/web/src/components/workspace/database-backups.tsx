'use client';

import { useEffect, useId, useState } from 'react';
import {
  type Application,
  type CloudTarget,
  type DatabaseBackupRecord,
  type Environment,
  type LiveDatabaseBackup,
  type ManagedResource,
  defaultDiskGrowthLimitGb,
} from '@soldeck/core';
import { BackupConfirmDialog, backupStoppedReason } from '@/components/databases/backup-confirm';
import { RelativeTime } from '@/components/relative-time';
import { useSensitivePreferences } from '@/components/sensitive';
import { maskProjectText } from '@/lib/sensitive-preferences';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { errorMessage, fetchJson } from '@/lib/api';
import {
  buildCloneRequestPayload,
  buildRestoreRequestPayload,
  buildBackupDeleteRequestPayload,
  backupDeleteConfirmationMatches,
  isDeletableBackup,
  describeRecoveryWindow,
  backupDisplayName,
  formatBackupTypeLabel,
  formatRestoreConfirmationSummary,
  mergeDatabaseBackups,
  type BackupDisplayItem,
  type CloneMode,
} from './database-manage-model';
import { humanizeStatus, type WorkspaceResource } from './model';
import { Field, InlineAlert, StatusPill } from './primitives';
import { statusFromStructuralResource } from './resource-status';
import { useWorkspace } from './workspace-context';
import { type InstanceDetails, type QueueOperation, Section } from './database-panel-parts';

const instanceNamePattern = '[a-z]([a-z0-9\\-]{0,61}[a-z0-9])?';

export function Backups({ data, liveBackups, liveBackupsError, sourceProjectId, details, resource, queue, busy }: {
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
  const { hideProjectIds } = useSensitivePreferences();
  const projectEnvironments = environments && environments.length > 0 ? environments : [environment];
  const siblingEnvironments = projectEnvironments.filter(item => item.id !== environment.id);
  const siblingEnvKey = siblingEnvironments.map(item => item.id).join(',');

  const [siblingRestoreTargets, setSiblingRestoreTargets] = useState<
    Array<{ resource: WorkspaceResource; environmentId: string; environmentName: string }>
  >([]);
  const [cloneEnvChoices, setCloneEnvChoices] = useState<Array<{ id: string; label: string; projectId: string }>>(() =>
    projectEnvironments.map(env => ({ id: env.id, label: `${cloudTarget.projectId} / ${env.name}`, projectId: cloudTarget.projectId })),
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
    const fallback = projectEnvironments.map(env => ({ id: env.id, label: `${cloudTarget.projectId} / ${env.name}`, projectId: cloudTarget.projectId }));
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
      const extras: Array<{ id: string; label: string; projectId: string }> = [];
      for (const env of envLists.flat()) {
        if (seen.has(env.id)) continue;
        const targetInfo = targetById.get(env.cloudTargetId);
        if (!targetInfo) continue;
        if (resource.region && targetInfo.defaultRegion && targetInfo.defaultRegion !== resource.region) continue;
        seen.add(env.id);
        extras.push({ id: env.id, label: `${targetInfo.projectId} / ${env.name}`, projectId: targetInfo.projectId });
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
                <NativeSelectOption key={choice.id} value={choice.id}>{hideProjectIds ? maskProjectText(choice.label, choice.projectId) : choice.label}</NativeSelectOption>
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
