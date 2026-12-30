'use client';

/**
 * Deletes a resource Soldeck did not create (a Cloud Run service or job, a database, a secret or a
 * bucket found in the project). One dialog for every kind: it says what will be deleted and what
 * the server will ask about, takes the typed name, the backup choice for a database and the
 * "also delete the objects" tick for a bucket, then shows the deletion until Google finished.
 *
 * The server enforces all of it (`POST /api/external-resources/{id}/delete`); this dialog only
 * collects the answers. It needs no workspace provider, so detail pages can mount it too.
 */
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { CheckCircle2, LoaderCircle, Trash2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import {
  EXTERNAL_RESOURCE_DELETES, NOT_CREATED_BY_SOLDECK_MESSAGE,
  type ExternalResourceDeleteAccepted, type ExternalResourceDeletePreview, type ExternalResourceDeleteResult,
  type OperationRecord, type OverrideCode,
} from '@soldeck/core';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useProjectAccess } from '@/components/project-access';
import { GatedButton } from '@/components/ui/gated-button';
import { Input } from '@/components/ui/input';
import { Sensitive, SensitiveProjectText } from '@/components/sensitive';
import { errorMessage, fetchJson, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import { plainMessage } from '@/lib/plain-messages';
import { bucketDeletionRecovery } from '@/components/buckets/bucket-recovery';
import { backupFromChoice, DatabaseBackupChoice, INITIAL_BACKUP_CHOICE, type BackupChoiceState } from './database-backup-choice';
import { deleteActionLabel, RESOURCE_KINDS, type ResourceKind } from './model';
import { InlineAlert } from './primitives';
import { DELETE_PERMISSION } from './resource-permissions';

export type ExternalDeleteKind = Exclude<ResourceKind, 'topic' | 'alert'>;

export interface ExternalDeleteTarget {
  /** The discovered resource's id. */
  id: string;
  kind: ExternalDeleteKind;
  name: string;
  projectId: string;
}

const POLL_MS = 2500;
const ACTIVE = new Set(['queued', 'awaiting_confirmation', 'running']);

const deleteUrl = (id: string) => `/api/external-resources/${encodeURIComponent(id)}/delete`;

/** "3 objects", "more than 1,000 objects", or null when the bucket is empty or could not be read. */
function objectCountLabel(objects: NonNullable<ExternalResourceDeletePreview['bucket']>['objects']): string | null {
  if (!objects || objects.hasObjects !== true) return null;
  const count = objects.sampledObjectCount.toLocaleString('en-US');
  if (objects.truncated) return `more than ${count} objects`;
  return objects.sampledObjectCount === 1 ? '1 object' : `${count} objects`;
}

function Progress({ target, operation, onClose }: {
  target: ExternalDeleteTarget;
  operation: OperationRecord;
  onClose: () => void;
}) {
  const label = RESOURCE_KINDS[target.kind].label.toLowerCase();
  const result = operation.result as Partial<ExternalResourceDeleteResult> | null;
  const failed = operation.status === 'failed';
  const done = operation.status === 'succeeded';
  // The Delete button that had the focus is gone now: keep the focus inside the dialog.
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (document.activeElement === document.body || document.activeElement === null) close.current?.focus();
  }, [operation.status]);
  return (
    <div className="grid min-w-0 gap-4">
      <DialogHeader className="gap-3">
        <span className="grid size-9 place-items-center rounded-xl border border-border bg-muted text-muted-foreground">
          {done ? <CheckCircle2 size={16} className="text-success" aria-hidden="true" />
            : failed ? <Trash2 size={16} className="text-destructive" aria-hidden="true" />
              : <LoaderCircle size={16} className="animate-spin" aria-hidden="true" />}
        </span>
        <DialogTitle className="break-words">
          {done ? 'Deleted ' : failed ? '' : 'Deleting '}
          <SensitiveProjectText text={target.name} projectId={target.projectId} />
          {done ? '' : failed ? ' was not deleted' : '…'}
        </DialogTitle>
        <DialogDescription>
          {done
            ? (result?.alreadyGone
              ? `Google Cloud no longer had this ${label}. It is removed from Soldeck's lists.`
              : `The ${label} is gone from Google Cloud and from Soldeck's lists.`)
            : failed
              ? 'Nothing was removed from Soldeck. You can try again.'
              : target.kind === 'database'
                ? 'Google Cloud is deleting the database. This can take several minutes. You can close this and follow it on the Activity tab.'
                : 'Google Cloud is deleting it. You can close this and follow it on the Activity tab.'}
        </DialogDescription>
      </DialogHeader>
      <div aria-live="polite" className="grid gap-3">
        {done && result?.finalBackup && (
          <InlineAlert tone="success" title="Final backup kept">
            Cloud SQL keeps a final backup for {result.finalBackup.retentionDays} {result.finalBackup.retentionDays === 1 ? 'day' : 'days'}. It is listed under Resources, Databases,
            in “Backups of deleted databases”.
          </InlineAlert>
        )}
        {failed && (
          <InlineAlert tone="danger" title="Google Cloud did not delete it">
            {plainMessage(operation.errorMessage) ?? 'The deletion failed. Check it in Google Cloud, then delete it again.'}
          </InlineAlert>
        )}
      </div>
      <DialogFooter className="mt-1">
        <Button ref={close} type="button" variant="outline" onClick={onClose}>{done || failed ? 'Close' : 'Close and keep deleting'}</Button>
      </DialogFooter>
    </div>
  );
}

/**
 * Leaves a detail page once its resource is gone: the page would otherwise keep showing something
 * that no longer exists. Render it only after the deletion succeeded.
 */
export function LeaveWhenDeleted({ href }: { href: string }) {
  const router = useRouter();
  useEffect(() => { router.push(href); }, [router, href]);
  return null;
}

function DeleteForm({ target, pending, setPending, onClose, onAccepted, onFinished, doneHref }: {
  target: ExternalDeleteTarget;
  pending: boolean;
  setPending: (pending: boolean) => void;
  onClose: () => void;
  onAccepted?: (accepted: ExternalResourceDeleteAccepted) => void;
  onFinished?: (operation: OperationRecord) => void;
  doneHref?: string;
}) {
  const [preview, setPreview] = useState<ExternalResourceDeletePreview | null>(null);
  const [loadError, setLoadError] = useState('');
  const [typed, setTyped] = useState('');
  const [backupChoice, setBackupChoice] = useState<BackupChoiceState>(INITIAL_BACKUP_CHOICE);
  const [deleteObjects, setDeleteObjects] = useState(false);
  const [error, setError] = useState('');
  const [operation, setOperation] = useState<OperationRecord | null>(null);
  const inputId = useId();
  const label = RESOURCE_KINDS[target.kind].label.toLowerCase();

  useEffect(() => {
    const controller = new AbortController();
    fetchJson<ExternalResourceDeletePreview>(deleteUrl(target.id), { signal: controller.signal })
      .then(setPreview)
      .catch(failure => {
        if (!controller.signal.aborted) setLoadError(errorMessage(failure, `Could not check ${target.name}. Try again.`));
      });
    return () => controller.abort();
  }, [target.id, target.name]);

  // Follow the deletion until Google finished.
  const operationId = operation?.id ?? null;
  const active = operation !== null && ACTIVE.has(operation.status);
  useEffect(() => {
    if (!operationId || !active) return;
    let cancelled = false;
    const timer = setInterval(() => {
      void fetchJson<OperationRecord>(`/api/operations/${encodeURIComponent(operationId)}`)
        .then(updated => {
          if (cancelled) return;
          setOperation(updated);
          if (!ACTIVE.has(updated.status)) onFinished?.(updated);
        })
        .catch(() => undefined);
    }, POLL_MS);
    return () => { cancelled = true; clearInterval(timer); };
  }, [operationId, active, onFinished]);

  if (operation) {
    return (
      <>
        <Progress target={target} operation={operation} onClose={onClose} />
        {doneHref && operation.status === 'succeeded' && <LeaveWhenDeleted href={doneHref} />}
      </>
    );
  }

  const replicaOf = preview?.database?.replicaOf ?? null;
  const needsBackupChoice = target.kind === 'database' && preview !== null && !replicaOf;
  const backup = needsBackupChoice ? backupFromChoice(backupChoice) : null;
  const objects = preview?.bucket?.objects ?? null;
  const countLabel = objectCountLabel(objects);
  // A bucket Soldeck could not look into may still hold objects: offer the tick, never assume empty.
  const mayHoldObjects = target.kind === 'bucket' && preview !== null && (objects === null || objects.hasObjects !== false);
  const retentionLocked = preview?.bucket?.retentionLocked === true;
  const blocker = preview?.blocker?.message ?? (retentionLocked ? 'This bucket has a locked retention policy, so Google will not delete it.' : null);
  const extraWarnings = (preview?.warnings ?? []).filter(warning => warning.code !== 'not_created_by_soldeck');
  const ownWarning = preview?.warnings.find(warning => warning.code === 'not_created_by_soldeck')?.message ?? NOT_CREATED_BY_SOLDECK_MESSAGE;
  const ready = preview !== null && !blocker && typed === target.name && (!needsBackupChoice || backup !== null) &&
    (!mayHoldObjects || deleteObjects || objects === null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !ready || !preview) return;
    setPending(true);
    setError('');
    // What this dialog showed and the user confirmed by typing the name. Anything else the server
    // raises (for example deleting without a final backup) is asked about separately.
    const confirmOverrides: OverrideCode[] = [...new Set([
      ...preview.warnings.map(warning => warning.code),
      ...(deleteObjects ? ['not_empty' as const] : []),
    ])];
    try {
      const accepted = await sendWithOverrides<ExternalResourceDeleteAccepted>(deleteUrl(target.id), {
        nameConfirmation: typed,
        ...(backup ? { backup } : {}),
        ...(deleteObjects ? { deleteObjects: true } : {}),
        confirmOverrides,
      });
      onAccepted?.(accepted);
      setOperation(accepted.operation);
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setError(errorMessage(failure, `Could not delete this ${label}. Try again.`));
    } finally {
      setPending(false);
    }
  }

  let dataNote: ReactNode = null;
  if (target.kind === 'database' && replicaOf) {
    dataNote = <p className="text-xs leading-relaxed text-muted-foreground">This is a read replica of {replicaOf}. Its data stays in {replicaOf}, so no final backup is taken.</p>;
  } else if (target.kind === 'database' && preview?.database?.deletionProtection) {
    dataNote = (
      <InlineAlert tone="warning" title="Deletion protection is on">
        Google Cloud will refuse to delete this database while deletion protection is on. Soldeck does not switch it off.
        Turn it off in Google Cloud first.
      </InlineAlert>
    );
  }

  return (
    <form onSubmit={event => void submit(event)} className="grid min-w-0 gap-4">
      <DialogHeader className="gap-3">
        <span className="grid size-9 place-items-center rounded-xl border border-destructive/25 bg-destructive/10 text-destructive">
          <Trash2 size={16} aria-hidden="true" />
        </span>
        <DialogTitle className="break-words">
          Delete {label} <span className="font-mono"><SensitiveProjectText text={target.name} projectId={target.projectId} /></span>?
        </DialogTitle>
        <DialogDescription>
          This deletes {EXTERNAL_RESOURCE_DELETES[target.kind]} from{' '}
          <span className="break-words font-mono text-foreground"><Sensitive value={target.projectId} what="project ID" kind="project-id" /></span>, using your Google account.
          {' '}{target.kind === 'bucket'
            // Soft delete can bring a bucket back for a while: say so, with this bucket's own retention.
            ? bucketDeletionRecovery(preview?.bucket ? preview.bucket.softDeleteRetentionSeconds : null)
            : 'This cannot be undone.'}
        </DialogDescription>
      </DialogHeader>

      <InlineAlert tone="warning" title="Soldeck didn't create this">
        <div className="grid gap-1" data-testid="external-delete-warnings">
          <p>{ownWarning}</p>
          {extraWarnings.map(warning => <p key={warning.code}>{warning.message}</p>)}
        </div>
      </InlineAlert>

      {loadError && <InlineAlert title="Could not check this resource">{loadError}</InlineAlert>}
      {!preview && !loadError && (
        <p className="flex items-center gap-2 text-[13px] text-muted-foreground">
          <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />Checking what will be deleted…
        </p>
      )}

      {needsBackupChoice && <DatabaseBackupChoice value={backupChoice} onChange={setBackupChoice} disabled={pending} />}
      {dataNote}

      {target.kind === 'bucket' && preview && (
        mayHoldObjects ? (
          <label className="flex min-w-0 items-start gap-2.5 rounded-xl border border-border px-3 py-2.5 text-[13px] has-[:checked]:border-destructive/40 has-[:checked]:bg-destructive/[0.04]">
            <input
              type="checkbox" className="mt-1 shrink-0" checked={deleteObjects} disabled={pending}
              onChange={event => setDeleteObjects(event.target.checked)}
            />
            <span className="grid min-w-0 gap-1">
              <span className="font-medium text-foreground">
                {countLabel ? `Also delete the ${countLabel} in it` : 'Also delete everything in it'}
              </span>
              <span className="text-muted-foreground">
                {countLabel
                  ? 'A bucket with objects cannot be deleted. Ticking this deletes every object first, older versions included.'
                  : 'Soldeck could not look inside this bucket. If it holds objects, ticking this deletes them first, older versions included.'}
              </span>
            </span>
          </label>
        ) : (
          <p className="text-xs leading-relaxed text-muted-foreground">This bucket is empty.</p>
        )
      )}

      {blocker && <InlineAlert tone="warning" title="This cannot be deleted right now">{blocker}</InlineAlert>}

      <div className="grid gap-1.5">
        {/* `block` overrides the global grid layout for labels, which would stack these words. */}
        <label htmlFor={inputId} className="block text-[13px] font-medium text-foreground">
          Type <span className="select-all break-words font-mono font-semibold"><SensitiveProjectText text={target.name} projectId={target.projectId} /></span> to confirm
        </label>
        <Input
          id={inputId} value={typed} onChange={event => setTyped(event.target.value)} disabled={pending}
          autoComplete="off" autoCapitalize="none" spellCheck={false} className="font-mono text-[13px] md:text-[13px]"
        />
      </div>

      {error && <InlineAlert title={`${target.name} was not deleted`}>{error}</InlineAlert>}

      <DialogFooter className="mt-1">
        <Button type="button" variant="outline" disabled={pending} onClick={onClose}>Cancel</Button>
        <Button type="submit" variant="destructive" disabled={pending || !ready} aria-busy={pending || undefined}>
          {pending && <LoaderCircle className="animate-spin" aria-hidden="true" />}
          {pending ? 'Starting…' : `Delete ${label}`}
        </Button>
      </DialogFooter>
    </form>
  );
}

/**
 * The confirmation for deleting a resource Soldeck did not create. `target` null means closed.
 * `onAccepted` runs when the server accepted the deletion, `onFinished` when it ended (either way).
 * With `doneHref` (a detail page), the visitor is taken there once the resource is gone.
 */
export function ExternalDeleteDialog({ target, onClose, onAccepted, onFinished, doneHref }: {
  target: ExternalDeleteTarget | null;
  onClose: () => void;
  onAccepted?: (accepted: ExternalResourceDeleteAccepted) => void;
  onFinished?: (operation: OperationRecord) => void;
  doneHref?: string;
}) {
  const [pending, setPending] = useState(false);
  // Keep the last target while the dialog animates out; a new ask starts with an empty form.
  // The ask is known by the resource's id, not by the object: a caller that builds the target again on
  // every render (the workspace does, on each refresh) must not empty the form or lose the progress
  // of a deletion that is running (seen live).
  const targetId = target?.id ?? null;
  const [session, setSession] = useState({ targetId, shown: target, id: 0 });
  if (targetId !== session.targetId) {
    setSession({ targetId, shown: target ?? session.shown, id: target ? session.id + 1 : session.id });
  }
  return (
    <Dialog open={target !== null} onOpenChange={open => { if (!open && !pending) onClose(); }}>
      <DialogContent>
        {session.shown && (
          <DeleteForm
            key={session.id} target={session.shown} pending={pending} setPending={setPending}
            onClose={onClose} onAccepted={onAccepted} onFinished={onFinished} doneHref={doneHref}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * Why the Google account cannot delete this resource from here, or null. Only two things stop it:
 * the account lacks the delete permission, or the project is disconnected (Soldeck cannot reach
 * Google for it at all). The danger-zone card and the header menu item share it.
 */
export function useExternalDeleteReason(kind: ExternalDeleteKind, access: { cloudTargetId: string; project: string }, disconnected = false) {
  const { gate } = useProjectAccess(access);
  return disconnected ? 'Reconnect this project to delete its resources.' : gate(DELETE_PERMISSION[kind]);
}

/** The "Delete <kind> from Google Cloud" card for a detail page's danger zone, with its own dialog. */
export function ExternalDeleteAction({ target, access, disconnected = false, onFinished, doneHref }: {
  target: ExternalDeleteTarget;
  /** The project whose access check answers "may this account delete it". */
  access: { cloudTargetId: string; project: string };
  disconnected?: boolean;
  onFinished?: (operation: OperationRecord) => void;
  /** Where to go once it is deleted: the Resources tab it was listed on. */
  doneHref?: string;
}) {
  const [open, setOpen] = useState(false);
  const reason = useExternalDeleteReason(target.kind, access, disconnected);
  const label = RESOURCE_KINDS[target.kind].label.toLowerCase();
  return (
    <div className="grid gap-3 rounded-2xl border border-destructive/25 bg-destructive/[0.03] p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="grid min-w-0 gap-1">
          <h3 className="text-sm font-medium text-foreground">Delete {label} from Google Cloud</h3>
          <p className="text-[13px] leading-relaxed text-muted-foreground">
            Soldeck didn&apos;t create this {label}. Deleting it removes it from Google Cloud. Soldeck asks you to confirm first.
          </p>
        </div>
        <GatedButton type="button" variant="destructive" size="sm" reason={reason} onClick={() => setOpen(true)}>
          <Trash2 className="size-3.5" aria-hidden="true" />
          {deleteActionLabel(target.kind)}
        </GatedButton>
      </div>
      {reason && <p className="text-xs leading-relaxed text-muted-foreground">{reason}</p>}
      <ExternalDeleteDialog target={open ? target : null} onClose={() => setOpen(false)} onFinished={onFinished} doneHref={doneHref} />
    </div>
  );
}
