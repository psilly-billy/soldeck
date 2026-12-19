'use client';

/**
 * Deleting an Application: everything it has in Google Cloud, in all of its
 * environments, then Soldeck's records of it.
 *
 * The dialog first shows exactly what will be deleted (read from the server, nothing is changed),
 * asks once for everything that needs an answer (the typed name, the final-backup choice for all
 * databases, the objects inside buckets), then shows progress per resource. A deletion that stopped
 * halfway stays on the page as "Deletion incomplete" with Retry and Cancel.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { LoaderCircle, Lock, Trash2, TriangleAlert } from 'lucide-react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { useProjectAccess } from '@/components/project-access';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { GatedButton } from '@/components/ui/gated-button';
import { Input } from '@/components/ui/input';
import { ApiError, errorMessage, fetchJson, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import { plainMessage } from '@/lib/plain-messages';
import { workspaceHref } from '@/lib/workspace-urls';
import {
  countNoun, type ApplicationDeletionEnvironment, type ApplicationDeletionItemState, type ApplicationDeletionPreview,
  type ApplicationDeletionRun,
} from '../../../../../packages/core/src/application-deletion';
import { backupFromChoice, DatabaseBackupChoice, INITIAL_BACKUP_CHOICE, type BackupChoiceState } from './database-backup-choice';
import type { Tone } from './model';
import { InlineAlert, StatusPill } from './primitives';
import { useWorkspace } from './workspace-context';
import { SensitiveProjectText } from '@/components/sensitive';

const ITEM_STATE: Record<ApplicationDeletionItemState, { label: string; tone: Tone }> = {
  waiting: { label: 'Waiting', tone: 'neutral' },
  deleting: { label: 'Deleting', tone: 'progress' },
  deleted: { label: 'Deleted', tone: 'success' },
  // "Not finished", not "Not deleted": when an environment stops part way, some of its resources may already be gone.
  failed: { label: 'Not finished', tone: 'danger' },
};

const RUN_STATUS: Record<ApplicationDeletionRun['status'], { label: string; tone: Tone }> = {
  running: { label: 'Deleting', tone: 'progress' },
  incomplete: { label: 'Deletion incomplete', tone: 'warning' },
  cancelled: { label: 'Deletion cancelled', tone: 'neutral' },
  completed: { label: 'Deleted', tone: 'success' },
};

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function deletionUrl(applicationId: string, suffix = '') {
  return `/api/applications/${encodeURIComponent(applicationId)}/deletion${suffix}`;
}

/** "3 deleted, 1 not finished, 1 waiting". */
export function describeRunSummary(run: Pick<ApplicationDeletionRun, 'summary'>): string {
  const { deleted, failed, remaining } = run.summary;
  return [
    `${deleted} deleted`,
    ...(failed ? [`${failed} not finished`] : []),
    ...(remaining - failed > 0 ? [`${remaining - failed} waiting`] : []),
  ].join(', ');
}

/** Tells the dialog the first Google permission the account is missing in one project. */
function ProjectPermission({ cloudTargetId, project, permissions, onReason }: {
  cloudTargetId: string; project: string; permissions: readonly string[];
  onReason: (cloudTargetId: string, reason: string | null) => void;
}) {
  const { gate } = useProjectAccess({ cloudTargetId, project });
  const reason = permissions.map(permission => gate(permission)).find(Boolean) ?? null;
  useEffect(() => onReason(cloudTargetId, reason), [cloudTargetId, reason, onReason]);
  return null;
}

function EnvironmentProgress({ environment }: { environment: ApplicationDeletionEnvironment }) {
  const failed = environment.state === 'failed';
  // One failure stops the whole environment, and every unfinished resource carries the same reason: say it once.
  const reason = failed ? environment.reason ?? environment.items.find(item => item.reason)?.reason ?? null : null;
  return (
    <li className="grid min-w-0 gap-2 px-3 py-2.5" data-testid={`deletion-environment-${environment.name}`}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <p className="min-w-0 break-words text-[13px] font-medium text-foreground">
          {environment.name} <span className="font-normal text-muted-foreground">in <SensitiveProjectText text={environment.projectName} projectId={environment.projectId} /></span>
        </p>
        <StatusPill tone={ITEM_STATE[environment.state].tone}>
          {environment.state === 'deleted' && !environment.items.length ? 'Removed from Soldeck' : ITEM_STATE[environment.state].label}
        </StatusPill>
      </div>
      {failed && environment.items.length > 0 && (
        <p className="text-xs text-muted-foreground">
          The deletion of this environment stopped part way. Some of the resources marked "Not finished" may already be gone
          from Google Cloud. Retry deletes what is left.
        </p>
      )}
      {reason && (
        <p className="min-w-0 text-xs text-destructive [overflow-wrap:anywhere]" data-testid="deletion-environment-reason">{plainMessage(reason)}</p>
      )}
      {environment.items.length > 0 && (
        <ul className="grid min-w-0 gap-1.5">
          {environment.items.map(item => (
            <li key={item.id} className="grid min-w-0 gap-0.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <span className="min-w-0 break-all text-foreground">
                  <span className="text-muted-foreground">{countNoun(1, item.kind).slice(2)}</span> <SensitiveProjectText text={item.name} projectId={environment.projectId} />
                </span>
                <StatusPill tone={ITEM_STATE[item.state].tone}>{ITEM_STATE[item.state].label}</StatusPill>
              </div>
              {item.reason && item.reason !== reason && (
                <p className="min-w-0 text-destructive [overflow-wrap:anywhere]">{plainMessage(item.reason)}</p>
              )}
            </li>
          ))}
        </ul>
      )}
      {!environment.items.length && environment.state !== 'deleted' && (
        <p className="text-xs text-muted-foreground">Nothing in Google Cloud. Only its record in Soldeck is removed.</p>
      )}
    </li>
  );
}

/** Progress of a deletion, per resource, with Retry and Cancel when it stopped halfway. */
function DeletionProgress({ run, pending, error, onRetry, onCancel, onClose }: {
  run: ApplicationDeletionRun; pending: boolean; error: string;
  onRetry: () => void; onCancel: () => void; onClose: () => void;
}) {
  const status = RUN_STATUS[run.status];
  return (
    <div className="grid min-w-0 gap-4" data-testid="application-deletion-progress">
      <DialogHeader>
        <DialogTitle className="flex flex-wrap items-center gap-2">
          {run.status === 'completed' ? `${run.applicationName} was deleted` : `Deleting ${run.applicationName}`}
          <StatusPill tone={status.tone}>{status.label}</StatusPill>
        </DialogTitle>
        <DialogDescription>
          {run.status === 'running' && 'Soldeck is deleting the resources in Google Cloud. This can take several minutes. You can close this window, the deletion continues.'}
          {run.status === 'incomplete' && 'The deletion stopped before everything was deleted. What remains is still in Google Cloud and still listed in Soldeck. Retry continues where it stopped.'}
          {run.status === 'cancelled' && 'The deletion was cancelled. Everything that was not deleted is still in Google Cloud and still listed in Soldeck.'}
          {run.status === 'completed' && 'Everything listed below is gone from Google Cloud, and the application is removed from Soldeck.'}
        </DialogDescription>
      </DialogHeader>

      <p className="text-[13px] text-foreground" data-testid="application-deletion-summary">{describeRunSummary(run)}.</p>
      {run.status === 'incomplete' && run.errorMessage && !run.environments.some(environment => environment.reason === run.errorMessage) && (
        <InlineAlert tone="warning"><span className="[overflow-wrap:anywhere]">{plainMessage(run.errorMessage)}</span></InlineAlert>
      )}

      <ul className="min-w-0 divide-y divide-border rounded-xl border border-border">
        {run.environments.map(environment => <EnvironmentProgress key={environment.id} environment={environment} />)}
      </ul>

      {run.retainedBackups.length > 0 && (
        <InlineAlert tone="info" title="Final backups that were kept">
          {run.retainedBackups.map(backup =>
            `${backup.instanceName} (${plural(backup.retentionDays, 'day')}, project ${backup.projectId})`).join(', ')}
          . Find and delete them under Backups of deleted databases, on the Resources tab of that project.
        </InlineAlert>
      )}

      {error && <InlineAlert>{error}</InlineAlert>}

      <DialogFooter>
        {run.status === 'incomplete' && (
          <Button type="button" variant="outline" disabled={pending} onClick={onCancel}>Cancel what remains</Button>
        )}
        <Button type="button" variant="outline" disabled={pending} onClick={onClose}>
          {run.status === 'completed' ? 'Done' : 'Close'}
        </Button>
        {run.status === 'incomplete' && (
          <Button type="button" variant="destructive" disabled={pending} aria-busy={pending || undefined} onClick={onRetry} className="border-destructive/30">
            {pending && <LoaderCircle className="animate-spin" aria-hidden="true" />}
            Retry
          </Button>
        )}
      </DialogFooter>
    </div>
  );
}

/** What will be deleted, grouped by environment and type, and everything the delete needs an answer to. */
function DeletionReview({ preview, projectId, pending, error, onSubmit }: {
  preview: ApplicationDeletionPreview; projectId: string; pending: boolean; error: string;
  onSubmit: (body: Record<string, unknown>) => void;
}) {
  const [text, setText] = useState('');
  const [backupChoice, setBackupChoice] = useState<BackupChoiceState>(INITIAL_BACKUP_CHOICE);
  const [objects, setObjects] = useState(false);
  const [permissionReasons, setPermissionReasons] = useState<Record<string, string | null>>({});
  const inputId = useId();
  const objectsId = useId();
  const name = preview.application.name;

  const projects = useMemo(() => {
    const byProject = new Map<string, { cloudTargetId: string; project: string; permissions: string[] }>();
    for (const environment of preview.environments) {
      if (!environment.requiredPermissions.length || !environment.connected) continue;
      const entry = byProject.get(environment.cloudTargetId)
        ?? { cloudTargetId: environment.cloudTargetId, project: environment.projectName, permissions: [] };
      entry.permissions = [...new Set([...entry.permissions, ...environment.requiredPermissions])];
      byProject.set(environment.cloudTargetId, entry);
    }
    return [...byProject.values()];
  }, [preview.environments]);
  const onReason = useCallback((cloudTargetId: string, reason: string | null) => {
    setPermissionReasons(current => current[cloudTargetId] === reason ? current : { ...current, [cloudTargetId]: reason });
  }, []);

  const backup = preview.requires.databaseBackup ? backupFromChoice(backupChoice) : null;
  const withObjects = preview.buckets.filter(bucket => bucket.contents !== 'empty');
  // Disabled only by a lock (something still running, Google's deletion protection) or a missing Google permission.
  const blockedReason = preview.blockers[0]?.message
    ?? projects.map(project => permissionReasons[project.cloudTargetId]).find(Boolean) ?? null;
  const ready = text === name && (!preview.requires.databaseBackup || backup !== null) && (!preview.requires.bucketObjects || objects);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready || pending || blockedReason) return;
    onSubmit({
      applicationName: text,
      previewDigest: preview.digest,
      ...(backup ? { databaseBackup: backup } : {}),
      ...(preview.requires.bucketObjects ? { deleteBucketObjects: true } : {}),
      // This dialog showed every warning below, so it sends them as accepted.
      confirmOverrides: [...preview.warnings.map(warning => warning.code), ...(backup?.mode === 'none' ? ['skip_safety_step'] : [])],
    });
  }

  return (
    <form onSubmit={submit} className="grid gap-4" data-testid="application-deletion-review">
      {projects.map(project => <ProjectPermission key={project.cloudTargetId} {...project} onReason={onReason} />)}
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <span className="grid size-7 shrink-0 place-items-center rounded-lg border border-destructive/25 bg-destructive/10 text-destructive">
            <TriangleAlert size={14} aria-hidden="true" />
          </span>
          Delete <SensitiveProjectText text={name} projectId={projectId} /> and everything in it?
        </DialogTitle>
        <DialogDescription>
          This deletes {plural(preview.totals.resources, 'resource')} in {plural(preview.totals.environments, 'environment')} from
          Google Cloud, then removes the application from Soldeck. It cannot be undone.
        </DialogDescription>
      </DialogHeader>

      {preview.blockers.length > 0 && (
        <InlineAlert title="This cannot start yet">
          <ul className="grid gap-1">
            {preview.blockers.map(blocker => <li key={blocker.message}>{blocker.message}</li>)}
          </ul>
        </InlineAlert>
      )}

      <div className="grid gap-1.5">
        <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Will be deleted</p>
        <ul className="divide-y divide-border rounded-xl border border-border">
          {preview.environments.map(environment => (
            <li key={environment.id} className="grid gap-2 px-3 py-2.5 text-[13px]" data-testid={`deletion-preview-${environment.name}`}>
              <p className="min-w-0 break-words font-medium text-foreground">
                {environment.name} <span className="font-normal text-muted-foreground">in <SensitiveProjectText text={environment.projectName} projectId={environment.projectId} /></span>
                {environment.protectionTier === 'protected' && <span className="font-normal text-warning"> (protected)</span>}
              </p>
              {!environment.hasCloudResources && (
                <p className="text-xs text-muted-foreground">Nothing in Google Cloud. Only its record in Soldeck is removed.</p>
              )}
              {environment.groups.map(group => (
                <p key={group.kind} className="min-w-0 text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">{countNoun(group.count, group.kind)}:</span>{' '}
                  <span className="break-all">{group.names.join(', ')}</span>
                </p>
              ))}
              {environment.alsoDeleted.length > 0 && (
                <p className="text-xs text-muted-foreground">Also deleted: {environment.alsoDeleted.join('. ')}.</p>
              )}
              {environment.addedFromGoogleCloud && (
                <p className="min-w-0 rounded-lg bg-muted/60 px-2 py-1.5 text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">Added from Google Cloud:</span>{' '}
                  <span className="break-all">{environment.addedFromGoogleCloud.names.join(', ')}</span>. {environment.addedFromGoogleCloud.note}
                </p>
              )}
            </li>
          ))}
        </ul>
      </div>

      {preview.kept.length > 0 && (
        <details className="rounded-xl border border-border px-3 py-2 text-[13px]">
          <summary className="cursor-pointer font-medium text-foreground">What is not deleted</summary>
          <ul className="mt-2 grid gap-1.5 text-xs text-muted-foreground">
            {preview.kept.map(entry => (
              <li key={entry.what}><span className="font-medium text-foreground">{entry.what}.</span> {entry.why}</li>
            ))}
          </ul>
        </details>
      )}

      {preview.warnings.filter(warning => warning.code !== 'permanent_delete').map(warning => (
        <InlineAlert key={warning.code} tone="warning">{warning.message}</InlineAlert>
      ))}

      {withObjects.length > 0 && (
        <div className="grid gap-2">
          <InlineAlert tone="danger" title="Buckets are deleted with their objects">
            <ul className="grid gap-0.5">
              {withObjects.map(bucket => (
                <li key={`${bucket.environmentName}/${bucket.name}`} className="break-all">
                  <SensitiveProjectText text={bucket.name} projectId={projectId} />: {bucket.contents === 'unknown'
                    ? 'may contain objects'
                    : `${bucket.moreObjects ? 'more than ' : ''}${plural(bucket.objectCount ?? 0, 'object')}`}
                </li>
              ))}
            </ul>
          </InlineAlert>
          <label htmlFor={objectsId} className="flex min-w-0 items-start gap-2 text-[13px] text-foreground">
            <input id={objectsId} type="checkbox" className="mt-1 shrink-0" checked={objects} disabled={pending}
              onChange={event => setObjects(event.target.checked)} />
            Also delete the objects in {withObjects.length === 1 ? 'this bucket' : 'these buckets'}
          </label>
        </div>
      )}

      {preview.databases.length > 0 && (
        <>
          <InlineAlert tone="danger" title="This deletes database data">
            {preview.databases.map(database => database.name).join(', ')}. Cloud SQL deletes each database&apos;s automated and
            on-demand backups with it, unless you keep them below.
          </InlineAlert>
          <DatabaseBackupChoice value={backupChoice} onChange={setBackupChoice} disabled={pending} databaseCount={preview.databases.length} />
        </>
      )}

      <div className="grid gap-1.5">
        <label htmlFor={inputId} className="block text-xs font-medium text-muted-foreground">
          Type{' '}
          <code className="break-all rounded-md border border-border bg-muted px-1 py-0.5 font-mono text-[11.5px] text-foreground"><SensitiveProjectText text={name} projectId={projectId} /></code>
          {' '}to confirm
        </label>
        <Input
          id={inputId} name="delete-application-confirmation" value={text} onChange={event => setText(event.target.value)}
          disabled={pending} autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false}
          data-1p-ignore="" data-lpignore="true" data-form-type="other"
          className="font-mono md:text-[13px] border-input bg-background"
        />
      </div>

      {blockedReason && !preview.blockers.length && (
        <p className="flex items-start gap-1.5 text-xs text-muted-foreground" role="status">
          <Lock size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
          {blockedReason}
        </p>
      )}
      {error && <InlineAlert>{error}</InlineAlert>}

      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" disabled={pending} />}>Cancel</DialogClose>
        <GatedButton type="submit" variant="destructive" reason={blockedReason} disabled={!ready || pending}
          aria-busy={pending || undefined} className="border-destructive/30">
          {pending && <LoaderCircle className="animate-spin" aria-hidden="true" />}
          {pending ? 'Starting…' : 'Delete application'}
        </GatedButton>
      </DialogFooter>
    </form>
  );
}

/** One Application of the project: the row in the Danger zone and its dialog. */
export function DeleteApplication({ application }: { application: { id: string; name: string } }) {
  const { target, notify } = useWorkspace();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<ApplicationDeletionPreview | null>(null);
  const [run, setRun] = useState<ApplicationDeletionRun | null>(null);
  const [pending, setPending] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  // The row says so when a deletion is running or stopped halfway, without opening the dialog.
  useEffect(() => {
    let active = true;
    fetchJson<{ deletion: ApplicationDeletionRun | null }>(deletionUrl(application.id, '?view=status'))
      .then(answer => { if (active) setRun(current => current ?? answer.deletion); })
      .catch(() => undefined);
    return () => { active = false; };
  }, [application.id]);

  const load = useCallback(async () => {
    setError('');
    try {
      const loaded = await fetchJson<ApplicationDeletionPreview>(deletionUrl(application.id));
      setPreview(loaded);
      if (loaded.deletion) setRun(loaded.deletion);
      return true;
    } catch (failure) {
      setError(errorMessage(failure, 'Could not read what this application has. Try again.'));
      return false;
    }
  }, [application.id]);

  // While it runs, the progress is read again every two seconds.
  const runId = run?.id;
  const running = run?.status === 'running';
  useEffect(() => {
    if (!runId || !running) return;
    const timer = setInterval(() => {
      fetchJson<ApplicationDeletionRun>(`/api/application-deletions/${encodeURIComponent(runId)}`)
        .then(setRun).catch(() => undefined);
    }, 2_000);
    return () => clearInterval(timer);
  }, [runId, running]);

  // The dialog opens once the list is read, so it never opens on a guess.
  async function openDialog() {
    setError('');
    if (run && run.status !== 'cancelled') return setOpen(true);
    setRun(null);
    setLoading(true);
    const loaded = await load();
    setLoading(false);
    if (loaded) setOpen(true);
  }

  function leave() {
    setOpen(false);
    // The environment on screen may be gone: the project opens on what is left (or a new default one).
    router.push(workspaceHref(target.id));
    router.refresh();
  }

  function close() {
    if (pending) return;
    if (run?.status === 'completed') return leave();
    setOpen(false);
  }

  const popup = useRef<HTMLDivElement>(null);

  async function act(work: () => Promise<void>, fallback: string) {
    // The pressed button is turned off while this runs, which would drop the focus out of the dialog.
    if (document.activeElement instanceof HTMLButtonElement && popup.current?.contains(document.activeElement)) popup.current.focus();
    setPending(true);
    setError('');
    try {
      await work();
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      // The list changed since it was shown: show the new one.
      if (failure instanceof ApiError && failure.code === 'preview_changed' && !run) await load();
      setError(errorMessage(failure, fallback));
    } finally {
      setPending(false);
    }
  }

  const start = (body: Record<string, unknown>) => act(async () => {
    const answer = await sendWithOverrides<{ deleted: boolean; deletion: ApplicationDeletionRun | null }>(deletionUrl(application.id), body);
    if (answer.deletion) return setRun(answer.deletion);
    notify({ tone: 'success', title: 'Application deleted', description: `Removed ${application.name} from Soldeck.` });
    leave();
  }, 'Could not delete the application. Try again.');

  const retry = () => act(async () => {
    setRun(await fetchJson<ApplicationDeletionRun>(deletionUrl(application.id, '/retry'), { method: 'POST' }));
  }, 'Could not retry. Try again.');

  const cancel = () => act(async () => {
    setRun(await fetchJson<ApplicationDeletionRun>(deletionUrl(application.id, '/cancel'), { method: 'POST' }));
  }, 'Could not cancel. Try again.');

  const active = run && run.status !== 'cancelled' ? run : null;
  const simple = !active && preview?.empty === true && !preview.blockers.length;

  // Focus starts on the dialog itself (not on the first control, a closed "What is not deleted"), and comes
  // back to it when the control that had it goes away: Retry and Cancel disappear once they are used.
  const view = `${run?.status ?? 'review'}/${pending}`;
  useEffect(() => {
    if (open && !simple && (document.activeElement === document.body || document.activeElement === null)) popup.current?.focus();
  }, [open, simple, view]);

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-t border-border p-4" data-testid="delete-application">
      <div className="min-w-0 flex-1 basis-72">
        <p className="flex flex-wrap items-center gap-2 text-[13px] font-medium text-foreground">
          Delete application
          {active && <StatusPill tone={RUN_STATUS[active.status].tone}>{RUN_STATUS[active.status].label}</StatusPill>}
        </p>
        <p className="mt-1 max-w-2xl text-[13px] leading-relaxed text-muted-foreground">
          Deletes everything <span className="break-all font-mono text-foreground"><SensitiveProjectText text={application.name} projectId={target.projectId} /></span> has in Google Cloud, in
          all of its environments, then removes it from Soldeck. You see the full list before anything is deleted.
        </p>
        {active?.status === 'incomplete' && (
          <p className="mt-2 text-xs text-warning" role="status">
            {describeRunSummary(active)}. What remains is still in Google Cloud. Open it to retry or cancel.
          </p>
        )}
      </div>
      {error && !open && <div className="basis-full"><InlineAlert>{error}</InlineAlert></div>}
      <Button type="button" variant="destructive" onClick={() => void openDialog()} disabled={loading} aria-busy={loading || undefined}
        className="border-destructive/30">
        {loading ? <LoaderCircle size={14} className="animate-spin" aria-hidden="true" /> : <Trash2 size={14} aria-hidden="true" />}
        {active ? (active.status === 'running' ? 'View progress' : 'Review deletion') : 'Delete application'}
      </Button>

      <ConfirmDialog
        open={open && simple}
        onOpenChange={next => { if (!next) close(); }}
        title={<>Delete <SensitiveProjectText text={application.name} projectId={target.projectId} />?</>}
        description={(
          <>
            <p>Nothing of this application exists in Google Cloud, so nothing is deleted there.</p>
            <p className="mt-2">
              Soldeck removes the application{preview?.totals.environments ? ` and its ${plural(preview.totals.environments, 'environment')}` : ''}.
              This cannot be undone.
            </p>
          </>
        )}
        confirmLabel="Delete application"
        pendingLabel="Deleting…"
        destructive
        onConfirm={async () => {
          const answer = await sendWithOverrides<{ deleted: boolean }>(deletionUrl(application.id), { confirmOverrides: ['permanent_delete'] });
          if (!answer.deleted) return;
          notify({ tone: 'success', title: 'Application deleted', description: `Removed ${application.name} from Soldeck.` });
          leave();
        }}
      />

      <Dialog open={open && !simple} onOpenChange={next => { if (!next) close(); }}>
        <DialogContent ref={popup} initialFocus={popup} tabIndex={-1} className="sm:max-w-lg">
          {active ? (
            <DeletionProgress run={active} pending={pending} error={error} onRetry={() => void retry()} onCancel={() => void cancel()} onClose={close} />
          ) : run?.status === 'cancelled' ? (
            <DeletionProgress run={run} pending={pending} error={error} onRetry={() => undefined} onCancel={() => undefined} onClose={close} />
          ) : preview && !simple ? (
            <DeletionReview preview={preview} projectId={target.projectId} pending={pending} error={error} onSubmit={body => void start(body)} />
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** The Applications that have environments in this project (usually one, named after the project). */
export function DeleteApplications() {
  const { environments } = useWorkspace();
  const applications = useMemo(() => {
    const seen = new Map<string, { id: string; name: string }>();
    for (const environment of environments ?? []) {
      if (!seen.has(environment.applicationId)) seen.set(environment.applicationId, { id: environment.applicationId, name: environment.applicationName });
    }
    return [...seen.values()];
  }, [environments]);
  return <>{applications.map(application => <DeleteApplication key={application.id} application={application} />)}</>;
}
