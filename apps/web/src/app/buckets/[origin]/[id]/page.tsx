import { cache } from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { BucketError, isUuid, type ActorContext } from '@soldeck/core';
import { AuthGate } from '@/components/auth-gate';
import { BucketDetailView } from '@/components/buckets/bucket-detail';
import { loadResourceWorkspace } from '@/components/resource-detail/load-resource-workspace';
import { ResourceWorkspace } from '@/components/resource-detail/resource-workspace';
import { formatResourceTitle, PLAIN_TITLE_METADATA } from '@/lib/page-titles';
import { readServerSensitivePreferences } from '@/lib/sensitive-server';
import { workspaceHref } from '@/lib/workspace-urls';
import { getBucketsRuntime } from '../../../../runtime';
import { resolvePageAuth } from '../../../../server-auth';

export const dynamic = 'force-dynamic';

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

const loadBucketDetailCached = cache(async (
  organizationId: string,
  actorName: string,
  googleEmail: string,
  origin: 'managed' | 'external',
  id: string,
) => {
  const actor: ActorContext = {
    organizationId,
    actor: actorName,
    ...(googleEmail ? { googleEmail } : {}),
  };
  const runtime = await getBucketsRuntime(actor);
  return runtime.detail(origin, id);
});

export async function generateMetadata({
  params,
}: {
  params: Promise<{ origin: string; id: string }>;
}): Promise<Metadata> {
  try {
    const auth = await resolvePageAuth();
    if (auth.status !== 'authenticated') return PLAIN_TITLE_METADATA;
    const [{ origin, id }, prefs] = await Promise.all([params, readServerSensitivePreferences()]);
    if ((origin !== 'managed' && origin !== 'external') || !isUuid(id)) return PLAIN_TITLE_METADATA;
    const detail = await loadBucketDetailCached(
      auth.actor.organizationId,
      auth.actor.actor,
      auth.actor.googleEmail ?? '',
      origin,
      id,
    );
    return {
      title: formatResourceTitle({
        name: detail.bucketName,
        environmentName: detail.environment?.name,
        projectId: detail.target.projectId,
        hideProjectId: prefs.hideProjectIds,
      }),
    };
  } catch {
    return PLAIN_TITLE_METADATA;
  }
}

export default async function BucketDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ origin: string; id: string }>;
  searchParams?: Promise<{ tab?: string | string[]; env?: string | string[] }>;
}) {
  const auth = await resolvePageAuth();
  if (auth.status !== 'authenticated') {
    return <AuthGate status={auth.status} message={auth.message} />;
  }

  const { origin, id } = await params;
  if ((origin !== 'managed' && origin !== 'external') || !isUuid(id)) {
    notFound();
  }

  const query = await searchParams;
  try {
    const detail = await loadBucketDetailCached(
      auth.actor.organizationId,
      auth.actor.actor,
      auth.actor.googleEmail ?? '',
      origin,
      id,
    );
    // A Managed Bucket is edited in place, like a Managed
    // Service: the page mounts the workspace provider so Settings use the workspace resource form.
    const loaded = origin === 'managed' && detail.environment
      // Without it (a failed load) the page still works, with Settings linking to the workspace.
      ? await loadResourceWorkspace(auth.actor, { kind: 'bucket', origin: 'managed', id }).catch(() => null)
      : null;
    const workspace = loaded?.status === 'ok' ? loaded : null;
    const view = (
      <BucketDetailView
        initialDetail={detail}
        initialTab={firstParam(query?.tab)}
        contextEnvironmentId={firstParam(query?.env)}
        workspaceSeed={workspace?.seed}
      />
    );
    return (
      <main id="main-content" className="page-content">
        {workspace && detail.environment ? (
          <ResourceWorkspace
            {...workspace.workspace}
            removedHref={workspaceHref(detail.target.id, detail.environment.id, { tab: 'resources', kind: 'bucket' })}
          >
            {view}
          </ResourceWorkspace>
        ) : view}
      </main>
    );
  } catch (error) {
    if (error instanceof BucketError && error.status === 404) {
      notFound();
    }
    throw error;
  }
}
