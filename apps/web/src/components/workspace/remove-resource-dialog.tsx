'use client';

/**
 * Confirms removal of one resource. A Managed Resource is removed as a structural change: Soldeck
 * plans a destroy with OpenTofu and the live activity bar tracks it. Databases and
 * Buckets lose data, so they also require typing the resource name. A resource Soldeck did not
 * create goes to `ExternalDeleteDialog`, which deletes it in Google Cloud directly.
 */
import { useId, useState, type FormEvent } from 'react';
import { LoaderCircle, ShieldCheck, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Sensitive, SensitiveProjectText } from '@/components/sensitive';
import { errorMessage, isOverrideCancelled } from '@/lib/api';
import { RESOURCE_KINDS, type ResourceKind, type WorkspaceResource } from './model';
import { InlineAlert } from './primitives';
import { useLastPresent } from './resource-form-sheet';
import { specText } from './resource-list';
import { useWorkspace } from './workspace-context';
import { backupFromChoice, DatabaseBackupChoice, INITIAL_BACKUP_CHOICE, type BackupChoiceState } from './database-backup-choice';
import { ExternalDeleteDialog } from './external-delete-dialog';
import { alertsWatching } from '../../../../../packages/core/src/alerts';

/** What disappears from GCP, in plain words. */
const DESTROYS: Record<ResourceKind, string> = {
  service: 'its Cloud Run service, including every revision',
  job: 'its Cloud Run job and execution history',
  database: 'its Cloud SQL instance',
  secret: 'its Secret Manager secret, including every version',
  bucket: 'its Cloud Storage bucket',
  topic: 'its Pub/Sub topic, its subscriptions and their permissions',
  alert: 'its Cloud Monitoring alert policy, any uptime check and unused email notification channels',
  // Never shown: a schedule is not a Managed Resource (it goes through "Delete from Google Cloud").
  schedule: 'its Cloud Scheduler job',
};

const DATA_LOSS: Partial<Record<ResourceKind, string>> = {
  database: 'Every database in the instance is deleted, and so are its backups, also those taken from Soldeck, unless you keep them below. ' +
    'Without a kept backup the data cannot be recovered.',
  bucket: 'Soldeck deletes every object in a bucket it created, including older versions. If soft delete is on for this bucket, Google Cloud keeps the bucket and its files for its retention time (shown on the bucket page) and can restore them until then: the bucket first, which comes back empty, then its files. Otherwise this cannot be undone. Soldeck refuses to delete a bucket with a locked retention policy, before any file is deleted.',
};

function RemoveForm({ resource, pending, setPending }: {
  resource: WorkspaceResource;
  pending: boolean;
  setPending: (pending: boolean) => void;
}) {
  const { askRemove, removeOptions, removeResource, protectedEnvironment, environment, target, locked, lockReason, managed } = useWorkspace();
  const [typed, setTyped] = useState('');
  const [backupChoice, setBackupChoice] = useState<BackupChoiceState>(INITIAL_BACKUP_CHOICE);
  const [turnOff, setTurnOff] = useState(false);
  const [error, setError] = useState('');
  const inputId = useId();

  const { label } = RESOURCE_KINDS[resource.kind];
  const dataLoss = DATA_LOSS[resource.kind];
  const scheduled = resource.kind === 'job' && specText(resource.managed?.spec?.schedule) !== null;
  const watchedByAlerts = resource.origin === 'managed'
    && (resource.kind === 'service' || resource.kind === 'job' || resource.kind === 'database')
    ? alertsWatching(managed ?? [], resource.kind, resource.name)
    : [];
  const databaseBackup = resource.kind === 'database' ? backupFromChoice(backupChoice) : null;
  // Deletion protection on: one named checkbox lets Soldeck turn it off and delete in one go (the server
  // asks for it too). In a Protected environment a protected database is never deleted.
  const deletionProtected = resource.kind === 'database' && resource.provisioned && resource.managed?.appliedSpec?.deletionProtection === true;
  const confirmed = (!dataLoss || typed === resource.name) && (resource.kind !== 'database' || databaseBackup !== null)
    && (!deletionProtected || protectedEnvironment || turnOff);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || locked || !confirmed) return;
    setPending(true);
    setError('');
    try {
      const result = resource.kind === 'database' && databaseBackup
        ? await removeResource(resource, typed, databaseBackup, deletionProtected && turnOff)
        : await removeResource(resource, resource.kind === 'bucket' ? typed : undefined);
      // Whoever opened this dialog (an AI agent's proposal, for one) learns what the delete became.
      await removeOptions?.onRemoved?.(result ?? {});
      askRemove(null);
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setError(errorMessage(failure, `Could not delete this ${label.toLowerCase()}. Try again.`));
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={event => void submit(event)} className="grid min-w-0 gap-4">
      <DialogHeader className="gap-3">
        <span className="grid size-9 place-items-center rounded-xl border border-destructive/25 bg-destructive/10 text-destructive">
          <Trash2 size={16} aria-hidden="true" />
        </span>
        <DialogTitle className="break-words">
          Delete {label.toLowerCase()} <span className="font-mono"><SensitiveProjectText text={resource.name} projectId={target.projectId} /></span>?
        </DialogTitle>
        <DialogDescription>
          {resource.provisioned ? (
            <>
              Soldeck prepares a preview of the deletion, then destroys {DESTROYS[resource.kind]}
              {scheduled && ' and its Cloud Scheduler trigger'}, in{' '}
              <span className="break-words font-mono text-foreground"><Sensitive value={target.projectId} what="project ID" kind="project-id" /></span>.
              {/* The data-loss warning below says what can and cannot come back (a bucket may, from soft delete). */}
              {!dataLoss && ' This cannot be undone.'}
            </>
          ) : (
            <>
              This {label} has not finished provisioning in GCP. Soldeck removes it from{' '}
              <span className="font-mono text-foreground">{environment.name}</span> along with anything that was created for it.
            </>
          )}
        </DialogDescription>
      </DialogHeader>

      {removeOptions?.intro}

      {dataLoss && (
        <InlineAlert tone="danger" title="This deletes data">{dataLoss}</InlineAlert>
      )}
      {resource.kind === 'database' && (
        <DatabaseBackupChoice value={backupChoice} onChange={setBackupChoice} disabled={pending} />
      )}
      {resource.kind === 'database' && backupChoice.mode === 'final_backup' && (
        <p className="text-xs leading-relaxed text-muted-foreground">
          The final backup then appears under Resources, Databases, in “Backups of deleted databases”.
        </p>
      )}
      {deletionProtected && !protectedEnvironment && (
        <label className="flex items-start gap-2 text-[13px] leading-relaxed text-foreground" data-testid="turn-off-protection">
          <input type="checkbox" className="mt-1" checked={turnOff} disabled={pending} onChange={event => setTurnOff(event.target.checked)} />
          <span>
            Database <span className="font-mono"><SensitiveProjectText text={resource.name} projectId={target.projectId} /></span> has deletion
            protection on. Turn it off and delete <span className="font-mono"><SensitiveProjectText text={resource.name} projectId={target.projectId} /></span>.
          </span>
        </label>
      )}
      {resource.kind === 'database' && resource.provisioned && protectedEnvironment && (
        <p className="text-xs leading-relaxed text-muted-foreground">
          Soldeck never deletes a database with deletion protection on in a Protected environment. Switch the environment to
          Standard first and wait for that change to apply before removing the instance.
        </p>
      )}

      <ul className="grid gap-2 text-[13px] leading-relaxed text-muted-foreground">
        {protectedEnvironment && (
          <li className="flex items-start gap-2">
            <ShieldCheck size={14} className="mt-[3px] shrink-0 text-warning" aria-hidden="true" />
            <span>
              <span className="font-medium text-foreground">{environment.name}</span> is a Protected Environment, so the
              deletion waits for your typed approval on the Activity tab before anything is deleted.
            </span>
          </li>
        )}
        {!protectedEnvironment && environment.reviewChanges === true && (
          <li className="flex items-start gap-2">
            <ShieldCheck size={14} className="mt-[3px] shrink-0 text-warning" aria-hidden="true" />
            <span data-testid="remove-waits-for-review">
              <span className="font-medium text-foreground">{environment.name}</span> reviews changes to resources, so the deletion
              waits for you to apply it on the Activity tab before anything is deleted.
            </span>
          </li>
        )}
        {watchedByAlerts.length > 0 && (
          <li className="flex items-start gap-2" data-testid="remove-watched-alerts">
            <span className="mt-[7px] size-1.5 shrink-0 rounded-full bg-muted-foreground/50" aria-hidden="true" />
            <span>
              Also removes {watchedByAlerts.length === 1 ? 'the alert' : `the ${watchedByAlerts.length} alerts`} watching this{' '}
              {label.toLowerCase()}:{' '}
              <span className="font-mono text-foreground">{watchedByAlerts.map(alert => alert.name).join(', ')}</span>.
            </span>
          </li>
        )}
        <li className="flex items-start gap-2">
          <span className="mt-[7px] size-1.5 shrink-0 rounded-full bg-muted-foreground/50" aria-hidden="true" />
          <span>Nothing else in the project is touched.</span>
        </li>
      </ul>

      {dataLoss && (
        <div className="grid gap-1.5">
          {/* `block` overrides the global grid layout for labels, which would stack these words. */}
          <label htmlFor={inputId} className="block text-[13px] font-medium text-foreground">
            Type <span className="select-all break-words font-mono font-semibold"><SensitiveProjectText text={resource.name} projectId={target.projectId} /></span> to confirm
          </label>
          <Input
            id={inputId}
            value={typed}
            onChange={event => setTyped(event.target.value)}
            disabled={pending}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            className="font-mono text-[13px] md:text-[13px]"
          />
        </div>
      )}

      {locked && (
        <InlineAlert tone="warning" title="Changes are paused">
          {lockReason} You can delete this {label.toLowerCase()} once that finishes.
        </InlineAlert>
      )}
      {error && <InlineAlert title={`${resource.name} was not deleted`}>{error}</InlineAlert>}

      <DialogFooter className="mt-1">
        <Button type="button" variant="outline" disabled={pending} onClick={() => askRemove(null)}>Cancel</Button>
        <Button
          type="submit"
          variant="destructive"
          disabled={pending || locked || !confirmed}
          aria-busy={pending || undefined}
          title={locked ? lockReason ?? undefined : undefined}
        >
          {pending && <LoaderCircle className="animate-spin" aria-hidden="true" />}
          {pending ? 'Preparing deletion…' : `Delete ${label.toLowerCase()}`}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Centered confirmation for deleting a resource. Mounted once by the workspace shell. */
export function RemoveResourceDialog() {
  const { removing: asked, askRemove, refresh, target, afterResourceRemoved } = useWorkspace();
  // An adopted Service is released first; everything else Soldeck did not create is deleted in Google Cloud.
  // Topics and alerts are only ever managed by Soldeck.
  const external = asked && asked.origin !== 'managed' && asked.kind !== 'topic' && asked.kind !== 'alert' ? asked : null;
  const removing = external ? null : asked;
  const shown = useLastPresent(removing);
  const [pending, setPending] = useState(false);
  // Asking again, even for the same resource, starts with an empty confirmation field.
  const [session, setSession] = useState({ removing, id: 0 });
  if (removing !== session.removing) setSession({ removing, id: removing ? session.id + 1 : session.id });

  return (
    <>
      <Dialog open={removing !== null} onOpenChange={open => { if (!open && !pending) askRemove(null); }}>
        <DialogContent>
          {shown && <RemoveForm key={session.id} resource={shown} pending={pending} setPending={setPending} />}
        </DialogContent>
      </Dialog>
      <ExternalDeleteDialog
        target={external && external.kind !== 'topic' && external.kind !== 'alert' ? { id: external.id, kind: external.kind, name: external.name, projectId: target.projectId } : null}
        onClose={() => askRemove(null)}
        onAccepted={() => void refresh()}
        onFinished={operation => {
          void refresh();
          // On a detail page the resource is gone now: go back to the list it was on.
          if (external && operation.status === 'succeeded') afterResourceRemoved(external);
        }}
      />
    </>
  );
}
