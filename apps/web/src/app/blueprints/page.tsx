import type { Metadata } from 'next';
import { AuthGate } from '@/components/auth-gate';
import { PLAIN_TITLE_METADATA } from '@/lib/page-titles';
import { loadBlueprintTargetOptions } from '../../blueprint-targets';
import { resolvePageAuth } from '../../server-auth';
import { BlueprintsPageClient } from './blueprints-client';

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  try {
    const auth = await resolvePageAuth();
    if (auth.status !== 'authenticated') return PLAIN_TITLE_METADATA;
    return { title: 'Blueprints' };
  } catch {
    return PLAIN_TITLE_METADATA;
  }
}

function firstParam(value: string | string[] | undefined): string | undefined {
  const single = Array.isArray(value) ? value[0] : value;
  const trimmed = single?.trim();
  return trimmed ? trimmed : undefined;
}

export default async function BlueprintsPage({
  searchParams,
}: {
  searchParams?: Promise<{
    projectId?: string | string[];
    targetId?: string | string[];
    environmentId?: string | string[];
    from?: string | string[];
  }>;
}) {
  const auth = await resolvePageAuth();
  if (auth.status !== 'authenticated') {
    return <AuthGate status={auth.status} message={auth.message} />;
  }

  const [options, query] = await Promise.all([
    loadBlueprintTargetOptions(auth.actor),
    searchParams,
  ]);
  // Accept canonical `projectId` and legacy `targetId`.
  const rawTargetId = firstParam(query?.projectId) ?? firstParam(query?.targetId);
  const initialTargetId = rawTargetId && options.targets.some(t => t.id === rawTargetId)
    ? rawTargetId
    : null;
  // Only an environment of the preselected project is honoured.
  const rawEnvironmentId = firstParam(query?.environmentId);
  const initialEnvironmentId = initialTargetId && rawEnvironmentId && options.targets
    .find(t => t.id === initialTargetId)?.environments.some(env => env.id === rawEnvironmentId)
    ? rawEnvironmentId
    : null;
  const from = firstParam(query?.from) === 'deploy' ? 'deploy' : null;

  return (
    <main id="main-content" className="page-content">
      <BlueprintsPageClient
        options={options}
        initialTargetId={initialTargetId}
        initialEnvironmentId={initialEnvironmentId}
        from={from}
      />
    </main>
  );
}
