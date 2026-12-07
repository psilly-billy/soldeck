import { redirect } from 'next/navigation';
import { AuthGate } from '@/components/auth-gate';
import { githubDeployHref, withSearchParams, type PageSearchParams } from '@/lib/workspace-urls';
import { resolvePageAuth } from '@/server-auth';
import { loadEnvironment } from '../../../projects/workspace-page';

export const dynamic = 'force-dynamic';

/** Legacy URL. Redirects to `/projects/{project}/environments/{id}/github-deploy` and keeps the query string. */
export default async function LegacyGitHubDeployPage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<PageSearchParams>;
}) {
  const auth = await resolvePageAuth();
  if (auth.status !== 'authenticated') return <AuthGate status={auth.status} message={auth.message} />;
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const { environment, cloudTarget } = await loadEnvironment(auth.actor, id);
  redirect(withSearchParams(githubDeployHref(cloudTarget.id, environment.id), query));
}
