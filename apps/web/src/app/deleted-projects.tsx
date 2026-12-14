'use client';

/**
 * Projects deleted in Google Cloud (round 21), on the Projects page under the managed ones. A
 * project lands here when it was deleted from Soldeck, or when Soldeck finds it deleted during a
 * check or a sync. Google keeps a deleted project for 30 days: until then **Restore** brings it
 * back. After that it can only be removed from this list. Its Activity history stays either way.
 */
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { History, RotateCcw, Trash2, X } from 'lucide-react';
import type { DeletedProject } from '@soldeck/core';
import { momentInWords, PROJECT_RESTORE_DAYS } from '@soldeck/core';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { RelativeTime } from '@/components/relative-time';
import { Sensitive, useSensitivePreferences } from '@/components/sensitive';
import { Button, buttonVariants } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { errorMessage, fetchJson } from '@/lib/api';
import { fetchWhenFree } from '@/lib/change-queue';
import { workspaceHref } from '@/lib/workspace-urls';

/** "7 January 2027 at 10:00 UTC": the same on the server and in every browser, with its time zone. */
export function restoreDeadline(value: string): string {
  return momentInWords(value);
}

async function post(url: string, fallback: string): Promise<unknown> {
  const response = await fetchWhenFree(url, { method: 'POST', cache: 'no-store' });
  const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
  if (!response.ok) throw new Error(typeof body?.error === 'string' && body.error ? body.error : fallback);
  return body;
}

function StatusLine({ project }: { project: DeletedProject }) {
  if (project.status === 'restorable') {
    return <span className="font-medium text-foreground">Deleted, restorable until {restoreDeadline(project.restorableUntil)}</span>;
  }
  if (project.status === 'active_again') {
    return <span className="font-medium text-foreground">Restored outside Soldeck: active again in Google Cloud</span>;
  }
  if (project.status === 'not_visible') {
    return <span className="font-medium text-foreground">Deleted, not visible to your Google account</span>;
  }
  if (project.status === 'unknown') {
    // Past the 30 days, but Google has not answered: not called gone for good until it does.
    return <span className="font-medium text-foreground">Deleted over {PROJECT_RESTORE_DAYS} days ago, no answer from Google Cloud yet</span>;
  }
  return <span className="font-medium text-foreground">Permanently deleted</span>;
}

export function DeletedProjects({ initial }: { initial: DeletedProject[] }) {
  const router = useRouter();
  const { hideProjectIds } = useSensitivePreferences();
  const [projects, setProjects] = useState(initial);
  const [restore, setRestore] = useState<DeletedProject | null>(null);
  const [remove, setRemove] = useState<DeletedProject | null>(null);
  const [note, setNote] = useState('');

  const refresh = useCallback(async () => {
    try {
      setProjects((await fetchJson<{ projects: DeletedProject[] }>('/api/deleted-projects')).projects);
      setNote('');
    } catch (failure) {
      setNote(errorMessage(failure, 'Soldeck could not ask Google Cloud about the deleted projects.'));
    }
  }, []);

  // The server sent what Soldeck recorded. Ask Google what it says now (read-only).
  const initialKey = initial.map(project => project.id).join(',');
  useEffect(() => {
    setProjects(initial);
    if (initial.length) void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialKey, refresh]);

  if (projects.length === 0) return null;

  const name = (project: DeletedProject) => (hideProjectIds ? 'project' : project.projectId);

  return (
    <section aria-labelledby="deleted-projects-heading" className="mt-10 border-t border-border pt-5">
      <h2 id="deleted-projects-heading" className="flex items-center gap-2 text-sm font-medium text-foreground">
        <Trash2 size={15} className="text-muted-foreground" aria-hidden="true" />
        Deleted projects
      </h2>
      <p className="mt-1 max-w-3xl text-xs text-muted-foreground">
        These projects were deleted in Google Cloud. Google keeps a deleted project for {PROJECT_RESTORE_DAYS} days and
        then deletes it for good. Until then it still counts against your project quota. This is not the same as a
        disconnected project, where nothing changed in Google Cloud.
      </p>
      {note && <p className="mt-2 text-xs text-muted-foreground" role="status">{note}</p>}
      <ul className="mt-3 divide-y divide-border overflow-hidden rounded-xl border border-border bg-card text-[13px]">
        {projects.map(project => (
          <li key={project.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
            <div className="grid min-w-0 flex-1 basis-64 gap-0.5">
              <span className="min-w-0 break-all font-mono font-medium text-foreground">
                <Sensitive value={project.projectId} what="project ID" kind="project-id" className="break-all" />
              </span>
              <span className="text-xs"><StatusLine project={project} /></span>
              <span className="text-xs text-muted-foreground">
                Deleted{' '}
                {project.deletedFrom === 'soldeck'
                  ? project.deletedBy
                    ? <>from Soldeck by <Sensitive value={project.deletedBy} what="email address" /></>
                    : 'from Soldeck'
                  : 'outside Soldeck'}
                {' · '}<RelativeTime value={project.deletedAt} />
                {project.note ? <>. {project.note}</> : null}
              </span>
            </div>
            <span className="flex flex-wrap items-center gap-2">
              <Link
                href={`/activity?projectId=${encodeURIComponent(project.id)}`}
                className={buttonVariants({ variant: 'ghost', size: 'xs' })}
                aria-label={`History of ${name(project)}`}
              >
                <History size={12} aria-hidden="true" />
                History
              </Link>
              {project.status !== 'permanently_deleted' && project.status !== 'unknown' && (
                <GatedButton
                  type="button"
                  variant="outline"
                  size="xs"
                  reason={project.restoreDisabledReason}
                  aria-label={project.status === 'active_again' ? `Add ${name(project)} back to Soldeck` : `Restore ${name(project)}`}
                  onClick={() => setRestore(project)}
                >
                  <RotateCcw size={12} aria-hidden="true" />
                  {project.status === 'active_again' ? 'Add back to Soldeck' : 'Restore'}
                </GatedButton>
              )}
              {(project.status === 'active_again' || project.status === 'permanently_deleted') && (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  aria-label={`Remove ${name(project)} from the list`}
                  onClick={() => setRemove(project)}
                >
                  <X size={12} aria-hidden="true" />
                  Remove from list
                </Button>
              )}
            </span>
          </li>
        ))}
      </ul>

      <ConfirmDialog
        open={restore !== null}
        onOpenChange={open => { if (!open) setRestore(null); }}
        title={restore
          ? restore.status === 'active_again'
            ? <>Add <Sensitive value={restore.projectId} what="project ID" kind="project-id" /> back to Soldeck?</>
            : <>Restore <Sensitive value={restore.projectId} what="project ID" kind="project-id" />?</>
          : 'Restore project?'}
        description={restore?.status === 'active_again' ? (
          <p>
            Somebody already restored this project in Google Cloud. Soldeck manages it again, with its environments and
            history. Nothing changes in Google Cloud.
          </p>
        ) : (
          <>
            <p>
              Soldeck asks Google to restore the project, as your Google account, and then manages it again with its
              environments and history.
            </p>
            <ul className="mt-2 grid list-disc gap-1.5 pl-5">
              <li>
                <span className="font-medium text-foreground">Some things may not come back as they were.</span>{' '}
                Google can delete some data sooner than {PROJECT_RESTORE_DAYS} days, for example Cloud Storage buckets and
                Pub/Sub. Soldeck&apos;s records bucket may be gone too; Soldeck makes a new one at the next change.
              </li>
              <li>It can take up to 36 hours until everything in the project works again. Some services may have to be started again by hand.</li>
              <li>Billing is not switched back on. Link the project to a billing account again in Google Cloud.</li>
            </ul>
          </>
        )}
        confirmLabel={restore?.status === 'active_again' ? 'Add back to Soldeck' : 'Restore project'}
        pendingLabel={restore?.status === 'active_again' ? 'Adding…' : 'Restoring…'}
        onConfirm={async () => {
          if (!restore) return;
          const body = await post(`/api/cloud-targets/${encodeURIComponent(restore.id)}/deletion/restore`,
            'Could not restore the project. Look at it in Google Cloud before you try again.') as { project?: { id?: string } } | null;
          setRestore(null);
          router.push(workspaceHref(body?.project?.id ?? restore.id));
          router.refresh();
        }}
      />
      <ConfirmDialog
        open={remove !== null}
        onOpenChange={open => { if (!open) setRemove(null); }}
        title={remove
          ? <>Remove <Sensitive value={remove.projectId} what="project ID" kind="project-id" /> from the list?</>
          : 'Remove from the list?'}
        description={(
          <p>
            Soldeck stops listing this project. Its history stays in Activity. Nothing changes in Google Cloud.
          </p>
        )}
        confirmLabel="Remove from list"
        pendingLabel="Removing…"
        onConfirm={async () => {
          if (!remove) return;
          await post(`/api/cloud-targets/${encodeURIComponent(remove.id)}/deletion/dismiss`, 'Could not remove the project from the list. Try again.');
          setProjects(current => current.filter(project => project.id !== remove.id));
          setRemove(null);
          router.refresh();
        }}
      />
    </section>
  );
}
