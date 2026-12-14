'use client';

import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { resourceDetailHref } from '@/lib/workspace-urls';
import type { WorkspaceResource } from './model';
import { useWorkspace } from './workspace-context';
import { Section } from './database-panel-parts';

export function Migrations({ resource, busy }: { resource: WorkspaceResource; busy: boolean }) {
  const { locked, openForm, resources } = useWorkspace();
  const bound = resource.managed?.spec.boundWorkloads;
  const jobs = resources.filter(item => item.kind === 'job' && item.provisioned);
  return <Section title="Cloud Run migration jobs">
    <p className="text-muted-foreground">
      Run a job that contains your migration command. For a managed database, bind the job in the database settings to give it private network access.
    </p>
    {jobs.length === 0 && <p className="text-muted-foreground">No eligible jobs are provisioned.</p>}
    <ul className="divide-y divide-border">
      {jobs.map(job => <li key={job.key} className="flex items-center justify-between gap-2 py-2">
        <span className="break-all font-mono">
          {job.name}
          {job.origin === 'managed' && Array.isArray(bound) && bound.includes(job.name) &&
            <span className="ml-2 font-sans text-xs text-muted-foreground">Bound to this database</span>}
        </span>
        {busy || job.busy ? (
          <Button type="button" size="sm" variant="outline" disabled>Run job</Button>
        ) : (
          <Link
            href={resourceDetailHref({ kind: 'job', origin: job.origin, id: job.id }, { action: 'run' })}
            className="inline-flex h-8 items-center justify-center rounded-lg border border-border bg-background px-2.5 text-[13px] font-medium text-foreground transition-colors hover:bg-muted"
          >
            Run job
          </Link>
        )}
      </li>)}
    </ul>
    <Button type="button" size="sm" className="justify-self-start" disabled={locked} onClick={() => openForm('job')}>Create migration job</Button>
  </Section>;
}
