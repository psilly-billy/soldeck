'use client';

/**
 * "Disconnect project" in the project's Danger zone: Soldeck stops managing the project, and
 * nothing changes in Google Cloud.
 *
 * The dialog first asks the server what stays behind (`GET /api/cloud-targets/{id}/disconnection`).
 * While Soldeck still manages resources in the project, or changes are running or waiting there,
 * it lists them, says they keep running and keep being billed, and asks for the project ID. The
 * server checks the same thing again when the disconnect is sent, and refuses it without the
 * project ID (`disconnect_confirmation_required`), so a request from anywhere else is asked too.
 */
import { useId, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { LoaderCircle, Lock, TriangleAlert, Unplug } from 'lucide-react';
import { cn } from 'cn';
import {
  DISCONNECT_CONFIRMATION_CODE, resourceCountLabel, type ProjectDisconnectPreview,
} from '../../../../../packages/core/src/project-disconnect';
import { Sensitive } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { GatedButton } from '@/components/ui/gated-button';
import { Input } from '@/components/ui/input';
import { ApiError, errorMessage, fetchJson } from '@/lib/api';
import { isWaitingStopped } from '@/lib/change-queue';
import { InlineAlert } from './primitives';
import { useWorkspace } from './workspace-context';

/** What stays behind, in plain words. Also used by the tests. */
export function DisconnectLeftBehind({ preview }: { preview: ProjectDisconnectPreview }) {
  if (!preview.confirmationRequired) {
    return (
      <p className="text-[13px] leading-relaxed text-muted-foreground">
        Soldeck manages nothing in this project, and no change is waiting there.
      </p>
    );
  }
  return (
    <div className="grid gap-1.5 rounded-xl border border-border bg-muted/40 p-3 text-[13px] leading-relaxed">
      {preview.managed.length > 0 && (
        <>
          <p className="font-medium text-foreground">These keep running in Google Cloud, and Google keeps billing for them:</p>
          <ul className="grid list-disc gap-0.5 pl-5 text-foreground" aria-label="Resources that keep running">
            {preview.managed.map(entry => <li key={entry.resourceType}>{resourceCountLabel(entry.resourceType, entry.count)}</li>)}
          </ul>
          <p className="text-muted-foreground">Soldeck no longer syncs, deploys or changes them. Delete them first if you no longer need them.</p>
        </>
      )}
      {preview.waitingChanges > 0 && (
        <p className="text-muted-foreground">
          {preview.waitingChanges} {preview.waitingChanges === 1 ? 'change is' : 'changes are'} still running or waiting in this
          project. Soldeck does not carry on with {preview.waitingChanges === 1 ? 'it' : 'them'} while the project is disconnected.
        </p>
      )}
    </div>
  );
}

/** Stops Soldeck from managing this GCP project. Nothing in GCP is deleted. */
export function DisconnectProject({ disconnected, bordered = true }: { disconnected: boolean; bordered?: boolean }) {
  const { target } = useWorkspace();
  const router = useRouter();
  const inputId = useId();
  const promptId = useId();
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<ProjectDisconnectPreview | null>(null);
  const [text, setText] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const reason = disconnected ? 'This project is already disconnected.' : null;
  const endpoint = `/api/cloud-targets/${encodeURIComponent(target.id)}`;

  const needsId = preview?.confirmationRequired === true;
  const canSubmit = !pending && preview !== null && (!needsId || text === target.projectId);

  async function openDialog() {
    if (reason) return;
    setPreview(null);
    setText('');
    setError('');
    setOpen(true);
    try {
      setPreview(await fetchJson<ProjectDisconnectPreview>(`${endpoint}/disconnection`));
    } catch (failure) {
      setError(errorMessage(failure, 'Soldeck could not check what stays in this project. Try again.'));
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit) return;
    setPending(true);
    setError('');
    try {
      await fetchJson(endpoint, needsId
        ? { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmProjectId: text }) }
        : { method: 'DELETE' });
      setOpen(false);
      router.push('/');
    } catch (failure) {
      if (isWaitingStopped(failure)) return;
      if (failure instanceof ApiError && failure.code === DISCONNECT_CONFIRMATION_CODE) {
        // Something was added since the dialog opened: show it and ask for the project ID.
        const body = failure.body as { disconnect?: ProjectDisconnectPreview } | null;
        if (body?.disconnect) setPreview(body.disconnect);
        setText('');
        return;
      }
      setError(errorMessage(failure, 'Could not disconnect the project. Try again.'));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className={cn('flex flex-wrap items-center justify-between gap-x-6 gap-y-3 p-4', bordered && 'border-t border-border')}>
      <div className="min-w-0 flex-1 basis-72">
        <p className="text-[13px] font-medium text-foreground">Disconnect project</p>
        <p className="mt-1 max-w-2xl text-[13px] leading-relaxed text-muted-foreground">
          Removes <span className="font-mono text-foreground"><Sensitive value={target.projectId} what="project ID" kind="project-id" /></span> from Soldeck. Nothing changes in
          Google Cloud: the project and its resources stay in place, keep running and keep being billed.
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
        onClick={() => void openDialog()}
        className="border-destructive/30"
      >
        <Unplug aria-hidden="true" />
        Disconnect project
      </GatedButton>
      <Dialog open={open} onOpenChange={next => { if (!pending) setOpen(next); }}>
        <DialogContent className="sm:max-w-xl">
          <form onSubmit={submit} className="grid gap-4">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <span className="grid size-7 shrink-0 place-items-center rounded-lg border border-destructive/25 bg-destructive/10 text-destructive">
                  <TriangleAlert size={14} aria-hidden="true" />
                </span>
                <span className="min-w-0 break-words">
                  Disconnect <Sensitive value={target.projectId} what="project ID" kind="project-id" />?
                </span>
              </DialogTitle>
              <DialogDescription>
                Soldeck stops syncing, deploying and changing resources in this project.{' '}
                <span className="font-medium text-foreground">Disconnecting deletes nothing in Google Cloud.</span>{' '}
                Environments and history are kept, and you can reconnect this project from Projects at any time.
              </DialogDescription>
            </DialogHeader>

            {preview
              ? <DisconnectLeftBehind preview={preview} />
              : !error && (
                <p className="flex items-center gap-2 text-[13px] text-muted-foreground" role="status">
                  <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
                  Checking what Soldeck manages in this project…
                </p>
              )}

            {needsId && (
              <div className="grid gap-1.5">
                <p id={promptId} className="text-xs font-medium text-muted-foreground">
                  Type the project ID{' '}
                  <code className="rounded-md border border-border bg-muted px-1 py-0.5 font-mono text-[11.5px] text-foreground">
                    <Sensitive value={target.projectId} what="project ID" kind="project-id" />
                  </code>
                  {' '}to disconnect it anyway
                </p>
                <Input
                  id={inputId}
                  name="disconnect-project-confirmation"
                  aria-labelledby={promptId}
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
              <Button type="submit" variant="destructive" disabled={!canSubmit} aria-busy={pending || undefined} className="border-destructive/30">
                {pending && <LoaderCircle className="animate-spin" aria-hidden="true" />}
                {pending ? 'Disconnecting…' : 'Disconnect project'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
