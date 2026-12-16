import type { Metadata } from 'next';
import Link from 'next/link';
import { Plus } from 'lucide-react';
import { AuthGate } from '@/components/auth-gate';
import { PageHeading } from '@/components/page-heading';
import { buttonVariants } from '@/components/ui/button';
import type { DeletedProject } from '@soldeck/core';
import { getApplicationsRuntime, getCloudTargets, getProjectDeletionsRuntime } from '../runtime';
import { resolvePageAuth } from '../server-auth';
import { AccountProjects } from './account-projects';
import { CloudTargets } from './cloud-targets';
import { DeletedProjects } from './deleted-projects';
import { DisconnectedProjects } from './disconnected-projects';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: { absolute: 'Projects · Soldeck' },
};

/**
 * Home. Signed out: "Sign in with Google". Signed in with no projects yet: the account's projects
 * and what it can do in each, to choose which ones Soldeck manages. Later: the managed projects,
 * with "Add projects" (`/?add=1`) leading back to the choice.
 */
export default async function Page({ searchParams }: { searchParams?: Promise<{ add?: string | string[] }> }) {
  const auth = await resolvePageAuth();
  if (auth.status !== 'authenticated') {
    return <AuthGate status={auth.status} message={auth.message} />;
  }
  const [applications, targets, deletions, query] = await Promise.all([
    getApplicationsRuntime(auth.actor),
    getCloudTargets(auth.actor),
    getProjectDeletionsRuntime(auth.actor),
    searchParams ?? Promise.resolve({} as { add?: string | string[] }),
  ]);
  const [disconnected, managed, deletedRecords] = await Promise.all([
    applications.listDisconnectedProjectEnvironments(),
    targets.list(),
    deletions.listDeleted(),
  ]);
  // What Soldeck recorded. The list asks Google what it says now once the page is open.
  const deleted: DeletedProject[] = deletedRecords.map(record => ({
    id: record.id, projectId: record.projectId, displayName: record.displayName,
    status: deletions.statusOf(record, 'UNKNOWN'),
    deletedAt: record.deletedAt, deletedFrom: record.deletedFrom, deletedBy: record.deletedBy,
    restorableUntil: record.restorableUntil, restoreDisabledReason: null, note: null,
  }));
  const adding = query.add !== undefined;

  if (adding || (managed.length === 0 && disconnected.length === 0)) {
    return (
      <main id="main-content" className="page-content">
        <PageHeading
          title={managed.length === 0 ? 'Choose your projects' : 'Add projects'}
          description="These are the Google Cloud projects your Google account can see, and what it can do in each. Choose the ones Soldeck should manage."
        >
          {managed.length > 0 && (
            <Link href="/" className={buttonVariants({ variant: 'outline', size: 'sm' })}>Back to Projects</Link>
          )}
        </PageHeading>
        <AccountProjects disconnected={disconnected} startPage={!adding} />
        <DeletedProjects initial={deleted} />
      </main>
    );
  }

  return (
    <main id="main-content" className="page-content">
      <PageHeading title="Projects" description="The Google Cloud projects Soldeck manages for you.">
        <Link href="/?add=1" className={buttonVariants({ variant: 'default', size: 'sm', className: 'primary' })}>
          <Plus size={14} aria-hidden="true" />Add projects
        </Link>
      </PageHeading>
      <CloudTargets disconnectedProjects={disconnected} />
      <DisconnectedProjects projects={disconnected} />
      <DeletedProjects initial={deleted} />
    </main>
  );
}
