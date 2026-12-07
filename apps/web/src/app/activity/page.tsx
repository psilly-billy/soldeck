import { AuthGate } from '@/components/auth-gate';
import { PageHeading } from '@/components/page-heading';
import { OrgActivity } from '@/components/activity/org-activity';
import type { Metadata } from 'next';
import { loadActivityPage, parseActivityQuery } from '../../activity-api';
import { getAuditLogExplorer } from '../../audit-log-api';
import { activityApiQuery, parseActivityFilters, type ActivityPage } from '../../lib/activity';
import type { PageSearchParams } from '../../lib/workspace-urls';
import { resolvePageAuth } from '../../server-auth';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Activity',
};

export default async function ActivityPage({ searchParams }: { searchParams?: Promise<PageSearchParams> }) {
  const auth = await resolvePageAuth();
  if (auth.status !== 'authenticated') {
    return <AuthGate status={auth.status} message={auth.message} />;
  }

  const initialFilters = parseActivityFilters((await searchParams) ?? {});
  const explorer = await getAuditLogExplorer(auth.actor);
  const [filterOptions, initialPage] = await Promise.all([
    explorer.listFilterOptions(),
    // A malformed link still renders the page; the client shows the filter error on its own fetch.
    loadActivityPage(explorer, parseActivityQuery(new URLSearchParams(activityApiQuery(initialFilters, { limit: 25 }))))
      .catch((): ActivityPage | null => null),
  ]);

  return (
    <main id="main-content" className="page-content">
      <PageHeading
        title="Activity"
        description="Everything that happened across your projects: deployments, Operations, infrastructure and access changes, cost scans, and syncs."
      />
      <OrgActivity initialFilters={initialFilters} filterOptions={filterOptions} initialPage={initialPage} />
    </main>
  );
}
