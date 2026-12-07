'use client';

import Link from 'next/link';
import { Breadcrumbs } from '@/components/breadcrumbs';
import { Sensitive, useSensitivePreferences } from '@/components/sensitive';
import { workspaceHref } from '@/lib/workspace-urls';

/**
 * Shown instead of a Database or Secret page when the resource exists only in GCP and its project
 * has no workspace environment yet: the page has no workspace data to run on.
 */
export function ResourceDetailNoEnvironment({ project, name, kindLabel }: {
  project: { id: string; projectId: string };
  name: string;
  kindLabel: string;
}) {
  const { hideProjectIds } = useSensitivePreferences();
  return (
    <div className="mx-auto grid max-w-5xl gap-6">
      <Breadcrumbs project={project} current={name} />
      <section className="rounded-xl border border-border bg-card p-6">
        <h1 className="break-all font-mono text-base font-semibold tracking-tight text-foreground">{name}</h1>
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
          This {kindLabel} exists in GCP, but <Sensitive value={project.projectId} what="project ID" kind="project-id" /> does not have a workspace environment yet, so Soldeck
          cannot show its details. Open the project to create one.
        </p>
        <Link
          href={workspaceHref(project.id)}
          aria-label={hideProjectIds ? 'Open project' : undefined}
          className="mt-4 inline-flex h-8 items-center rounded-lg border border-border bg-background px-2.5 text-[13px] font-medium text-foreground transition-colors hover:bg-muted"
        >
          Open <Sensitive value={project.projectId} what="project ID" kind="project-id" interactive={false} />
        </Link>
      </section>
    </div>
  );
}
