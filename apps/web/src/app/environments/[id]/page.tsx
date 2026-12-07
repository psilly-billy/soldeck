import { redirect } from 'next/navigation';
import { AuthGate } from '@/components/auth-gate';
import {
  blueprintsHref, projectRedirectFromEnvQuery, withSearchParams, workspaceHref, type PageSearchParams,
} from '@/lib/workspace-urls';
import { resolvePageAuth } from '@/server-auth';
import { firstParam, loadEnvironment } from '../../projects/workspace-page';

export const dynamic = 'force-dynamic';

/** Legacy URL. Redirects to `/projects/{project}/environments/{id}` (or the project area for project tabs), keeping the query string. */
export default async function LegacyEnvironmentPage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<PageSearchParams>;
}) {
  const auth = await resolvePageAuth();
  if (auth.status !== 'authenticated') {
    return <AuthGate status={auth.status} message={auth.message} />;
  }
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const { environment, cloudTarget } = await loadEnvironment(auth.actor, id);
  if (firstParam(query?.tab) === 'blueprints') {
    redirect(blueprintsHref({ projectId: cloudTarget.id, environmentId: environment.id }));
  }
  const projectRedirect = projectRedirectFromEnvQuery(cloudTarget.id, environment.id, query);
  if (projectRedirect) {
    redirect(projectRedirect);
  }
  redirect(withSearchParams(workspaceHref(cloudTarget.id, environment.id), query));
}
