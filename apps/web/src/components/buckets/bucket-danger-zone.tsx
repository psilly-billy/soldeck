'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { LoaderCircle, ShieldCheck, Trash2 } from 'lucide-react';
import { useWaitingForWorker, waitingLabel, WorkerWaitNote } from '@/components/worker-status';
import {
  softDeleteRetentionSeconds,
  type BucketDeleteProgress, type BucketDetail, type BucketObservation, type ExternalResourceDeleteAccepted,
  type OperationRecord, type StructuralChange,
} from '@soldeck/core';
import { Button } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { Input } from '@/components/ui/input';
import { Sensitive, SensitiveProjectText } from '@/components/sensitive';
import { InlineAlert, Panel, StatusPill } from '@/components/workspace/primitives';
import { errorMessage, fetchJson, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import { plainMessage } from '@/lib/plain-messages';
import { workspaceHref } from '@/lib/workspace-urls';
import { ExternalDeleteDialog, LeaveWhenDeleted } from '@/components/workspace/external-delete-dialog';
import { deleteActionLabel } from '@/components/workspace/model';
import { formatSampledBytes } from './bucket-observation';
import { bucketDeletionRecovery } from './bucket-recovery';

const POLL_MS = 2500;
const ACTIVE_OP_STATUSES = new Set(['queued', 'awaiting_confirmation', 'running']);
const ACTIVE_CHANGE_STATUSES = new Set(['planning', 'awaiting_confirmation', 'applying']);
const PHASE_LABELS: Record<string, string> = {
  validating: 'Checking the bucket', emptying: 'Deleting files', deleting_bucket: 'Deleting the bucket', verifying: 'Confirming',
};
const CHANGE_STATUS_LABELS: Record<string, string> = {
  planning: 'Planning', awaiting_confirmation: 'Waiting for your approval', applying: 'Deleting', succeeded: 'Deleted',
  failed: 'Failed', recovery_required: 'Needs recovery', cancelled: 'Cancelled', expired: 'Expired',
  discarded: 'Discarded',
};

function readProgress(operation: OperationRecord): BucketDeleteProgress | null {
  const result = operation.result as Partial<BucketDeleteProgress> | null;
  if (!result || typeof result !== 'object' || typeof result.phase !== 'string') return null;
  return {
    phase: result.phase as BucketDeleteProgress['phase'],
    deletedGenerationCount: typeof result.deletedGenerationCount === 'number' ? result.deletedGenerationCount : 0,
    deletedBytes: typeof result.deletedBytes === 'string' ? result.deletedBytes : '0',
    partialDeletion: Boolean(result.partialDeletion),
    errorCode: typeof result.errorCode === 'string' ? result.errorCode : null,
  };
}

/** The id of the typed-name field of a Managed bucket's removal, which the header menu focuses. */
export const BUCKET_REMOVE_CONFIRMATION_ID = 'bucket-remove-confirmation';

export function BucketDangerZone({
  detail,
  observation,
  observationError,
  onMutated,
  deleteReason,
  externalDialog,
}: {
  detail: BucketDetail;
  observation: BucketObservation | null;
  observationError: string;
  onMutated: () => void;
  /**
   * Why the bucket cannot be deleted (the Google account lacks storage.buckets.delete, or the
   * server's reason), or null.
   */
  deleteReason: string | null;
  /** Whether the deletion dialog of a bucket Soldeck did not create is open, when the page controls it (its header menu opens it too). */
  externalDialog?: { open: boolean; setOpen: (open: boolean) => void };
}) {
  // Managed bucket state
  const [managedConfirm, setManagedConfirm] = useState('');
  const [managedSubmitting, setManagedSubmitting] = useState(false);
  const [managedError, setManagedError] = useState('');
  const [managedDeleted, setManagedDeleted] = useState(false);
  const [activeChange, setActiveChange] = useState<StructuralChange | null>(null);
  const [protectedConfirm, setProtectedConfirm] = useState('');
  const [confirmingPlan, setConfirmingPlan] = useState(false);

  // External bucket state
  const [ownDialogOpen, setOwnDialogOpen] = useState(false);
  const externalDialogOpen = externalDialog?.open ?? ownDialogOpen;
  const setExternalDialogOpen = externalDialog?.setOpen ?? setOwnDialogOpen;
  const [activeOperation, setActiveOperation] = useState<OperationRecord | null>(null);
  const [correlationId, setCorrelationId] = useState<string | null>(null);
  const [pollError, setPollError] = useState('');
  // A step the worker carries out (planning, deleting) waits while the worker is not running.
  const changeWaiting = useWaitingForWorker(activeChange?.status === 'planning' || activeChange?.status === 'applying');
  const operationWaiting = useWaitingForWorker(activeOperation?.status === 'queued' || activeOperation?.status === 'running');

  const retentionLocked = observation?.retentionPolicy?.isLocked === true;
  // What is true after the deletion: restorable for the soft-delete retention, or gone for good.
  const recovery = bucketDeletionRecovery(observation ? softDeleteRetentionSeconds(observation.softDeletePolicy) : null);
  // Approving the removal deletes the bucket: it needs the same permission as starting it.
  const approveReason = deleteReason;
  const canDelete = deleteReason === null;
  // A bucket that is part of Soldeck (its records, or another system bucket) can still be deleted:
  // the typed name stays, and the server asks "Are you sure?" with what would be lost. The
  // warnings it will ask about are shown here first.
  const warnings = detail.capability.warnings ?? [];
  const systemCaution = warnings.length > 0 || detail.system ? (
    <InlineAlert tone="warning" title={detail.system ? `Part of Soldeck: ${detail.system.label}` : 'Before you delete'}>
      <div className="grid gap-1" data-testid="bucket-delete-warnings">
        {warnings.length > 0
          ? warnings.map(warning => <p key={warning.code}>{warning.message}</p>)
          : <p>{detail.system?.reason}</p>}
        <p>You can still delete it. Soldeck asks you to confirm first.</p>
      </div>
    </InlineAlert>
  ) : null;

  // Poll active managed structural change so Protected confirmation works standalone.
  useEffect(() => {
    if (!activeChange || !detail.environment || !ACTIVE_CHANGE_STATUSES.has(activeChange.status)) return;
    const envId = detail.environment.id;
    const changeId = activeChange.id;
    let cancelled = false;
    const timer = setInterval(() => {
      void fetchJson<{ changes: StructuralChange[] }>(`/api/environments/${encodeURIComponent(envId)}/changes`)
        .then(payload => {
          if (cancelled) return;
          const match = payload.changes.find(item => item.id === changeId);
          if (match) {
            setActiveChange(match);
            if (!ACTIVE_CHANGE_STATUSES.has(match.status)) onMutated();
          }
        })
        .catch(() => undefined);
    }, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [activeChange, detail.environment, onMutated]);

  // Poll active external bucket delete operation.
  useEffect(() => {
    if (!activeOperation || !ACTIVE_OP_STATUSES.has(activeOperation.status)) return;
    const opId = activeOperation.id;
    let cancelled = false;
    const timer = setInterval(() => {
      void fetchJson<OperationRecord>(`/api/operations/${encodeURIComponent(opId)}`)
        .then(updated => {
          if (cancelled) return;
          setPollError('');
          setActiveOperation(updated);
          if (!ACTIVE_OP_STATUSES.has(updated.status)) onMutated();
        })
        .catch(err => {
          if (!cancelled) setPollError(errorMessage(err, 'Could not refresh operation status.'));
        });
    }, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [activeOperation, onMutated]);

  async function submitManagedDelete(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!detail.environment || managedSubmitting || managedConfirm !== detail.bucketName) return;
    if (detail.provisioned && retentionLocked) return;
    setManagedSubmitting(true);
    setManagedError('');
    try {
      const response = await sendWithOverrides<{ deleted?: boolean; change?: StructuralChange }>(
        `/api/environments/${encodeURIComponent(detail.environment.id)}/buckets?resourceId=${encodeURIComponent(detail.resourceId)}`,
        { bucketNameConfirmation: managedConfirm },
        { method: 'DELETE' },
      );
      if (response.deleted) {
        setManagedDeleted(true);
        setManagedConfirm('');
        onMutated();
      } else if (response.change) {
        setActiveChange(response.change);
        setManagedConfirm('');
      }
    } catch (err) {
      if (isOverrideCancelled(err)) return;
      setManagedError(errorMessage(err, `Could not delete bucket ${detail.bucketName}.`));
    } finally {
      setManagedSubmitting(false);
    }
  }

  async function confirmManagedPlan(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeChange || !detail.environment || confirmingPlan || approveReason || protectedConfirm !== detail.environment.name) return;
    setConfirmingPlan(true);
    setManagedError('');
    try {
      const updated = await sendWithOverrides<StructuralChange>(
        `/api/changes/${encodeURIComponent(activeChange.id)}/confirm`,
        // The step this panel shows and its token: a stale panel cannot approve a newer preview.
        {
          step: activeChange.awaitingSetup ? 'records_bucket' : 'change',
          previewToken: activeChange.previewToken ?? '',
          confirmationText: protectedConfirm,
        },
      );
      setActiveChange(updated);
      setProtectedConfirm('');
    } catch (err) {
      if (isOverrideCancelled(err)) return;
      setManagedError(errorMessage(err, 'Could not confirm the deletion.'));
    } finally {
      setConfirmingPlan(false);
    }
  }

  // The dialog hands the accepted deletion to this panel, which shows its progress in detail.
  function handleExternalAccepted(accepted: ExternalResourceDeleteAccepted) {
    setActiveOperation(accepted.operation);
    setCorrelationId(accepted.operation.id);
    setPollError('');
    setExternalDialogOpen(false);
  }

  if (detail.origin === 'managed') {
    const canStartManagedDelete =
      canDelete &&
      detail.environment !== null &&
      managedConfirm === detail.bucketName &&
      !managedSubmitting &&
      !(detail.provisioned && retentionLocked);

    return (
      <Panel className="grid gap-4 border-destructive/30 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-destructive">
            <Trash2 className="size-4" aria-hidden="true" />
            Delete bucket
          </h2>
          {detail.environment?.protectionTier === 'protected' && (
            <StatusPill tone="warning">Protected Environment</StatusPill>
          )}
        </div>

        {systemCaution}

        <ul className="grid gap-1.5 text-xs leading-relaxed text-muted-foreground">
          <li>
            Deleting the bucket also deletes every file in it, including older versions of files.
          </li>
          <li>{recovery}</li>
          {detail.provisioned && observation?.versioning.enabled && (
            <li>File versioning is on: older versions of files are removed too.</li>
          )}
          {detail.provisioned && observation?.objects.hasObjects === true && (
            <li className="text-foreground">This bucket held files when Soldeck last looked. When you delete it, Soldeck counts them again and asks you to confirm the number.</li>
          )}
          {detail.provisioned && (observationError || observation?.objects.status === 'unavailable') && (
            <li className="text-warning">
              Soldeck could not see what is in this bucket. That does not mean it is empty: Soldeck looks again when you delete it, and asks before deleting any files.
            </li>
          )}
        </ul>

        {detail.provisioned && retentionLocked && (
          <InlineAlert tone="danger" title="Locked retention policy blocks deletion">
            This bucket has a locked retention policy. Soldeck can&apos;t delete it while the retention lock is active.
          </InlineAlert>
        )}

        {deleteReason && (
          <InlineAlert tone="warning" title="Bucket deletion unavailable">{deleteReason}</InlineAlert>
        )}
        {/* The action stays visible, disabled with the same reason (for example a missing GCP permission). */}
        {deleteReason && !managedDeleted && (
          <div>
            <GatedButton type="button" size="sm" variant="destructive" reason={deleteReason}>
              Delete bucket
            </GatedButton>
          </div>
        )}

        {managedDeleted && (
          <InlineAlert tone="success" title="Bucket deleted">
            Deleted unprovisioned bucket <code className="font-mono"><SensitiveProjectText text={detail.bucketName} projectId={detail.target.projectId} /></code> from {detail.environment?.name}.
          </InlineAlert>
        )}

        {activeChange && (
          <div className="grid gap-3 rounded-xl border border-border bg-muted/20 p-4 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-foreground">Deletion</span>
              <StatusPill
                tone={
                  activeChange.status === 'succeeded' ? 'success'
                    : activeChange.status === 'discarded' ? 'neutral'
                    : activeChange.status === 'failed' || activeChange.status === 'recovery_required' ? 'danger'
                      : activeChange.status === 'awaiting_confirmation' || changeWaiting ? 'warning'
                        : 'progress'
                }
              >
                {waitingLabel(CHANGE_STATUS_LABELS[activeChange.status] ?? activeChange.status, changeWaiting)}
              </StatusPill>
            </div>
            {changeWaiting && <WorkerWaitNote />}
            {activeChange.errorMessage && (
              <InlineAlert tone="danger" title="Deletion failed">{plainMessage(activeChange.errorMessage)}</InlineAlert>
            )}
            {activeChange.status === 'awaiting_confirmation' && detail.environment && (
              <form onSubmit={event => void confirmManagedPlan(event)} className="grid gap-2.5">
                <p className="flex items-center gap-1.5 text-foreground">
                  <ShieldCheck className="size-3.5 text-warning" aria-hidden="true" />
                  Type <code className="font-mono">{detail.environment.name}</code> to approve this deletion.
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    aria-label={`Type ${detail.environment.name} to confirm the deletion`}
                    value={protectedConfirm}
                    disabled={confirmingPlan || approveReason !== null}
                    className="max-w-xs font-mono text-xs"
                    onChange={event => setProtectedConfirm(event.target.value)}
                  />
                  <GatedButton
                    type="submit"
                    size="sm"
                    variant="destructive"
                    reason={approveReason}
                    disabled={confirmingPlan || protectedConfirm !== detail.environment.name}
                  >
                    {confirmingPlan && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
                    Confirm deletion
                  </GatedButton>
                </div>
                {approveReason && <p className="text-muted-foreground">{approveReason}</p>}
              </form>
            )}
          </div>
        )}

        {managedError && <InlineAlert tone="danger" title="Deletion failed">{managedError}</InlineAlert>}

        {canDelete && !managedDeleted && (
          <form onSubmit={event => void submitManagedDelete(event)} className="grid gap-3 text-xs">
            <label className="grid gap-1 font-medium text-foreground">
              <span>Type <code className="font-mono"><SensitiveProjectText text={detail.bucketName} projectId={detail.target.projectId} /></code> to delete it</span>
              <Input
                id={BUCKET_REMOVE_CONFIRMATION_ID}
                aria-label={`Type ${detail.bucketName} to delete it`}
                value={managedConfirm}
                disabled={managedSubmitting || (detail.provisioned && retentionLocked)}
                autoComplete="off"
                spellCheck={false}
                className="max-w-sm font-mono text-xs"
                onChange={event => setManagedConfirm(event.target.value)}
              />
            </label>
            <div>
              <Button type="submit" size="sm" variant="destructive" disabled={!canStartManagedDelete}>
                {managedSubmitting && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
                Delete bucket
              </Button>
            </div>
          </form>
        )}
      </Panel>
    );
  }

  // External bucket Danger Zone
  const progress = activeOperation ? readProgress(activeOperation) : null;
  const opActive = activeOperation !== null && ACTIVE_OP_STATUSES.has(activeOperation.status);
  const canOpenExternalDelete = canDelete && !retentionLocked && !opActive;

  return (
    <Panel className="grid gap-4 border-destructive/30 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-destructive">
          <Trash2 className="size-4" aria-hidden="true" />
          Delete bucket from Google Cloud
        </h2>
        {detail.protectedEnvironments.length > 0 && (
          <StatusPill tone="warning">Project has a protected environment</StatusPill>
        )}
      </div>

      <p className="text-xs leading-relaxed text-muted-foreground">
        This bucket is Existing in GCP. Soldeck deletes it from <code className="font-mono text-foreground"><Sensitive value={detail.target.projectId} what="project ID" kind="project-id" /></code> in the background:
        it checks the bucket again, empties it if you allow that (every file and every older version of a file), then deletes it.
        Progress shows here, and the deletion goes on if you leave this page. {recovery}
      </p>

      {systemCaution}

      {deleteReason && (
        <InlineAlert tone="warning" title="Deletion unavailable">{deleteReason}</InlineAlert>
      )}

      {retentionLocked && (
        <InlineAlert tone="danger" title="Locked retention policy">
          This bucket has a locked retention policy and cannot be deleted through Soldeck.
        </InlineAlert>
      )}

      {activeOperation && (
        <div className="grid gap-2.5 rounded-xl border border-border bg-muted/20 p-4 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-foreground">
              Deletion operation <code className="font-mono text-[11px]">{correlationId ?? activeOperation.id}</code>
            </span>
            <StatusPill
              tone={
                activeOperation.status === 'succeeded' ? 'success'
                  : activeOperation.status === 'failed' ? 'danger'
                    : operationWaiting ? 'warning' : 'progress'
              }
            >
              {activeOperation.status === 'queued' || activeOperation.status === 'running'
                ? waitingLabel('In progress', operationWaiting)
                : activeOperation.status}
            </StatusPill>
          </div>
          {operationWaiting && <WorkerWaitNote />}

          {opActive && (
            <p className="text-muted-foreground">
              Deletion has been accepted and is still running in the background worker. Do not assume the bucket is deleted until status reaches succeeded.
            </p>
          )}

          {progress && (
            <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              <div>
                <dt className="text-muted-foreground">Phase</dt>
                <dd className="text-foreground">{PHASE_LABELS[progress.phase] ?? progress.phase}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Deleted generations</dt>
                <dd className="font-mono text-foreground">{progress.deletedGenerationCount}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Deleted bytes</dt>
                <dd className="font-mono text-foreground">{formatSampledBytes(progress.deletedBytes)}</dd>
              </div>
            </dl>
          )}

          {progress?.partialDeletion && activeOperation.status !== 'succeeded' && (
            <InlineAlert tone="warning" title="Partial object deletion occurred">
              Earlier batches may have already removed object generations from <code className="font-mono"><SensitiveProjectText text={detail.bucketName} projectId={detail.target.projectId} /></code> before this operation stopped.
              {progress.errorCode ? ` Error code: ${progress.errorCode}.` : ''}
            </InlineAlert>
          )}

          {activeOperation.status === 'failed' && (
            <InlineAlert tone="danger" title="Bucket deletion did not complete">
              {plainMessage(activeOperation.errorMessage) ?? 'The deletion failed. Refresh the bucket to see what is left.'}
            </InlineAlert>
          )}

          {activeOperation.status === 'succeeded' && (
            <LeaveWhenDeleted
              href={workspaceHref(detail.target.id, detail.environment?.id ?? null, { tab: 'resources', kind: 'bucket' })}
            />
          )}

          {activeOperation.status === 'succeeded' && (
            <InlineAlert tone="success" title="Bucket deleted">
              Bucket <code className="font-mono"><SensitiveProjectText text={detail.bucketName} projectId={detail.target.projectId} /></code> is deleted in Google Cloud. {recovery}
            </InlineAlert>
          )}

          {pollError && <InlineAlert tone="warning">{pollError}</InlineAlert>}
        </div>
      )}

      <div>
        <GatedButton
          type="button"
          size="sm"
          variant="destructive"
          reason={deleteReason
            ?? (retentionLocked ? 'This bucket has a locked retention policy.'
              : opActive ? 'A deletion is already running for this bucket.' : null)}
          disabled={!canOpenExternalDelete}
          onClick={() => setExternalDialogOpen(true)}
        >
          <Trash2 className="size-3.5" aria-hidden="true" />
          {deleteActionLabel('bucket')}
        </GatedButton>
      </div>

      <ExternalDeleteDialog
        target={externalDialogOpen
          ? { id: detail.resourceId, kind: 'bucket', name: detail.bucketName, projectId: detail.target.projectId }
          : null}
        onClose={() => setExternalDialogOpen(false)}
        onAccepted={handleExternalAccepted}
      />
    </Panel>
  );
}
