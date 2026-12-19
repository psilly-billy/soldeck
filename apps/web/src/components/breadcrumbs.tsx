'use client';

import { Fragment, type ReactNode } from 'react';
import Link from 'next/link';
import { ChevronRight } from 'lucide-react';
import { cn } from 'cn';
import { Sensitive, SensitiveProjectText, useSensitivePreferences } from '@/components/sensitive';
import { PROJECT_NOUN } from '@/lib/ui-labels';
import { workspaceHref } from '@/lib/workspace-urls';

/**
 * The one breadcrumb trail used across Soldeck:
 * `Projects > {project} > {environment} > {resource}`.
 *
 * - "Projects" links to `/`.
 * - `{project}` is the GCP project ID and links to the project workspace.
 * - `{environment}` links to that Environment's workspace when it is passed as `{ id, name }`.
 *   A bare name renders as plain text. It is left out when the resource has no Environment,
 *   for example a resource that exists only in GCP.
 * - `environmentSlot` replaces the Environment crumb with custom content, for example the
 *   environment switcher on the workspace itself.
 * - The last crumb is the current page. On the workspace itself that is the Environment.
 * - `environment.href` and `projectHref` override where those crumbs lead, for example back to
 *   the Resources tab a detail page was opened from.
 */
export function Breadcrumbs({ project, projectHref, environment, environmentSlot, current, className }: {
  project: { id: string; projectId: string };
  /** Overrides the project crumb's link. Defaults to the project workspace. */
  projectHref?: string;
  environment?: string | { id: string; name: string; href?: string } | null;
  /** Rendered in place of the Environment crumb. */
  environmentSlot?: ReactNode;
  /** The current page, for example a Service name. Omit on the workspace itself. */
  current?: string | null;
  className?: string;
}) {
  const { hideProjectIds } = useSensitivePreferences();
  const crumbs: { key: string; label: string; href?: string; mono?: boolean; sensitiveProjectId?: boolean; slot?: ReactNode }[] = [
    { key: 'projects', label: PROJECT_NOUN.plural, href: '/' },
    { key: 'project', label: project.projectId, href: projectHref ?? workspaceHref(project.id), mono: true, sensitiveProjectId: true },
  ];
  if (environmentSlot) {
    crumbs.push({ key: 'environment', label: '', slot: environmentSlot });
  } else if (typeof environment === 'string') {
    if (environment) crumbs.push({ key: 'environment', label: environment, mono: true });
  } else if (environment) {
    crumbs.push({ key: 'environment', label: environment.name, href: environment.href ?? workspaceHref(project.id, environment.id), mono: true });
  }
  if (current) crumbs.push({ key: 'current', label: current, mono: true });
  const lastIndex = crumbs.length - 1;

  return (
    <nav aria-label="Breadcrumb" className={cn('min-w-0 max-w-full text-xs text-muted-foreground max-md:overflow-x-auto', className)}>
      {/* Small screens: one row that scrolls sideways; the current page is the heading below. */}
      <ol className="flex flex-wrap items-center gap-1.5 max-md:flex-nowrap max-md:whitespace-nowrap">
        {crumbs.map((crumb, index) => {
          const isCurrent = index === lastIndex;
          return (
            <Fragment key={crumb.key}>
              {index > 0 && (
                <li aria-hidden="true" className="inline-flex">
                  <ChevronRight size={12} className="text-muted-foreground/60" />
                </li>
              )}
              <li className="inline-flex min-w-0">
                {crumb.slot ? crumb.slot : isCurrent ? (
                  <span aria-current="page" className={cn('min-w-0 break-all font-medium text-foreground', crumb.mono && 'font-mono')}>
                    {crumb.sensitiveProjectId
                      ? <Sensitive value={crumb.label} what="project ID" kind="project-id" />
                      : <SensitiveProjectText text={crumb.label} projectId={project.projectId} />}
                  </span>
                ) : crumb.href ? (
                  <Link
                    href={crumb.href}
                    aria-label={crumb.sensitiveProjectId && hideProjectIds ? 'Project' : undefined}
                    className={cn('min-w-0 break-all rounded transition-colors hover:text-foreground', crumb.mono && 'font-mono')}
                  >
                    {crumb.sensitiveProjectId
                      ? <Sensitive value={crumb.label} what="project ID" kind="project-id" interactive={false} />
                      : <SensitiveProjectText text={crumb.label} projectId={project.projectId} interactive={false} />}
                  </Link>
                ) : (
                  <span className={cn('min-w-0 break-all', crumb.mono && 'font-mono')}>
                    {crumb.sensitiveProjectId
                      ? <Sensitive value={crumb.label} what="project ID" kind="project-id" />
                      : <SensitiveProjectText text={crumb.label} projectId={project.projectId} />}
                  </span>
                )}
              </li>
            </Fragment>
          );
        })}
      </ol>
    </nav>
  );
}
