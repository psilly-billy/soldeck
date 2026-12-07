import { cache } from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { isUuid, type ActorContext } from '@soldeck/core';
import { AuthGate } from '@/components/auth-gate';
import { SecretDetailView } from '@/components/secrets/secret-detail';
import { loadResourceWorkspace } from '@/components/resource-detail/load-resource-workspace';
import { ResourceDetailNoEnvironment } from '@/components/resource-detail/resource-detail-no-environment';
import { ResourceWorkspace } from '@/components/resource-detail/resource-workspace';
import { formatResourceTitle, PLAIN_TITLE_METADATA } from '@/lib/page-titles';
import { readServerSensitivePreferences } from '@/lib/sensitive-server';
import { workspaceHref, type PageSearchParams } from '@/lib/workspace-urls';
import { resolvePageAuth } from '@/server-auth';

export const dynamic = 'force-dynamic';

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

const loadSecretCached = cache((
  organizationId: string,
  actorName: string,
  googleEmail: string,
  origin: 'managed' | 'external',
  id: string,
  contextEnvironmentId: string,
) => {
  const actor: ActorContext = {
    organizationId,
    actor: actorName,
    ...(googleEmail ? { googleEmail } : {}),
  };
  return loadResourceWorkspace(actor, {
    kind: 'secret',
    origin,
    id,
    contextEnvironmentId: contextEnvironmentId || undefined,
  });
});

export async function generateMetadata({
  params,
  searchParams,
}: {
  params: Promise<{ origin: string; id: string }>;
  searchParams?: Promise<PageSearchParams>;
}): Promise<Metadata> {
  try {
    const auth = await resolvePageAuth();
    if (auth.status !== 'authenticated') return PLAIN_TITLE_METADATA;
    const [{ origin, id }, query, prefs] = await Promise.all([params, searchParams, readServerSensitivePreferences()]);
    if ((origin !== 'managed' && origin !== 'external') || !isUuid(id)) return PLAIN_TITLE_METADATA;
    const loaded = await loadSecretCached(
      auth.actor.organizationId,
      auth.actor.actor,
      auth.actor.googleEmail ?? '',
      origin,
      id,
      firstParam(query?.env) ?? '',
    );
    if (loaded.status === 'not_found') return PLAIN_TITLE_METADATA;
    if (loaded.status === 'no_environment') {
      return {
        title: formatResourceTitle({
          name: loaded.name,
          projectId: loaded.project.projectId,
          hideProjectId: prefs.hideProjectIds,
        }),
      };
    }
    return {
      title: formatResourceTitle({
        name: loaded.seed.managed?.name ?? loaded.seed.external?.nativeName,
        environmentName: loaded.environment?.name,
        projectId: loaded.project.projectId,
        hideProjectId: prefs.hideProjectIds,
      }),
    };
  } catch {
    return PLAIN_TITLE_METADATA;
  }
}

/** `/secrets/{managed|external}/{id}`: one Secret Manager secret. */
export default async function SecretDetailPage({ params, searchParams }: {
  params: Promise<{ origin: string; id: string }>;
  searchParams?: Promise<PageSearchParams>;
}) {
  const auth = await resolvePageAuth();
  if (auth.status !== 'authenticated') {
    return <AuthGate status={auth.status} message={auth.message} />;
  }

  const [{ origin, id }, query] = await Promise.all([params, searchParams]);
  if ((origin !== 'managed' && origin !== 'external') || !isUuid(id)) {
    notFound();
  }

  const loaded = await loadSecretCached(
    auth.actor.organizationId,
    auth.actor.actor,
    auth.actor.googleEmail ?? '',
    origin,
    id,
    firstParam(query?.env) ?? '',
  );
  if (loaded.status === 'not_found') notFound();
  if (loaded.status === 'no_environment') {
    return (
      <main id="main-content" className="page-content">
        <ResourceDetailNoEnvironment project={loaded.project} name={loaded.name} kindLabel="Secret" />
      </main>
    );
  }

  return (
    <main id="main-content" className="page-content">
      <ResourceWorkspace
        {...loaded.workspace}
        removedHref={workspaceHref(loaded.project.id, loaded.workspaceEnvironmentId, { tab: 'resources', kind: 'secret' })}
      >
        <SecretDetailView
          key={`${origin}:${id}`}
          seed={loaded.seed}
          project={loaded.project}
          environment={loaded.environment}
          contextEnvironmentId={loaded.environment ? null : loaded.workspaceEnvironmentId}
          disconnected={loaded.disconnected}
          initialTab={firstParam(query?.tab) ?? null}
          initialAction={firstParam(query?.action) ?? null}
        />
      </ResourceWorkspace>
    </main>
  );
}
