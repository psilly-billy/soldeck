'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { CloudOff, RefreshCw, ShieldCheck } from 'lucide-react';
import type { DisconnectedProjectEnvironments } from '@soldeck/core';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { RelativeTime } from '@/components/relative-time';
import { Sensitive, useSensitivePreferences } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import { fetchWhenFree } from '@/lib/change-queue';
import { workspaceHref } from '@/lib/workspace-urls';

async function reconnectCloudTarget(targetId: string) {
  const response = await fetchWhenFree(`/api/cloud-targets/${encodeURIComponent(targetId)}/reconnect`, {
    method: 'POST',
    cache: 'no-store',
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error || 'Could not reconnect the project. Try again.');
  }
}

/**
 * Disconnected projects that still hold environments. Their workspaces open read-only, and
 * this list is the only place on the Projects page that links to them.
 */
export function DisconnectedProjects({ projects }: { projects: DisconnectedProjectEnvironments[] }) {
  const router = useRouter();
  const { hideProjectIds } = useSensitivePreferences();
  const [confirmProject, setConfirmProject] = useState<DisconnectedProjectEnvironments | null>(null);

  if (projects.length === 0) return null;

  return (
    <section aria-labelledby="disconnected-projects-heading" className="mt-10 border-t border-border pt-5">
      <h2 id="disconnected-projects-heading" className="flex items-center gap-2 text-sm font-medium text-foreground">
        <CloudOff size={15} className="text-muted-foreground" aria-hidden="true" />
        Disconnected projects with environments
      </h2>
      <p className="mt-1 text-xs text-muted-foreground">
        These environments open read-only. Reconnect the project to sync, deploy, or change resources.
        Reconnecting changes nothing in Google Cloud.
      </p>
      <ul className="mt-3 divide-y divide-border overflow-hidden rounded-xl border border-border bg-card text-[13px]">
        {projects.map(project => (
          <li key={project.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5">
            <span className="min-w-0 break-all font-mono font-medium text-foreground">
              <Sensitive value={project.projectId} what="project ID" kind="project-id" className="break-all" />
            </span>
            <span className="text-xs text-muted-foreground">
              Disconnected <RelativeTime value={new Date(project.disconnectedAt).toISOString()} />
            </span>
            <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 sm:ml-auto">
              {project.environments.map(environment => (
                <Link
                  key={environment.id}
                  href={workspaceHref(project.id, environment.id)}
                  className="inline-flex items-center gap-1 rounded font-mono text-xs text-primary hover:underline"
                >
                  {environment.name}
                  {environment.protectionTier === 'protected' && (
                    <ShieldCheck size={11} className="text-warning" aria-label="Protected" />
                  )}
                </Link>
              ))}
              <Button
                type="button"
                variant="outline"
                size="xs"
                aria-label={hideProjectIds ? 'Reconnect project' : `Reconnect ${project.projectId}`}
                onClick={() => setConfirmProject(project)}
              >
                <RefreshCw size={12} aria-hidden="true" />
                Reconnect
              </Button>
            </span>
          </li>
        ))}
      </ul>
      <ConfirmDialog
        open={confirmProject !== null}
        onOpenChange={open => { if (!open) setConfirmProject(null); }}
        title={confirmProject
          ? <>Reconnect <Sensitive value={confirmProject.projectId} what="project ID" kind="project-id" />?</>
          : 'Reconnect project?'}
        description="Its environments and history come back, and Soldeck checks the connection."
        confirmLabel="Reconnect"
        pendingLabel="Reconnecting…"
        onConfirm={async () => {
          if (!confirmProject) return;
          await reconnectCloudTarget(confirmProject.id);
          setConfirmProject(null);
          router.refresh();
        }}
      />
    </section>
  );
}
