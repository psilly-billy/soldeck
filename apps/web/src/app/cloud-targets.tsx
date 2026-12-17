'use client';

/**
 * The projects Soldeck manages. Each card shows the read-only check's notes and what the
 * signed-in Google account can do there; when APIs Soldeck needs are off, a button turns them on
 * (TurnOnNeededApis). Adding projects happens on "Add projects" (`/?add=1`),
 * which lists every project the account can see; connecting changes nothing in Google Cloud.
 */
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { ArrowUpRight, Cloud, MapPin, Plus, RefreshCw } from 'lucide-react';
import { splitVerificationNotes, type CloudTarget, type DisconnectedProjectEnvironments } from '@soldeck/core';
import { AccessLevelBadge, CapabilityChips } from '@/components/capability-chips';
import { useProjectAccess } from '@/components/project-access';
import { Sensitive, useSensitivePreferences } from '@/components/sensitive';
import { TurnOnNeededApis } from '@/components/turn-on-needed-apis';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Button, buttonVariants } from '@/components/ui/button';
import { errorMessage, fetchJson } from '@/lib/api';
import { fetchWhenFree } from '@/lib/change-queue';
import { workspaceHref } from '@/lib/workspace-urls';

const endpoint = '/api/cloud-targets';

/** Starts the read-only connection check of a managed project (202, no body). */
export async function startConnectionCheck(targetId: string): Promise<void> {
  const response = await fetchWhenFree(`${endpoint}/${encodeURIComponent(targetId)}`, { method: 'POST', cache: 'no-store' });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
    throw new Error(typeof body?.error === 'string' && body.error ? body.error : 'Could not start the check.');
  }
}

export const statusLabels: Record<CloudTarget['status'], string> = {
  unverified: 'Not checked yet',
  verifying: 'Checking…',
  healthy: 'Connected',
  failed: "Can't reach it",
};

/** What the signed-in account can do in one managed project. */
function ProjectAccessSummary({ target }: { target: CloudTarget }) {
  const { access, loading } = useProjectAccess({ cloudTargetId: target.id, project: target.displayName || target.projectId });
  if (loading && !access) return <p className="text-xs text-muted-foreground">Checking what your Google account can do…</p>;
  if (!access) return null;
  return (
    <div className="grid gap-1.5">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        Your Google account here: <AccessLevelBadge access={access} />
      </div>
      <CapabilityChips access={access} />
    </div>
  );
}

export function CloudTargets({ disconnectedProjects = [] }: { disconnectedProjects?: DisconnectedProjectEnvironments[] } = {}) {
  const { hideProjectIds } = useSensitivePreferences();
  const [targets, setTargets] = useState<CloudTarget[] | null>(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState('');
  /** Projects whose "Turn on the APIs Soldeck needs" run is in progress: their "Check again" waits for it. */
  const [apisActive, setApisActive] = useState<ReadonlySet<string>>(() => new Set());
  const apisActiveChange = useCallback((targetId: string, active: boolean) => {
    setApisActive(current => {
      if (current.has(targetId) === active) return current;
      const next = new Set(current);
      if (active) next.add(targetId); else next.delete(targetId);
      return next;
    });
  }, []);
  const hasVerifying = targets?.some(target => target.status === 'verifying');
  const disconnectedKey = disconnectedProjects.map(project => project.id).join(',');

  const refresh = useCallback(async (signal?: AbortSignal) => {
    setTargets(await fetchJson<CloudTarget[]>(endpoint, { signal }));
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    const load = () => {
      void refresh(abort.signal).catch(failure => {
        if (!abort.signal.aborted) setError(errorMessage(failure, 'Could not load your projects.'));
      });
    };
    load();
    const timer = setInterval(load, hasVerifying ? 1800 : 12000);
    return () => {
      abort.abort();
      clearInterval(timer);
    };
  }, [hasVerifying, refresh, disconnectedKey]);

  /** Runs the read-only check again: what can the account reach and do in this project. */
  async function checkAgain(targetId: string) {
    setError('');
    setPending(targetId);
    try {
      await startConnectionCheck(targetId);
      await refresh();
    } catch (failure) {
      setError(errorMessage(failure, 'Could not start the check.'));
    } finally {
      setPending('');
    }
  }

  return (
    <>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="mb-5 flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-border pb-3 text-xs text-muted-foreground" aria-live="polite">
        <span className="flex items-center gap-2"><Cloud size={15} aria-hidden="true" /><strong className="text-foreground">{targets?.length ?? '-'}</strong> managed projects</span>
        <span className="flex items-center gap-2"><span className="size-1.5 rounded-full bg-emerald-600" /><strong className="text-foreground">{targets?.filter(t => t.status === 'healthy').length ?? '-'}</strong> connected</span>
      </div>
      <section aria-label="Managed projects" className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
        {targets === null && <p className="empty lg:col-span-2" aria-live="polite">Loading projects…</p>}
        {targets?.length === 0 && (
          <div className="empty lg:col-span-2">
            <p>Soldeck does not manage any project yet. Choose from the projects your Google account can see.</p>
            <Link href="/?add=1" className={buttonVariants({ variant: 'default', className: 'primary mt-4' })}>
              <Plus size={14} aria-hidden="true" />Add projects
            </Link>
          </div>
        )}
        {targets?.map(target => (
          <Card key={target.id} className="target group relative !mt-0 gap-0 overflow-visible p-0 transition-colors hover:border-foreground/25 focus-within:ring-2 focus-within:ring-ring">
            <CardHeader className="p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex min-w-0 items-center gap-3">
                  <span className="icon-tile"><Cloud size={19} strokeWidth={1.7} aria-hidden="true" /></span>
                  <div className="min-w-0">
                    <h2 className="truncate text-base font-semibold tracking-tight">
                      <Link
                        href={workspaceHref(target.id)}
                        aria-label={hideProjectIds && (!target.displayName || target.displayName === target.projectId) ? 'Open project' : undefined}
                        className="inline-flex max-w-full items-center gap-1.5 after:absolute after:inset-0 after:z-0 after:content-[''] hover:underline focus-visible:outline-none"
                      >
                        <span className="truncate">
                          {!target.displayName || target.displayName === target.projectId
                            ? <Sensitive value={target.projectId} what="project ID" kind="project-id" interactive={false} className="truncate" />
                            : target.displayName}
                        </span>
                        <ArrowUpRight size={14} className="shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5" aria-hidden="true" />
                      </Link>
                    </h2>
                    <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-2">
                      {target.displayName && target.displayName !== target.projectId && (
                        <span className="meta-chip relative z-10 font-mono">
                          <Sensitive value={target.projectId} what="project ID" kind="project-id" />
                        </span>
                      )}
                      <span className="meta-chip"><MapPin size={12} className="shrink-0" aria-hidden="true" />{target.defaultRegion}</span>
                    </div>
                  </div>
                </div>
                <span className={'status ' + target.status} aria-live="polite">{statusLabels[target.status]}</span>
              </div>
            </CardHeader>
            <CardContent className="grid gap-3 px-5 pb-5">
              <VerificationNotes notes={target.diagnostics} />
              {/* Mounted while a check runs (notes empty), so a run's lines and outcome stay; it offers only when healthy. */}
              <div className="relative z-10 empty:hidden">
                <TurnOnNeededApis cloudTargetId={target.id} project={target.displayName || target.projectId} notes={target.diagnostics}
                  healthy={target.status === 'healthy'}
                  onChecked={() => refresh().catch(() => {})}
                  onActiveChange={active => apisActiveChange(target.id, active)} />
              </div>
              <div className="relative z-10">
                <ProjectAccessSummary target={target} />
              </div>
              <div className="relative z-10 flex flex-wrap items-center gap-2 border-t border-border pt-4">
                <Button variant="outline" className="secondary" type="button"
                  disabled={pending === target.id || target.status === 'verifying' || apisActive.has(target.id)}
                  onClick={() => void checkAgain(target.id)}>
                  <RefreshCw size={13} aria-hidden="true" />{target.status === 'failed' ? 'Try again' : 'Check again'}
                </Button>
              </div>
            </CardContent>
          </Card>
        ))}
      </section>
    </>
  );
}

/**
 * The connection check's notes: what the account can do in the project as information, and the
 * problems (an API that is off, a project it cannot see) in the red list below it.
 */
function VerificationNotes({ notes }: { notes: readonly string[] }) {
  const { info, problems } = splitVerificationNotes(notes);
  return (
    <>
      {info.length > 0 && (
        <div className="relative z-10 grid gap-1 text-[13px] text-foreground" data-testid="verification-info" aria-live="polite">
          {info.map(message => <p key={message}>{message}</p>)}
        </div>
      )}
      {problems.length > 0 && (
        <ul className="diagnostics relative z-10 !mt-0" aria-live="polite" data-testid="verification-problems">
          {problems.map(message => <li key={message}>{message}</li>)}
        </ul>
      )}
    </>
  );
}
