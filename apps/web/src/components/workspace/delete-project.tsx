'use client';

/**
 * "Delete project" in the project's Danger zone (round 21): deletes the Google Cloud project
 * itself, as the signed-in account. It is not Disconnect, which changes nothing in Google Cloud.
 *
 * The button is disabled only when Google would refuse (`resourcemanager.projects.delete`) or
 * while Soldeck still manages something in the project. That second rule protects Soldeck's
 * records, so it cannot be confirmed away: the row says what to remove first, with links.
 */
import { useCallback, useEffect, useId, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { LoaderCircle, Lock, Trash2, TriangleAlert } from 'lucide-react';
import { cn } from 'cn';
import type { ProjectDeletionBlocker, ProjectDeletionPreview } from '@soldeck/core';
import { PROJECT_DELETE_PERMISSION, PROJECT_NOT_EMPTY_CODE, PROJECT_RESTORE_DAYS } from '@soldeck/core';
import { useProjectAccess } from '@/components/project-access';
import { RelativeTime } from '@/components/relative-time';
import { Sensitive } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { GatedButton } from '@/components/ui/gated-button';
import { Input } from '@/components/ui/input';
import { ApiError, errorMessage, fetchJson, sendJson } from '@/lib/api';
import { isWaitingStopped } from '@/lib/change-queue';
import { InlineAlert } from './primitives';
import { useWorkspace } from './workspace-context';

/** "2 Buckets", "1 Cloud Scheduler job": the kinds Soldeck lists, in plain words. */
const KIND_WORDS: Record<string, [string, string]> = {
  service: ['Cloud Run service', 'Cloud Run services'],
  job: ['Cloud Run job', 'Cloud Run jobs'],
  database: ['Cloud SQL database', 'Cloud SQL databases'],
  secret: ['secret', 'secrets'],
  bucket: ['bucket', 'buckets'],
  schedule: ['Cloud Scheduler job', 'Cloud Scheduler jobs'],
};

export function unmanagedCountLabel(resourceType: string, count: number): string {
  const [one, many] = KIND_WORDS[resourceType] ?? [resourceType, `${resourceType}s`];
  return `${count} ${count === 1 ? one : many}`;
}

function Blockers({ blockers }: { blockers: ProjectDeletionBlocker[] }) {
  return (
    <div className="mt-2 grid gap-1.5 text-xs text-muted-foreground" role="status">
      <p className="flex items-start gap-1.5">
        <Lock size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
        Soldeck still manages things in this project. Remove them first, so that Soldeck&apos;s records do not point at
        things that are gone.
      </p>
      <ul className="grid gap-1 pl-[18px]">
        {blockers.map(blocker => (
          <li key={`${blocker.kind}:${blocker.href}`}>
            {blocker.message}{' '}
            <Link href={blocker.href} className="font-medium text-primary hover:underline">{blocker.linkLabel}</Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The plain list of what Google does when a project is deleted. Also used by the tests. */
export function ProjectDeletionConsequences({ recordsBucket }: { recordsBucket: string | null }) {
  return (
    <ul className="grid list-disc gap-1.5 pl-5 text-[13px] leading-relaxed text-muted-foreground">
      <li>
        <span className="font-medium text-foreground">The project and everything in it stops working at once.</span>{' '}
        That includes everything Soldeck did not create
        {recordsBucket
          ? <> and Soldeck&apos;s records bucket (<span className="break-all font-mono text-foreground">{recordsBucket}</span>).</>
          : <> and Soldeck&apos;s records bucket, if the project has one.</>}
      </li>
      <li>
        Google keeps the project for {PROJECT_RESTORE_DAYS} days. Until then you can restore it, from Soldeck or from
        Google Cloud. After that Google deletes it for good.
      </li>
      <li>The project ID can never be used again, not even by you.</li>
      <li>During those {PROJECT_RESTORE_DAYS} days the project still counts against your project quota.</li>
      <li>
        Billing for the project stops: Google disconnects it from its billing account. What was used up to now can
        still appear on your next bill.
      </li>
    </ul>
  );
}

function AlsoInProject({ preview }: { preview: ProjectDeletionPreview }) {
  return (
    <div className="grid gap-1.5 rounded-xl border border-border bg-muted/40 p-3 text-[13px] leading-relaxed">
      <p className="font-medium text-foreground">What Soldeck can see in this project that it did not create</p>
      {preview.lastSyncedAt === null ? (
        <p className="text-muted-foreground">
          Soldeck has not finished a sync of this project, so it cannot say what else is in it. Whatever is there is
          deleted too.
        </p>
      ) : preview.unmanaged.length === 0 ? (
        <p className="text-muted-foreground">
          Nothing, at the last sync (<RelativeTime value={preview.lastSyncedAt} />).
        </p>
      ) : (
        <>
          <ul className="grid list-disc gap-0.5 pl-5 text-foreground" aria-label="Resources Soldeck did not create">
            {preview.unmanaged.map(entry => (
              <li key={entry.resourceType}>{unmanagedCountLabel(entry.resourceType, entry.count)}</li>
            ))}
          </ul>
          <p className="text-muted-foreground">
            As of the last sync (<RelativeTime value={preview.lastSyncedAt} />). All of it is deleted with the project.
          </p>
        </>
      )}
      <p className="text-xs text-muted-foreground">
        Soldeck only looks for services, jobs, databases, secrets, buckets and schedules. Anything else in the project
        (virtual machines, networks, other data) is deleted as well.
      </p>
    </div>
  );
}

/** Deletes the Google Cloud project. Shown under "Disconnect project" in the project's Danger zone. */
export function DeleteProject({ disconnected }: { disconnected: boolean }) {
  const { target, notify } = useWorkspace();
  const { gate } = useProjectAccess({ cloudTargetId: target.id, project: target.displayName || target.projectId });
  const router = useRouter();
  const inputId = useId();
  const promptId = useId();
  const [preview, setPreview] = useState<ProjectDeletionPreview | null>(null);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  const endpoint = `/api/cloud-targets/${encodeURIComponent(target.id)}/deletion`;
  const load = useCallback(async () => {
    try {
      const fresh = await fetchJson<ProjectDeletionPreview>(endpoint);
      setPreview(fresh);
      return fresh;
    } catch {
      // The row still works without it: the server checks again when the deletion is asked for.
      return null;
    }
  }, [endpoint]);

  useEffect(() => {
    if (!disconnected) void load();
  }, [disconnected, load]);

  const blockers = preview?.blockers ?? [];
  const reason = (disconnected ? 'This project is disconnected. Reconnect it first.' : null)
    ?? gate(PROJECT_DELETE_PERMISSION)
    ?? (blockers.length ? 'Remove what Soldeck manages in this project first.' : null);
  const canSubmit = !pending && text === target.projectId;

  async function openDialog() {
    if (reason) return;
    setText('');
    setError('');
    // Look again: something may have been added since the page was opened.
    const fresh = await load();
    if (fresh && fresh.blockers.length) return;
    setOpen(true);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit) return;
    setPending(true);
    setError('');
    try {
      await sendJson(endpoint, { confirmProjectId: text });
      setOpen(false);
      notify({
        tone: 'success',
        title: 'Project deleted',
        description: `Google keeps it for ${PROJECT_RESTORE_DAYS} days. You can restore it from the Projects page until then.`,
      });
      router.push('/');
      router.refresh();
    } catch (failure) {
      if (isWaitingStopped(failure)) return;
      if (failure instanceof ApiError && failure.code === PROJECT_NOT_EMPTY_CODE) {
        await load();
        setOpen(false);
        return;
      }
      setError(errorMessage(failure, 'Could not delete the project. Look at it in Google Cloud before you try again.'));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-t border-border p-4">
      <div className="min-w-0 flex-1 basis-72">
        <p className="text-[13px] font-medium text-foreground">Delete project from Google Cloud</p>
        <p className="mt-1 max-w-2xl text-[13px] leading-relaxed text-muted-foreground">
          Deletes the project{' '}
          <span className="font-mono text-foreground"><Sensitive value={target.projectId} what="project ID" kind="project-id" /></span>{' '}
          itself in Google Cloud, with everything in it. Google keeps it for {PROJECT_RESTORE_DAYS} days, and you can
          restore it until then. To only remove it from Soldeck, use Disconnect project.
        </p>
        {blockers.length > 0 && !disconnected && <Blockers blockers={blockers} />}
        {reason && blockers.length === 0 && reason !== 'Checking what your Google account can do…' && (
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
        <Trash2 size={14} aria-hidden="true" />
        Delete project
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
                  Delete <Sensitive value={target.projectId} what="project ID" kind="project-id" /> from Google Cloud?
                </span>
              </DialogTitle>
              <DialogDescription>
                This deletes the Google Cloud project itself, as your Google account. It is not the same as Disconnect
                project, which changes nothing in Google Cloud.
              </DialogDescription>
            </DialogHeader>

            <ProjectDeletionConsequences recordsBucket={preview?.recordsBucket ?? null} />
            {preview && <AlsoInProject preview={preview} />}

            <div className="grid gap-1.5">
              <p id={promptId} className="text-xs font-medium text-muted-foreground">
                Type the project ID{' '}
                <code className="rounded-md border border-border bg-muted px-1 py-0.5 font-mono text-[11.5px] text-foreground">
                  <Sensitive value={target.projectId} what="project ID" kind="project-id" />
                </code>
                {' '}to confirm
              </p>
              <Input
                id={inputId}
                name="delete-project-confirmation"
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

            {error && <InlineAlert>{error}</InlineAlert>}

            <DialogFooter>
              <DialogClose render={<Button type="button" variant="outline" disabled={pending} />}>Cancel</DialogClose>
              <Button
                type="submit"
                variant="destructive"
                disabled={!canSubmit}
                aria-busy={pending || undefined}
                className={cn('border-destructive/30')}
              >
                {pending && <LoaderCircle className="animate-spin" aria-hidden="true" />}
                {pending ? 'Deleting…' : 'Delete project'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
