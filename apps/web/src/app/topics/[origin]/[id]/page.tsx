import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { isUuid, type ActorContext } from '@soldeck/core';
import { AuthGate } from '@/components/auth-gate';
import { TopicDetailView } from '@/components/topics/topic-detail';
import { loadResourceWorkspace } from '@/components/resource-detail/load-resource-workspace';
import { ResourceWorkspace } from '@/components/resource-detail/resource-workspace';
import { cacheForActor } from '@/lib/cached-actor';
import { formatResourceTitle, PLAIN_TITLE_METADATA } from '@/lib/page-titles';
import { readServerSensitivePreferences } from '@/lib/sensitive-server';
import { workspaceHref, type PageSearchParams } from '@/lib/workspace-urls';
import { resolvePageAuth } from '@/server-auth';

export const dynamic = 'force-dynamic';

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

const loadTopicCached = cacheForActor((
  actor: ActorContext,
  id: string,
) => loadResourceWorkspace(actor, {
  kind: 'topic',
  origin: 'managed',
  id,
}));

export async function generateMetadata({
  params,
}: {
  params: Promise<{ origin: string; id: string }>;
}): Promise<Metadata> {
  try {
    const auth = await resolvePageAuth();
    if (auth.status !== 'authenticated') return PLAIN_TITLE_METADATA;
    const [{ origin, id }, prefs] = await Promise.all([params, readServerSensitivePreferences()]);
    // Soldeck lists only topics it created; external topics have no page.
    if (origin !== 'managed' || !isUuid(id)) return PLAIN_TITLE_METADATA;
    const loaded = await loadTopicCached(auth.actor, id);
    if (loaded.status !== 'ok') return PLAIN_TITLE_METADATA;
    return {
      title: formatResourceTitle({
        name: loaded.seed.managed?.name,
        environmentName: loaded.environment?.name,
        projectId: loaded.project.projectId,
        hideProjectId: prefs.hideProjectIds,
      }),
    };
  } catch {
    return PLAIN_TITLE_METADATA;
  }
}

/** `/topics/managed/{id}`: one Pub/Sub topic managed by Soldeck. */
export default async function TopicDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ origin: string; id: string }>;
  searchParams?: Promise<PageSearchParams>;
}) {
  const auth = await resolvePageAuth();
  if (auth.status !== 'authenticated') {
    return <AuthGate status={auth.status} message={auth.message} />;
  }

  const [{ origin, id }, query] = await Promise.all([params, searchParams]);
  if (origin !== 'managed' || !isUuid(id)) {
    notFound();
  }

  const loaded = await loadTopicCached(auth.actor, id);
  if (loaded.status !== 'ok') notFound();

  return (
    <main id="main-content" className="page-content">
      <ResourceWorkspace
        {...loaded.workspace}
        removedHref={workspaceHref(loaded.project.id, loaded.workspaceEnvironmentId, { tab: 'resources', kind: 'topic' })}
      >
        <TopicDetailView
          key={`managed:${id}`}
          seed={loaded.seed}
          project={loaded.project}
          environment={loaded.environment}
          disconnected={loaded.disconnected}
          initialTab={firstParam(query?.tab) ?? null}
        />
      </ResourceWorkspace>
    </main>
  );
}
