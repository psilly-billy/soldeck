import { redirect } from 'next/navigation';
import { AuthGate } from '@/components/auth-gate';
import { workspaceHref, type PageSearchParams } from '@/lib/workspace-urls';
import { getCloudTargets } from '@/runtime';
import { resolvePageAuth } from '@/server-auth';

export const dynamic = 'force-dynamic';

function firstParam(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Legacy `/external-resources` inventory route.
 * Redirects to `/` (Projects), or to a validated project's Resources tab filtered to Existing in GCP.
 */
export default async function ExternalResourcesPage({
  searchParams,
}: {
  searchParams?: Promise<PageSearchParams>;
} = {}) {
  const auth = await resolvePageAuth();
  if (auth.status !== 'authenticated') {
    return <AuthGate status={auth.status} message={auth.message} />;
  }

  const query = await searchParams;
  const requestedTargetId =
    firstParam(query?.cloudTargetId) ??
    firstParam(query?.targetId) ??
    firstParam(query?.project);

  if (!requestedTargetId) {
    redirect('/');
  }

  const targetsService = await getCloudTargets(auth.actor);
  const targets = await targetsService.list({ readOnly: true });
  const target = targets.find(item => item.id === requestedTargetId);

  if (!target) {
    redirect('/');
  }

  redirect(workspaceHref(target.id, undefined, { tab: 'resources', query: { origin: 'external' } }));
}
