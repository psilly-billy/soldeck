'use client';

/**
 * Settings: "Projects you can no longer reach (N)". Projects Soldeck stores that Google no longer
 * shows to the signed-in account (its access was removed, or the project was added without access
 * by an older Soldeck).
 *
 * The project IDs of those this account could reach before are listed: Google showed them to this
 * account, so they are its own history. Records no account ever reached are only counted, because
 * nothing says this account ever had anything to do with them (docs/adr/0006). Either way the user
 * types the project ID to act on one.
 *
 * The section is rendered here, not by the page, so the sentence that says what happened stays on
 * screen after the last project is gone and the page drops the count.
 */
import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { CloudOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Panel, SectionHeader } from '@/components/workspace/primitives';
import { errorMessage, sendJson } from '@/lib/api';

const PROJECT_ID_PATTERN = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

export interface UnreachableProjectsProps {
  /** Projects this account could reach before. */
  projectIds: string[];
  /** Records no account ever reached: a count only. */
  neverReached: number;
}

export function UnreachableProjects({ projectIds, neverReached }: UnreachableProjectsProps) {
  const router = useRouter();
  const [projectId, setProjectId] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const count = projectIds.length + neverReached;

  async function submit(event: FormEvent) {
    event.preventDefault();
    const typed = projectId.trim();
    setDone('');
    if (!PROJECT_ID_PATTERN.test(typed)) {
      setError('Type a Google Cloud project ID, such as my-shop-prod.');
      return;
    }
    setPending(true);
    setError('');
    try {
      const answer = await sendJson<{ message?: string }>('/api/cloud-targets/unreachable/disconnect', { projectId: typed });
      setProjectId('');
      setDone(`${typed}: ${answer?.message ?? 'Done. Nothing changed in Google Cloud.'}`);
      router.refresh();
    } catch (failure) {
      setError(errorMessage(failure, 'Could not disconnect the project. Try again.'));
    } finally {
      setPending(false);
    }
  }

  if (count === 0 && !done) return null;

  return (
    <section id="unreachable-projects" className="grid gap-3 scroll-mt-6" aria-label="Projects you can no longer reach">
      <SectionHeader
        title={count > 0 ? `Projects you can no longer reach (${count})` : 'Projects you can no longer reach'}
        icon={<CloudOff size={15} className="text-muted-foreground" aria-hidden="true" />}
        description="Projects Soldeck stores that Google Cloud no longer shows to this account."
      />
      <Panel className="grid gap-3 p-4 sm:p-5" data-testid="unreachable-projects">
        {count > 0 && (
          <>
            <p className="text-sm leading-relaxed text-foreground">
              Soldeck stores {count === 1 ? 'a project' : `${count} projects`} that Google Cloud no longer shows to your account.
              Your access may have been removed, or the project was added without access.
            </p>
            {projectIds.length > 0 && (
              <div className="grid gap-1">
                <p className="text-xs text-muted-foreground">
                  {projectIds.length === 1 ? 'A project your account could reach before:' : 'Projects your account could reach before:'}
                </p>
                <ul className="flex flex-wrap gap-2" data-testid="unreachable-project-ids">
                  {projectIds.map(id => (
                    <li key={id}><code className="rounded bg-muted px-1.5 py-0.5 text-xs">{id}</code></li>
                  ))}
                </ul>
              </div>
            )}
            {neverReached > 0 && (
              <p className="text-xs leading-relaxed text-muted-foreground" data-testid="unreachable-never-reached">
                {neverReached === 1
                  ? 'One was added by an older Soldeck without access, and no Google account has reached it since, so Soldeck does not show its project ID. If you know it, type it below.'
                  : `${neverReached} were added by an older Soldeck without access, and no Google account has reached them since, so Soldeck does not show their project IDs. If you know one, type it below.`}
              </p>
            )}
            <p className="text-xs leading-relaxed text-muted-foreground">
              If you should still have access, ask the project&apos;s owner to give your account a role again; the project then shows
              in Soldeck again within 15 minutes. To stop seeing one, type its project ID and disconnect it. Soldeck asks Google Cloud
              once more first. If another Google account that uses this Soldeck can still reach the project, it is only removed from
              your list and Soldeck keeps managing it for that account. Nothing changes in Google Cloud: what Soldeck created there
              keeps running, and is billed, until someone with access removes it.
            </p>
            <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
              <label className="grid min-w-0 flex-1 basis-56 gap-1 text-xs font-medium text-foreground">
                Project ID
                <Input value={projectId} onChange={event => setProjectId(event.target.value)} placeholder="my-shop-prod"
                  maxLength={30} autoComplete="off" spellCheck={false} />
              </label>
              <Button type="submit" variant="outline" disabled={pending || !projectId.trim()}>
                {pending ? 'Disconnecting…' : 'Disconnect'}
              </Button>
            </form>
          </>
        )}
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
        {done && <p role="status" className="text-xs text-foreground">{done}</p>}
      </Panel>
    </section>
  );
}
