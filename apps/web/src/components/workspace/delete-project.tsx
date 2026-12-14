'use client';

/**
 * "Delete project" in the project's Danger zone: deletes the Google Cloud project
 * itself, as the signed-in account. It is not Disconnect, which changes nothing in Google Cloud.
 *
 * The button is disabled only when Google would refuse (`resourcemanager.projects.delete`) or
 * while Soldeck still manages something in the project. That second rule protects Soldeck's
 * records, so it cannot be confirmed away: the row says what to remove first, with links.
 *
 * Opening the dialog reads the project again from Google Cloud, as the signed-in account
 * (`/deletion/contents`, read-only), and lists everything that goes with it, whoever made it:
 * another Soldeck install, every bucket holding Soldeck's records, people outside Soldeck. The
 * project cannot be deleted from the dialog before that list, or the reason it is missing, is shown.
 */
import { useCallback, useEffect, useId, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { LoaderCircle, Lock, Trash2, TriangleAlert } from 'lucide-react';
import { cn } from 'cn';
import type { ProjectContents, ProjectDeletionBlocker, ProjectDeletionPreview } from '@soldeck/core';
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
import { resourceCountLabel } from '../../../../../packages/core/src/project-disconnect';
import { InlineAlert } from './primitives';
import { useWorkspace } from './workspace-context';

/** "2 buckets", "1 Cloud Scheduler job": the kinds Soldeck lists, in plain words. */
export function unmanagedCountLabel(resourceType: string, count: number): string {
  return resourceCountLabel(resourceType, count);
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
export function ProjectDeletionConsequences({ recordsBuckets, mayBeMore = false }: {
  recordsBuckets: readonly string[] | null;
  /** Not every bucket was looked at: there may be records buckets the list does not name. */
  mayBeMore?: boolean;
}) {
  return (
    <ul className="grid list-disc gap-1.5 pl-5 text-[13px] leading-relaxed text-muted-foreground">
      <li>
        <span className="font-medium text-foreground">The project and everything in it stops working at once.</span>{' '}
        That is everything in it, whoever made it: this Soldeck install, another Soldeck install, or people outside
        Soldeck
        {recordsBuckets && recordsBuckets.length > 0
          ? <>, and every bucket holding Soldeck&apos;s records ({recordsBuckets.map((name, index) => (
            <span key={name}>{index > 0 && ', '}<span className="break-all font-mono text-foreground">{name}</span></span>
          ))}{mayBeMore ? ', and any other' : ''}).</>
          : recordsBuckets && !mayBeMore
            ? <>.</>
            : <>, and Soldeck&apos;s records buckets, if the project has any.</>}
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

const KIND_PLURALS: Record<string, string> = {
  service: 'Cloud Run services', job: 'Cloud Run jobs', database: 'Cloud SQL databases', secret: 'secrets',
  bucket: 'buckets', schedule: 'Cloud Scheduler jobs',
};

function Counts({ label, counts }: { label: string; counts: ProjectContents['notSoldeck'] }) {
  return (
    <ul className="grid list-disc gap-0.5 pl-5 text-foreground" aria-label={label}>
      {counts.map(entry => <li key={entry.resourceType}>{unmanagedCountLabel(entry.resourceType, entry.count)}</li>)}
    </ul>
  );
}

/**
 * Everything in the project, as the dialog lists it before the user confirms: read just now from
 * Google Cloud, or from the latest sync when Google could not be read (and it says so).
 */
export function ProjectContentsList({ contents }: { contents: ProjectContents }) {
  const nothing = !contents.thisInstall.length && !contents.otherInstalls.length && !contents.recordsBuckets.length &&
    !contents.soldeckSystem.length && !contents.notSoldeck.length;
  return (
    <div className="grid gap-2 rounded-xl border border-border bg-muted/40 p-3 text-[13px] leading-relaxed" data-testid="project-contents">
      <p className="font-medium text-foreground">Everything in this project is deleted with it</p>
      {contents.readProblem && (
        <p className={cn(contents.signInRequired ? 'font-medium text-warning' : 'text-muted-foreground')} role="status"
          data-testid={contents.signInRequired ? 'contents-sign-in' : 'contents-read-problem'}>
          {contents.readProblem}
        </p>
      )}
      {contents.source === 'google'
        ? <p className="text-muted-foreground">Read from Google Cloud just now, as your Google account.</p>
        : contents.readAt === null
          ? <p className="text-muted-foreground">Soldeck has not finished a sync of this project, so it cannot say what is in it. Whatever is there is deleted too.</p>
          : <p className="text-muted-foreground">Not read just now: as of the latest sync (<RelativeTime value={contents.readAt} />).</p>}
      {/* "Nothing" only when everything was read: a list Google did not show completely is not empty. */}
      {nothing && contents.readAt !== null && contents.source === 'google' && contents.incomplete.length === 0 &&
        <p className="text-muted-foreground">Soldeck found nothing in it.</p>}
      {contents.otherInstalls.length > 0 && (
        <div className="grid gap-0.5">
          <p className="text-foreground">Made by another Soldeck install. That install stops working for them:</p>
          <Counts label="Resources another Soldeck install made" counts={contents.otherInstalls} />
        </div>
      )}
      {contents.recordsBuckets.length > 0 && (
        <div className="grid gap-0.5">
          <p className="text-foreground">Buckets holding Soldeck&apos;s records (possibly another install&apos;s too):</p>
          <ul className="grid list-disc gap-0.5 pl-5 text-foreground" aria-label="Buckets holding Soldeck's records">
            {contents.recordsBuckets.map(bucket => (
              <li key={bucket.name}><span className="break-all font-mono">{bucket.name}</span>
                {bucket.current && <span className="text-muted-foreground"> (this project&apos;s records)</span>}</li>
            ))}
          </ul>
        </div>
      )}
      {contents.soldeckSystem.length > 0 && (
        <div className="grid gap-0.5">
          <p className="text-foreground">Part of Soldeck itself:</p>
          <ul className="grid list-disc gap-0.5 pl-5 text-foreground" aria-label="Soldeck system resources">
            {contents.soldeckSystem.map(item => <li key={`${item.resourceType}:${item.name}`} className="break-all font-mono">{item.name}</li>)}
          </ul>
        </div>
      )}
      {contents.thisInstall.length > 0 && (
        <div className="grid gap-0.5">
          <p className="text-foreground">Made by this Soldeck install:</p>
          <Counts label="Resources this Soldeck install made" counts={contents.thisInstall} />
        </div>
      )}
      {contents.notSoldeck.length > 0 && (
        <div className="grid gap-0.5">
          <p className="text-foreground">Made outside Soldeck:</p>
          <Counts label="Resources Soldeck did not create" counts={contents.notSoldeck} />
        </div>
      )}
      {contents.incomplete.length > 0 && (
        <p className="text-xs text-muted-foreground">
          Google Cloud did not show Soldeck all of the {contents.incomplete.map(kind => KIND_PLURALS[kind] ?? kind).join(', ')} in this project.
          {contents.lastSyncAt
            ? <> For those, the list also has what the latest sync found (<RelativeTime value={contents.lastSyncAt} />).</>
            : <> For those, the list also has what Soldeck&apos;s records hold.</>}{' '}
          There may be more.
        </p>
      )}
      {contents.uncheckedBuckets > 0 && (
        <p className="text-xs text-muted-foreground">
          Soldeck could not look into {unmanagedCountLabel('bucket', contents.uncheckedBuckets)} for its records. They may hold Soldeck&apos;s records too.
        </p>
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
  const [contents, setContents] = useState<ProjectContents | null>(null);
  const [contentsError, setContentsError] = useState('');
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
  // What is known already comes before the account check, which says "Checking…" until Google answers.
  const reason = (disconnected ? 'This project is disconnected. Reconnect it first.' : null)
    ?? (blockers.length ? 'Remove what Soldeck manages in this project first.' : null)
    ?? gate(PROJECT_DELETE_PERMISSION);
  // What goes with the project is shown before the user can confirm (or why it could not be read).
  const canSubmit = !pending && text === target.projectId && (contents !== null || contentsError !== '');

  async function openDialog() {
    if (reason) return;
    setText('');
    setError('');
    // Look again: something may have been added since the page was opened.
    const fresh = await load();
    if (fresh && fresh.blockers.length) return;
    setContents(null);
    setContentsError('');
    setOpen(true);
    // Read live from Google Cloud as the signed-in account: what other installs made, every records bucket.
    try {
      setContents(await fetchJson<ProjectContents>(`${endpoint}/contents`));
    } catch (failure) {
      setContentsError(errorMessage(failure,
        'Soldeck could not list what is in this project. Everything in it is deleted with it, whoever made it.'));
    }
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

            <ProjectDeletionConsequences
              recordsBuckets={contents ? contents.recordsBuckets.map(bucket => bucket.name) : null}
              mayBeMore={!contents || contents.source !== 'google' || contents.incomplete.includes('bucket') || contents.uncheckedBuckets > 0}
            />
            {contents
              ? <ProjectContentsList contents={contents} />
              : contentsError
                ? <InlineAlert>{contentsError}</InlineAlert>
                : (
                  <p className="flex items-center gap-2 text-[13px] text-muted-foreground" role="status">
                    <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
                    Reading what is in this project from Google Cloud…
                  </p>
                )}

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
