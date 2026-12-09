'use client';

/**
 * Danger Zone: Environment teardown, disconnecting the project and deleting it in Google Cloud,
 * kept apart from day-to-day settings.
 *
 * The trigger opens a dialog. A Standard Environment asks for the Environment name
 * and starts destroying at once, unless it reviews changes to resources; a Protected Environment
 * (or one that reviews changes to resources) only generates a destroy preview, which is then
 * approved from the Activity tab.
 */
import { useId, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { ChevronDown, LoaderCircle, Lock, Trash2, TriangleAlert, Unplug } from 'lucide-react';
import { cn } from 'cn';
import type { EnvironmentTeardownRun } from '@soldeck/core';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { ElapsedTime, RelativeTime } from '@/components/relative-time';
import { Sensitive } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import { fetchWhenFree } from '@/lib/change-queue';
import { GatedButton } from '@/components/ui/gated-button';
import {
  Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { errorMessage, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import { plainMessage } from '@/lib/plain-messages';
import { workspaceHref, type WorkspaceScope } from '@/lib/workspace-urls';
import { AuditItemRows } from './activity-tab';
import { ErrorText, ProgressSteps } from './live-activity';
import { RESOURCE_KINDS, humanizeStatus, toneForStatus, type ResourceKind } from './model';
import { CodeBlock, InlineAlert, Panel, SectionHeader, StatusPill } from './primitives';
import { useWorkspace } from './workspace-context';
import { useProjectAccess } from '@/components/project-access';
import { teardownPermissions } from './resource-permissions';
import { backupFromChoice, DatabaseBackupChoice, INITIAL_BACKUP_CHOICE, type BackupChoiceState } from './database-backup-choice';
import { DeleteApplications } from './delete-application';
import { DeleteProject } from './delete-project';

const SETTLED = new Set<EnvironmentTeardownRun['status']>(['destroyed', 'failed', 'discarded']);

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function TeardownRecoveryControls({ run }: { run: EnvironmentTeardownRun }) {
  const { environment, protectedEnvironment, refresh } = useWorkspace();
  const [confirmationText, setConfirmationText] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  const confirmed = !protectedEnvironment || confirmationText === environment.name;

  async function reconcile(action: 'reverify_and_resume' | 'replan') {
    if (!confirmed || pending) return;
    setPending(true);
    setError('');
    try {
      await sendWithOverrides(`/api/teardowns/${encodeURIComponent(run.id)}/reconcile`, {
        action,
        ...(protectedEnvironment ? { confirmationText } : {}),
      });
      setConfirmationText('');
      await refresh();
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setError(errorMessage(failure, 'Could not recover this teardown.'));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="grid gap-2.5 rounded-lg border border-warning/40 bg-warning/5 p-3 text-xs">
      <p className="font-medium text-foreground">Teardown recovery required</p>
      <p className="text-muted-foreground">
        {plainMessage(run.recoveryReason) ?? 'Check whether the teardown already finished in Google Cloud, or prepare the teardown again.'}
      </p>
      {protectedEnvironment && (
        <label className="grid gap-1 text-foreground">
          Enter <span className="font-mono font-semibold">{environment.name}</span> to confirm recovery
          <Input value={confirmationText} onChange={event => setConfirmationText(event.target.value)} disabled={pending} />
        </label>
      )}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" type="button" variant="outline" disabled={pending || !confirmed} onClick={() => void reconcile('reverify_and_resume')}>
          Verify &amp; resume cost scan
        </Button>
        <Button size="sm" type="button" disabled={pending || !confirmed} onClick={() => void reconcile('replan')}>
          Prepare teardown again
        </Button>
      </div>
      {error && <InlineAlert>{error}</InlineAlert>}
    </div>
  );
}

function TeardownRow({ run }: { run: EnvironmentTeardownRun }) {
  const { liveItems, allResources, resources, operations, liveDatabaseStates } = useWorkspace();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const live = liveItems?.find(item => item.id === 'teardown:' + run.id);
  const settled = SETTLED.has(run.status);
  const postAuditItems = run.postAuditItems ?? [];
  const retainedCount = Math.max(0, postAuditItems.length - run.remainingBillableCount);
  const summary = run.status === 'discarded' ? 'Discarded: nothing was destroyed'
    : run.remainingBillableCount > 0
    ? retainedCount > 0
      ? `${plural(run.remainingBillableCount, 'billable resource')} remaining · ${plural(retainedCount, 'item')} retained`
      : `${plural(run.remainingBillableCount, 'billable resource')} remaining`
    : postAuditItems.length > 0
      ? (run.status === 'failed'
        ? `${plural(postAuditItems.length, 'item')} remaining`
        : `${plural(postAuditItems.length, 'item')} retained`)
      : run.status === 'failed' ? 'Remaining resources not verified' : 'No billable resources remaining';
  const summaryTone = run.remainingBillableCount > 0 || (run.status === 'failed' && postAuditItems.length > 0)
    ? 'font-medium text-warning'
    : postAuditItems.length > 0
      ? 'font-medium text-foreground'
      : 'text-muted-foreground';

  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen(value => !value)}
        className="flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-muted/40 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
      >
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
          <StatusPill tone={live?.tone ?? toneForStatus(run.status)}>{live?.statusLabel ?? humanizeStatus(run.status)}</StatusPill>
          <RelativeTime value={run.createdAt} className="text-xs text-muted-foreground" />
          {settled && (
            <span className={cn('text-xs', summaryTone)}>
              {summary}
            </span>
          )}
          {!settled && (
            <span className="text-xs text-muted-foreground">
              Running <ElapsedTime since={run.createdAt} />
            </span>
          )}
        </span>
        <ChevronDown
          size={15}
          className={cn('shrink-0 text-muted-foreground transition-transform duration-150', open && 'rotate-180')}
          aria-hidden="true"
        />
      </button>
      {open && (
        <div id={panelId} className="grid gap-3 border-t border-border bg-muted/25 px-4 py-3.5">
          {live && <ProgressSteps steps={live.steps} attention={live.phase === 'needs_confirmation'} />}
          {run.errorMessage && (
            <InlineAlert
              tone={run.status === 'destroying' ? 'warning' : 'danger'}
              title={run.status === 'destroying' ? 'Waiting for Google Cloud network release (auto-retry scheduled)' : 'What went wrong'}
            >
              <ErrorText text={run.errorMessage} lines={4} />
            </InlineAlert>
          )}
          {run.status === 'recovery_required' && <TeardownRecoveryControls run={run} />}
          {run.status === 'awaiting_confirmation' && (
            <InlineAlert tone="warning">
              Nothing has been destroyed. Approve this destroy preview from the Activity tab.
            </InlineAlert>
          )}
          {run.destroyPreview ? (
            <div className="grid gap-1.5">
              <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Destroy preview</p>
              <CodeBlock text={run.destroyPreview} diff label="Destroy preview" className="max-h-60 bg-card" />
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">No destroy preview was recorded for this teardown.</p>
          )}
          {settled && (
            <div className="grid gap-1.5">
              <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Post-teardown cost scan</p>
              {postAuditItems.length > 0 ? (
                <Panel className="overflow-hidden rounded-xl">
                  <AuditItemRows
                    items={postAuditItems}
                    resources={allResources ?? resources ?? []}
                    operations={operations ?? []}
                    liveDatabaseStates={liveDatabaseStates ?? {}}
                    className="[&>li]:px-3.5"
                  />
                </Panel>
              ) : (
                <p className="text-xs text-muted-foreground">{run.status === 'failed' ? 'The teardown failed. Run a cost scan from Cost & Billing to check what remains.' : 'The cost scan found nothing left behind.'}</p>
              )}
            </div>
          )}
        </div>
      )}
    </li>
  );
}

/** Cloud Target disconnect goes through `DELETE /api/cloud-targets/{id}`. It only changes Soldeck's records. */
async function disconnectCloudTarget(targetId: string) {
  const response = await fetchWhenFree(`/api/cloud-targets/${encodeURIComponent(targetId)}`, { method: 'DELETE', cache: 'no-store' });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error || 'Could not disconnect the project. Try again.');
  }
}

/** Stops Soldeck from managing this GCP project. Nothing in GCP is deleted. */
function DisconnectProject({ disconnected, bordered = true }: { disconnected: boolean; bordered?: boolean }) {
  const { target } = useWorkspace();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const reason = disconnected ? 'This project is already disconnected.' : null;

  return (
    <div className={cn('flex flex-wrap items-center justify-between gap-x-6 gap-y-3 p-4', bordered && 'border-t border-border')}>
      <div className="min-w-0 flex-1 basis-72">
        <p className="text-[13px] font-medium text-foreground">Disconnect project</p>
        <p className="mt-1 max-w-2xl text-[13px] leading-relaxed text-muted-foreground">
          Removes <span className="font-mono text-foreground"><Sensitive value={target.projectId} what="project ID" kind="project-id" /></span> from Soldeck. Nothing changes in
          Google Cloud: the project and its resources stay in place and keep running.
        </p>
        {reason && (
          <p className="mt-2 flex items-start gap-1.5 text-xs text-muted-foreground" role="status">
            <Lock size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
            {reason}
          </p>
        )}
      </div>
      <GatedButton
        type="button"
        variant="destructive"
        reason={reason}
        onClick={() => setOpen(true)}
        className="border-destructive/30"
      >
        <Unplug aria-hidden="true" />
        Disconnect project
      </GatedButton>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={<>Disconnect <Sensitive value={target.projectId} what="project ID" kind="project-id" />?</>}
        description={(
          <>
            <p>Soldeck stops syncing, deploying, and changing resources in this GCP project.</p>
            <p className="mt-2">
              <span className="font-medium text-foreground">Nothing in GCP is deleted.</span> Your services, databases,
              and other resources stay in place and keep running. Environments and history are kept, and you can reconnect this project from Projects at any time.
            </p>
          </>
        )}
        confirmLabel="Disconnect project"
        pendingLabel="Disconnecting…"
        destructive
        onConfirm={async () => {
          await disconnectCloudTarget(target.id);
          setOpen(false);
          router.push('/');
        }}
      />
    </div>
  );
}

/** Removes this Environment record from Soldeck. Resources in GCP are untouched. */
function DeleteEnvironment({ disconnected }: { disconnected: boolean }) {
  const { target, environment, environments, locked, lockReason, managed, notify } = useWorkspace();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const inputId = useId();

  const onlyEnvironment = (environments?.length ?? 1) <= 1;
  const remaining = (managed ?? []).filter(resource => !resource.releasedAt).length;
  // Deleting the record only changes Soldeck's database: never gated on a Google permission or on
  // the project being connected. Only a change in progress holds it back. Resources still here and
  // the project's only environment do not block it: the server asks first (`in_use`,
  // `only_environment`).
  const disabledReason = locked ? (lockReason ?? 'Another change to this environment is in progress.') : null;
  const remainingNote = !disabledReason && remaining > 0
    ? `Soldeck still manages ${plural(remaining, 'resource')} here. They keep running in GCP, and Soldeck stops managing them.`
    : null;
  const onlyNote = disabledReason || !onlyEnvironment ? null
    : disconnected
      ? 'This is the only environment of this project. Without it, Soldeck no longer lists the project.'
      : 'This is the only environment of this project. Soldeck makes a new empty one the next time you open the project.';
  const canOpen = !disabledReason;
  const canSubmit = canOpen && !pending && confirmText === environment.name;

  function openDialog() {
    if (!canOpen) return;
    setConfirmText('');
    setError('');
    setOpen(true);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit) return;
    setPending(true);
    setError('');
    try {
      await sendWithOverrides<{ deleted: boolean }>(
        `/api/environments/${encodeURIComponent(environment.id)}`,
        { confirmationText: confirmText },
        { method: 'DELETE' },
      );
      setOpen(false);
      notify({
        tone: 'success',
        title: 'Environment deleted',
        description: `Removed ${environment.name} from Soldeck.`,
      });
      // A disconnected project with no environment left is no longer listed.
      router.push(disconnected && onlyEnvironment ? '/' : workspaceHref(target.id));
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setError(errorMessage(failure, 'Could not delete the environment. Try again.'));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-t border-border p-4">
      <div className="min-w-0 flex-1 basis-72">
        <p className="text-[13px] font-medium text-foreground">Delete environment</p>
        <p className="mt-1 max-w-2xl text-[13px] leading-relaxed text-muted-foreground">
          Removes <span className="font-mono text-foreground">{environment.name}</span> from Soldeck. Resources in GCP are not
          touched.
        </p>
        {disabledReason && (
          <p className="mt-2 flex items-start gap-1.5 text-xs text-muted-foreground" role="status">
            <Lock size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
            {disabledReason}
          </p>
        )}
        {remainingNote && <p className="mt-2 text-xs text-muted-foreground">{remainingNote}</p>}
        {onlyNote && <p className="mt-2 text-xs text-muted-foreground">{onlyNote}</p>}
      </div>
      <GatedButton
        type="button"
        variant="destructive"
        reason={disabledReason}
        onClick={openDialog}
        className="border-destructive/30"
      >
        <Trash2 size={14} aria-hidden="true" />
        Delete environment
      </GatedButton>
      <Dialog open={open} onOpenChange={next => { if (!pending) setOpen(next); }}>
        <DialogContent>
          <form onSubmit={submit} className="grid gap-4">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <span className="grid size-7 shrink-0 place-items-center rounded-lg border border-destructive/25 bg-destructive/10 text-destructive">
                  <TriangleAlert size={14} aria-hidden="true" />
                </span>
                Delete {environment.name}
              </DialogTitle>
              <DialogDescription>
                Removes the environment from Soldeck. Resources in GCP are not touched.
              </DialogDescription>
            </DialogHeader>
            {remainingNote && <InlineAlert tone="warning">{remainingNote}</InlineAlert>}
            {onlyNote && <InlineAlert tone="warning">{onlyNote}</InlineAlert>}

            <div className="grid gap-1.5">
              <label htmlFor={inputId} className="block text-xs font-medium text-muted-foreground">
                Type{' '}
                <code className="rounded-md border border-border bg-muted px-1 py-0.5 font-mono text-[11.5px] text-foreground">
                  {environment.name}
                </code>
                {' '}to confirm
              </label>
              <Input
                id={inputId}
                name="delete-environment-confirmation"
                value={confirmText}
                onChange={event => setConfirmText(event.target.value)}
                disabled={pending}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                data-1p-ignore=""
                data-lpignore="true"
                data-form-type="other"
                className="font-mono md:text-[13px] border-input bg-background"
              />
            </div>

            {error && <InlineAlert>{error}</InlineAlert>}

            <DialogFooter>
              <DialogClose render={<Button type="button" variant="outline" disabled={pending} />}>Cancel</DialogClose>
              <Button
                type="submit"
                variant="destructive"
                disabled={!canSubmit}
                aria-busy={pending || undefined}
                className="border-destructive/30"
              >
                {pending && <LoaderCircle className="animate-spin" aria-hidden="true" />}
                {pending ? 'Deleting…' : 'Delete environment'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export const FORGET_ENVIRONMENT_TITLE = 'Forget this environment';

/**
 * For an environment from another install's database only (round 15): removes just its record in
 * Soldeck. Database only: nothing in Google Cloud is changed, nothing is torn down, no state is
 * touched. Never gated on a Google permission.
 */
export function ForgetCopiedEnvironment() {
  const { target, environment, notify } = useWorkspace();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const inputId = useId();
  if (!environment.installConflict) return null;
  const canSubmit = !pending && confirmText === environment.name;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit) return;
    setPending(true);
    setError('');
    try {
      const result = await sendWithOverrides<{ projectConnected?: boolean; remainingEnvironments?: number }>(
        `/api/environments/${encodeURIComponent(environment.id)}/forget`,
        { confirmationText: confirmText },
      );
      setOpen(false);
      notify({
        tone: 'success',
        title: 'Environment forgotten',
        description: `Soldeck no longer lists ${environment.name}. Its cloud resources were not changed.`,
      });
      // A connected project gets a fresh default environment on the next visit; a disconnected
      // project with nothing left is no longer listed.
      router.push(result?.projectConnected === false && !result.remainingEnvironments ? '/' : workspaceHref(target.id));
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setError(errorMessage(failure, 'Could not forget the environment. Try again.'));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-t border-border p-4" data-testid="forget-environment">
      <div className="min-w-0 flex-1 basis-72">
        <p className="text-[13px] font-medium text-foreground">{FORGET_ENVIRONMENT_TITLE}</p>
        <p className="mt-1 max-w-2xl text-[13px] leading-relaxed text-muted-foreground">
          This environment came from a copy of another install&apos;s database. Soldeck can forget{' '}
          <span className="font-mono text-foreground">{environment.name}</span> without touching its cloud resources: they stay
          exactly as they are.
        </p>
      </div>
      <Button
        type="button"
        variant="destructive"
        onClick={() => { setConfirmText(''); setError(''); setOpen(true); }}
        className="border-destructive/30"
      >
        <Trash2 size={14} aria-hidden="true" />
        {FORGET_ENVIRONMENT_TITLE}
      </Button>
      <Dialog open={open} onOpenChange={next => { if (!pending) setOpen(next); }}>
        <DialogContent>
          <form onSubmit={submit} className="grid gap-4">
            <DialogHeader>
              <DialogTitle>Forget {environment.name}?</DialogTitle>
              <DialogDescription>
                Soldeck will simply forget this environment. Its cloud resources are left exactly as they are: nothing is deleted,
                stopped or changed in Google Cloud.
              </DialogDescription>
            </DialogHeader>
            <ul className="grid list-disc gap-1.5 pl-4 text-[13px] leading-relaxed text-muted-foreground">
              <li>Its record, resource list and history of changes are removed from this Soldeck. This cannot be undone. Activity keeps a note that it was forgotten.</li>
              <li>If the original install still runs, it keeps managing these resources.</li>
            </ul>
            <div className="grid gap-1.5">
              <label htmlFor={inputId} className="block text-xs font-medium text-muted-foreground">
                Type{' '}
                <code className="rounded-md border border-border bg-muted px-1 py-0.5 font-mono text-[11.5px] text-foreground">
                  {environment.name}
                </code>
                {' '}to confirm
              </label>
              <Input
                id={inputId}
                name="forget-environment-confirmation"
                value={confirmText}
                onChange={event => setConfirmText(event.target.value)}
                disabled={pending}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                data-1p-ignore=""
                data-lpignore="true"
                data-form-type="other"
                className="font-mono md:text-[13px] border-input bg-background"
              />
            </div>
            {error && <InlineAlert>{error}</InlineAlert>}
            <DialogFooter>
              <DialogClose render={<Button type="button" variant="outline" disabled={pending} />}>Cancel</DialogClose>
              <Button type="submit" variant="destructive" disabled={!canSubmit} aria-busy={pending || undefined} className="border-destructive/30">
                {pending && <LoaderCircle className="animate-spin" aria-hidden="true" />}
                {pending ? 'Forgetting…' : FORGET_ENVIRONMENT_TITLE}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Clearly separated destructive section at the end of Settings. */
export function DangerZone({
  disconnected = false,
  id = 'danger',
  scope = 'environment',
}: {
  disconnected?: boolean;
  id?: string;
  /** `environment` renders teardown + delete environment; `project` renders Disconnect project, Delete application and Delete project. */
  scope?: WorkspaceScope;
}) {
  const { target, environment, protectedEnvironment, locked, lockReason, managed, teardowns, requestTeardown } = useWorkspace();
  const { gate } = useProjectAccess({ cloudTargetId: target.id, project: target.displayName || target.projectId });
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [backupChoice, setBackupChoice] = useState<BackupChoiceState>(INITIAL_BACKUP_CHOICE);
  const inputId = useId();

  if (scope === 'project') {
    return (
      <section id={id} className="grid gap-3 scroll-mt-6" aria-label="Danger zone">
        <SectionHeader
          title="Danger zone"
          icon={<TriangleAlert size={15} className="text-destructive" aria-hidden="true" />}
          description="Actions that affect the whole connected project. Nothing here runs without confirmation."
        />
        <Panel className="overflow-hidden border-destructive/30">
          <DisconnectProject disconnected={disconnected} bordered={false} />
          <DeleteApplications />
          <DeleteProject disconnected={disconnected} />
        </Panel>
      </section>
    );
  }

  const counts = (Object.keys(RESOURCE_KINDS) as ResourceKind[])
    .map(kind => ({ kind, count: managed.filter(resource => resource.resourceType === kind).length }))
    .filter(entry => entry.count > 0);
  const matches = text === environment.name;
  // A teardown touches many kinds of resources: Google checks each one when it runs. An environment
  // from another install's database is a caution here and an "Are you sure?" from the server.
  const teardownReason = (disconnected ? 'Reconnect this GCP project from Projects to tear down this environment.' : null)
    ?? (locked ? `${lockReason ?? 'Changes are paused.'} Teardown is available once it finishes.` : null)
    // The one permission known in advance: removing the private service connection of a database Soldeck created.
    ?? (teardownPermissions(managed).length ? gate(teardownPermissions(managed)) : null);
  const teardownCaution = environment.installConflict?.reason ?? null;
  const databases = managed.filter(resource => resource.resourceType === 'database');
  const databaseBackup = databases.length ? backupFromChoice(backupChoice) : null;
  const canSubmit = !teardownReason && !pending && (protectedEnvironment || matches) && (!databases.length || databaseBackup !== null);

  function openDialog() {
    if (teardownReason) return;
    setText('');
    setError('');
    setBackupChoice(INITIAL_BACKUP_CHOICE);
    setOpen(true);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit) return;
    setPending(true);
    setError('');
    try {
      await requestTeardown(databaseBackup ?? undefined);
      setOpen(false);
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setError(errorMessage(failure, 'Could not start the teardown. Try again.'));
    } finally {
      setPending(false);
    }
  }

  return (
    <section id={id} className="grid gap-3 scroll-mt-6" aria-label="Danger zone">
      <SectionHeader
        title="Danger zone"
        icon={<TriangleAlert size={15} className="text-destructive" aria-hidden="true" />}
        description="Actions that are hard to undo. Nothing here runs without an explicit confirmation."
      />

      <Panel className="overflow-hidden border-destructive/30">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 p-4">
          <div className="min-w-0 flex-1 basis-72">
            <p className="text-[13px] font-medium text-foreground">Tear down all resources</p>
            <p className="mt-1 max-w-2xl text-[13px] leading-relaxed text-muted-foreground">
              Destroys every resource Soldeck created in <span className="font-mono text-foreground">{environment.name}</span>, and
              its data, then runs a cost scan to check nothing billable is left. Resources marked Existing in GCP are never touched.
            </p>
            {teardownReason && (
              <p className="mt-2 flex items-start gap-1.5 text-xs text-muted-foreground" role="status">
                <Lock size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
                {teardownReason}
              </p>
            )}
            {!teardownReason && teardownCaution && (
              <p className="mt-2 flex items-start gap-1.5 text-xs text-warning" data-testid="teardown-caution">
                <TriangleAlert size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
                {teardownCaution}
              </p>
            )}
          </div>
          <GatedButton
            type="button"
            variant="destructive"
            reason={teardownReason}
            onClick={openDialog}
            className="border-destructive/30"
          >
            Tear down all resources
          </GatedButton>
        </div>

        {teardowns.length > 0 && (
          <div className="border-t border-border">
            <h3 className="px-4 pb-1 pt-3 text-xs font-medium text-muted-foreground">Teardown history</h3>
            <ul className="divide-y divide-border">
              {teardowns.map(run => <TeardownRow key={run.id} run={run} />)}
            </ul>
          </div>
        )}

        {environment.installConflict ? <ForgetCopiedEnvironment /> : <DeleteEnvironment disconnected={disconnected} />}
      </Panel>

      <Dialog open={open} onOpenChange={next => { if (!pending) setOpen(next); }}>
        <DialogContent>
          <form onSubmit={submit} className="grid gap-4">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <span className="grid size-7 shrink-0 place-items-center rounded-lg border border-destructive/25 bg-destructive/10 text-destructive">
                  <TriangleAlert size={14} aria-hidden="true" />
                </span>
                Tear down all resources in {environment.name}?
              </DialogTitle>
              <DialogDescription>
                {protectedEnvironment
                  ? 'This environment is protected. Soldeck first shows a destroy preview, and nothing is destroyed until you approve it from the Activity tab.'
                  : environment.reviewChanges
                    ? 'This environment reviews changes to resources. Soldeck first shows a destroy preview, and nothing is destroyed until you approve it from the Activity tab.'
                    : 'This permanently destroys every resource Soldeck created in this environment, including its data. It starts as soon as you confirm and cannot be undone.'}
              </DialogDescription>
            </DialogHeader>

            <div className="grid gap-2 rounded-xl border border-border bg-muted/50 p-3 text-[13px] leading-relaxed">
              <p className="text-foreground">
                {counts.length > 0 ? (
                  <>
                    <span className="font-medium">Will be destroyed:</span>{' '}
                    {counts.map(({ kind, count }) =>
                      `${count} ${count === 1 ? RESOURCE_KINDS[kind].label : RESOURCE_KINDS[kind].plural}`).join(', ')}
                    .
                  </>
                ) : (
                  'Soldeck manages no resources in this environment right now. The teardown still checks for leftovers and runs the cost scan.'
                )}
              </p>
              <p className="text-muted-foreground">
                Resources marked Existing in GCP are never touched. A cost scan runs afterwards and reports anything
                billable left behind.
              </p>
              {managed.some(resource => resource.resourceType === 'database' && resource.consoleUrl) && (
                <p className="text-muted-foreground">
                  If a database has deletion protection enabled, switch this environment to Standard and save the database settings.
                  Wait for that update to apply before starting teardown.
                </p>
              )}
            </div>

            {databases.length > 0 && (
              <>
                <InlineAlert tone="danger" title="This deletes database data">
                  Teardown deletes {databases.map(database => database.name).join(', ')}. Cloud SQL deletes each
                  instance&apos;s automated and on-demand backups with it, unless you keep them below.
                </InlineAlert>
                <DatabaseBackupChoice
                  value={backupChoice} onChange={setBackupChoice} disabled={pending} databaseCount={databases.length}
                />
              </>
            )}

            {!protectedEnvironment && (
              <div className="grid gap-1.5">
                <label htmlFor={inputId} className="block text-xs font-medium text-muted-foreground">
                  Type{' '}
                  <code className="rounded-md border border-border bg-muted px-1 py-0.5 font-mono text-[11.5px] text-foreground">
                    {environment.name}
                  </code>
                  {' '}to confirm
                </label>
                <Input
                  id={inputId}
                  name="teardown-confirmation"
                  value={text}
                  onChange={event => setText(event.target.value)}
                  disabled={pending}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  data-1p-ignore=""
                  data-lpignore="true"
                  data-form-type="other"
                  className="font-mono md:text-[13px] border-input bg-background"
                />
              </div>
            )}

            {error && <InlineAlert>{error}</InlineAlert>}

            <DialogFooter>
              <DialogClose render={<Button type="button" variant="outline" disabled={pending} />}>Cancel</DialogClose>
              <Button
                type="submit"
                variant="destructive"
                disabled={!canSubmit}
                aria-busy={pending || undefined}
                className="border-destructive/30"
              >
                {pending && <LoaderCircle className="animate-spin" aria-hidden="true" />}
                {protectedEnvironment || environment.reviewChanges
                  ? (pending ? 'Generating preview…' : 'Generate destroy preview')
                  : (pending ? 'Starting teardown…' : 'Tear down all resources')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  );
}
