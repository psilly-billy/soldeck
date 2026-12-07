'use client';

/**
 * "Backups of deleted databases": final backups Soldeck asked Cloud SQL to keep when it deleted a
 * database, and any other backup Cloud SQL kept after its instance was deleted. They belong to the
 * project, not to an environment. Deleting one needs cloudsql.backupRuns.delete on the Google
 * account and the deleted instance's name typed in. Restoring is
 * done with gcloud or the Google Cloud console; the exact command is shown per backup.
 */
import { useCallback, useEffect, useId, useState, type FormEvent } from 'react';
import { Archive, LoaderCircle, RefreshCw } from 'lucide-react';
import { RelativeTime } from '@/components/relative-time';
import { Button } from '@/components/ui/button';
import { useProjectAccess } from '@/components/project-access';
import { GatedButton } from '@/components/ui/gated-button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { errorMessage, fetchJson, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import type { RetainedDatabaseBackup } from '../../../../../packages/core/src/database-deletion';
import { CodeBlock, InlineAlert, Panel, ScopeTag, SectionHeader } from './primitives';

export type DeletedDatabaseBackup = RetainedDatabaseBackup & { restoreCommand: string };

const TYPE_LABELS: Record<string, string> = {
  FINAL: 'Final backup', AUTOMATED: 'Automated backup', ON_DEMAND: 'On-demand backup',
};

export function backupTypeLabel(type: string) {
  return TYPE_LABELS[type] ?? 'Backup';
}

export function formatBackupSize(bytes: number | null): string | null {
  if (bytes === null) return null;
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${unit === 0 ? value : value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

function DeleteBackupDialog({ backup, targetId, onClose, onDeleted }: {
  backup: DeletedDatabaseBackup | null; targetId: string; onClose: () => void; onDeleted: (backupId: string) => void;
}) {
  const [typed, setTyped] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const inputId = useId();
  const [shown, setShown] = useState(backup);
  if (backup && backup !== shown) {
    setShown(backup);
    setTyped('');
    setError('');
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!shown || pending || typed !== shown.instanceName) return;
    setPending(true);
    setError('');
    try {
      await sendWithOverrides(`/api/cloud-targets/${encodeURIComponent(targetId)}/deleted-database-backups/${encodeURIComponent(shown.id)}`,
        { instanceNameConfirmation: typed }, { method: 'DELETE' });
      onDeleted(shown.id);
      onClose();
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setError(errorMessage(failure, 'Could not delete this backup. Try again.'));
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={backup !== null} onOpenChange={open => { if (!open && !pending) onClose(); }}>
      <DialogContent>
        {shown && (
          <form onSubmit={event => void submit(event)} className="grid min-w-0 gap-4">
            <DialogHeader>
              <DialogTitle className="break-words">
                Delete this backup of <span className="font-mono">{shown.instanceName}</span>?
              </DialogTitle>
              <DialogDescription>
                The database {shown.instanceName} no longer exists, so this may be the last copy of its data. A deleted
                backup cannot be recovered.
              </DialogDescription>
            </DialogHeader>
            <div className="grid gap-1.5">
              <label htmlFor={inputId} className="block text-[13px] font-medium text-foreground">
                Type <span className="select-all break-words font-mono font-semibold">{shown.instanceName}</span> to confirm
              </label>
              <Input
                id={inputId} value={typed} onChange={event => setTyped(event.target.value)} disabled={pending}
                autoComplete="off" autoCapitalize="none" spellCheck={false} className="font-mono text-[13px] md:text-[13px]"
              />
            </div>
            {error && <InlineAlert title="The backup was not deleted">{error}</InlineAlert>}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={pending} onClick={onClose}>Cancel</Button>
              <Button type="submit" variant="destructive" disabled={pending || typed !== shown.instanceName} aria-busy={pending || undefined}>
                {pending && <LoaderCircle className="animate-spin" aria-hidden="true" />}
                {pending ? 'Deleting…' : 'Delete backup'}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function DeletedDatabaseBackups({ targetId, disconnected, hideWhenEmpty = false }: {
  targetId: string;
  disconnected?: boolean;
  /** On the combined resource list the section only appears when there is a kept backup to show. */
  hideWhenEmpty?: boolean;
}) {
  const [backups, setBackups] = useState<DeletedDatabaseBackup[] | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [deleting, setDeleting] = useState<DeletedDatabaseBackup | null>(null);
  const { gate } = useProjectAccess();
  const deleteReason = disconnected
    ? 'Reconnect this GCP project from Projects to delete a backup.'
    : gate('cloudsql.backupRuns.delete');

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError('');
    try {
      const result = await fetchJson<{ backups: DeletedDatabaseBackup[] }>(
        `/api/cloud-targets/${encodeURIComponent(targetId)}/deleted-database-backups`, { signal });
      setBackups(result.backups);
    } catch (failure) {
      if (signal?.aborted) return;
      setError(errorMessage(failure, 'Could not list the backups of deleted databases.'));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [targetId]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  if (hideWhenEmpty && !backups?.length) return null;

  return (
    <section className="grid gap-3" aria-label="Backups of deleted databases">
      <SectionHeader
        title="Backups of deleted databases"
        count={backups?.length}
        tag={<ScopeTag>Project</ScopeTag>}
        icon={<Archive size={15} className="text-muted-foreground" aria-hidden="true" />}
        description="Backups Cloud SQL kept after their database was deleted. Each one stays until it expires or you delete it."
        actions={(
          <Button type="button" size="sm" variant="outline" onClick={() => void load()} disabled={loading} aria-busy={loading || undefined}>
            <RefreshCw className={loading ? 'animate-spin' : undefined} aria-hidden="true" />
            Refresh
          </Button>
        )}
      />
      <Panel className="grid gap-3 p-4 text-[13px]">
        {error && <InlineAlert tone="warning">{error}</InlineAlert>}
        {!error && backups === null && <p className="text-muted-foreground">Loading…</p>}
        {backups !== null && backups.length === 0 && (
          <p className="text-muted-foreground">There are no backups of deleted databases in this project.</p>
        )}
        {backups !== null && backups.length > 0 && (
          <ul className="grid divide-y divide-border">
            {backups.map(backup => {
              const size = formatBackupSize(backup.sizeBytes);
              return (
                <li key={backup.id} className="grid min-w-0 gap-2 py-3 first:pt-0 last:pb-0" data-retained-backup={backup.id}>
                  <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="break-all font-mono font-medium text-foreground">{backup.instanceName}</p>
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        {backupTypeLabel(backup.type)}
                        {backup.takenAt && <> · taken <RelativeTime value={backup.takenAt} /></>}
                        {backup.instanceDeletedAt && <> · database deleted <RelativeTime value={backup.instanceDeletedAt} /></>}
                        {size && <> · {size}</>}
                      </p>
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        {backup.expiresAt
                          ? <>Expires <RelativeTime value={backup.expiresAt} mode="stamp" /></>
                          : 'Kept until you delete it'}
                        {backup.state !== 'SUCCESSFUL' && <> · {backup.state.toLowerCase().replace(/_/g, ' ')}</>}
                      </p>
                    </div>
                    <GatedButton type="button" size="sm" variant="ghost" reason={deleteReason} onClick={() => setDeleting(backup)}>
                      Delete
                    </GatedButton>
                  </div>
                  <details className="text-xs text-muted-foreground">
                    <summary className="cursor-pointer select-none">How to restore</summary>
                    <div className="mt-2 grid gap-2">
                      <p>
                        Soldeck does not restore these backups itself. Run this with gcloud (or use Cloud SQL, Backups in the
                        Google Cloud console), with a new name in place of NEW_INSTANCE_NAME. The restored database is a new
                        instance; it shows in Soldeck as Existing in GCP.
                      </p>
                      <CodeBlock text={backup.restoreCommand} label="Restore command" />
                    </div>
                  </details>
                </li>
              );
            })}
          </ul>
        )}
      </Panel>
      <DeleteBackupDialog
        backup={deleting} targetId={targetId} onClose={() => setDeleting(null)} onDeleted={id => setBackups(current => current?.filter(item => item.id !== id) ?? current)}
      />
    </section>
  );
}
