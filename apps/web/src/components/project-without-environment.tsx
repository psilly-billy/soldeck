'use client';

/**
 * A connected project that has no environment. Every project gets its default environment when it
 * is added; one can be without only when its last environment was forgotten or deleted, or when it
 * was added by an older Soldeck and never opened. Opening the page writes nothing (a page view
 * never changes anything): this button creates the environment, with the same settings a new
 * project gets.
 */
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { ApiError, errorMessage, sendJson } from '@/lib/api';
import { withSearchParams, workspaceHref, type PageSearchParams } from '@/lib/workspace-urls';

const SETTINGS = { protectionTier: 'standard', reviewChanges: true } as const;

export function ProjectWithoutEnvironment({ cloudTargetId, projectName, query }: {
  cloudTargetId: string;
  projectName: string;
  query?: PageSearchParams;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  async function create() {
    setPending(true);
    setError('');
    const url = `/api/cloud-targets/${encodeURIComponent(cloudTargetId)}/environments`;
    try {
      let environment: { id: string };
      try {
        environment = await sendJson<{ id: string }>(url, { name: 'default', ...SETTINGS });
      } catch (failure) {
        // "default" is taken by an environment of an earlier record of this project ID.
        if (!(failure instanceof ApiError) || failure.status !== 409) throw failure;
        environment = await sendJson<{ id: string }>(url, { name: `default-${cloudTargetId.slice(0, 8)}`, ...SETTINGS });
      }
      router.push(withSearchParams(workspaceHref(cloudTargetId, environment.id), query));
      router.refresh();
    } catch (failure) {
      setError(errorMessage(failure, 'Could not create the environment. Try again.'));
      setPending(false);
    }
  }

  return (
    <main id="main-content" className="page-content">
      <section className="grid max-w-2xl gap-3 rounded-xl border border-border bg-card p-5" aria-label="No environment yet"
        data-testid="project-without-environment">
        <h1 className="text-base font-semibold text-foreground">{projectName} has no environment</h1>
        <p className="text-sm leading-relaxed text-muted-foreground">
          Soldeck keeps what you build in a project inside an environment. Create the default one to continue.
          It reviews every change to resources before it is applied, and creating it changes nothing in Google Cloud.
        </p>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <div>
          <Button type="button" className="primary" disabled={pending} onClick={() => void create()}>
            {pending ? 'Creating…' : 'Create the default environment'}
          </Button>
        </div>
      </section>
    </main>
  );
}
