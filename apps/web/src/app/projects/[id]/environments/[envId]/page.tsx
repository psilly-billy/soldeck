import { redirect } from 'next/navigation';
import { AuthGate } from '@/components/auth-gate';
import {
  blueprintsHref, projectRedirectFromEnvQuery, withSearchParams, workspaceHref, type PageSearchParams,
} from '@/lib/workspace-urls';
import { resolvePageAuth } from '@/server-auth';
import {
  firstParam, generateEnvironmentWorkspaceMetadata, loadEnvironment, parseInitialLocation, renderEnvironmentWorkspace,
} from '../../../workspace-page';

export const dynamic = 'force-dynamic';
export const generateMetadata = generateEnvironmentWorkspaceMetadata;

/** The workspace of one environment: `/projects/{id}/environments/{envId}`. */
export default async function EnvironmentWorkspacePage({ params, searchParams }: {
  params: Promise<{ id: string; envId: string }>;
  searchParams?: Promise<PageSearchParams>;
}) {
  const auth = await resolvePageAuth();
  if (auth.status !== 'authenticated') {
    return <AuthGate status={auth.status} message={auth.message} />;
  }

  const [{ id, envId }, query] = await Promise.all([params, searchParams]);
  const { environment, cloudTarget } = await loadEnvironment(auth.actor, envId);
  if (firstParam(query?.tab) === 'blueprints') {
    redirect(blueprintsHref({ projectId: cloudTarget.id, environmentId: environment.id }));
  }
  const projectRedirect = projectRedirectFromEnvQuery(cloudTarget.id, environment.id, query);
  if (projectRedirect) {
    redirect(projectRedirect);
  }
  if (cloudTarget.id !== id) {
    redirect(withSearchParams(workspaceHref(cloudTarget.id, environment.id), query));
  }

  return renderEnvironmentWorkspace({
    actor: auth.actor,
    cloudTarget,
    environment,
    scope: 'environment',
    initialLocation: parseInitialLocation(query),
  });
}
