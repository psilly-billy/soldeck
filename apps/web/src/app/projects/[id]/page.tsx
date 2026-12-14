import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import { EnvironmentNotFound, type ActorContext, type Environment } from '@soldeck/core';
import { AuthGate } from '@/components/auth-gate';
import { ProjectWithoutEnvironment } from '@/components/project-without-environment';
import { cacheForActor } from '@/lib/cached-actor';
import { formatProjectTitle, PLAIN_TITLE_METADATA } from '@/lib/page-titles';
import { readServerSensitivePreferences } from '@/lib/sensitive-server';
import {
  blueprintsHref, canonicalProjectAliasRedirect, withSearchParams, workspaceHref,
  type PageSearchParams,
} from '@/lib/workspace-urls';
import { getApplicationsRuntime, getCloudTargets } from '@/runtime';
import { resolvePageAuth } from '@/server-auth';
import {
  findEnvironment, firstParam, parseProjectLocation, renderEnvironmentWorkspace,
  type WorkspaceCloudTarget,
} from '../workspace-page';

export const dynamic = 'force-dynamic';

const findTargetCached = cacheForActor(async (actor: ActorContext, id: string) => {
  const targetsService = await getCloudTargets(actor);
  return (await targetsService.list()).find(t => t.id === id) ?? null;
});

async function resolveProjectTarget(actor: ActorContext, id: string): Promise<{
  cloudTarget: WorkspaceCloudTarget;
  fallbackEnvironment: Environment | null;
} | null> {
  const connected = await findTargetCached(actor, id);
  if (connected) {
    return { cloudTarget: { ...connected, disconnectedAt: null }, fallbackEnvironment: null };
  }
  // A disconnected project is not listed, but its environments stay reachable read-only.
  const applications = await getApplicationsRuntime(actor);
  const fallback = await applications.findDefaultProjectEnvironment(id).catch((error: unknown) => {
    if (error instanceof EnvironmentNotFound) return null;
    throw error;
  });
  if (!fallback) return null;
  const loaded = await findEnvironment(actor, fallback.id);
  if (!loaded || loaded.cloudTarget.id !== id) return null;
  return { cloudTarget: loaded.cloudTarget, fallbackEnvironment: loaded.environment };
}

export async function generateMetadata({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<PageSearchParams>;
}): Promise<Metadata> {
  try {
    const auth = await resolvePageAuth();
    if (auth.status !== 'authenticated') return PLAIN_TITLE_METADATA;
    const [{ id }, query, prefs] = await Promise.all([params, searchParams, readServerSensitivePreferences()]);
    const resolved = await resolveProjectTarget(auth.actor, id);
    if (!resolved) return PLAIN_TITLE_METADATA;
    const projectLoc = parseProjectLocation(query);
    if (projectLoc) {
      return {
        title: formatProjectTitle({
          tab: projectLoc.tab,
          projectId: resolved.cloudTarget.projectId,
          hideProjectId: prefs.hideProjectIds,
        }),
      };
    }
    return prefs.hideProjectIds ? { title: 'Project' } : { title: resolved.cloudTarget.projectId };
  } catch {
    return PLAIN_TITLE_METADATA;
  }
}

/**
 * `/projects/{id}`:
 * - With a project-level tab (`?tab=map|billing|access|apis|settings`), renders the Project area.
 * - With a legacy project alias (`architecture`, `drift`, `iam`), redirects to the canonical project tab.
 * - With no `tab`, or an environment-level tab (`overview`, `resources`, `deployments`, `activity`,
 *   legacy `workloads`/`data`), redirects to the project's default environment workspace.
 *
 * A page view never writes. A connected project gets its default environment when it is added
 * (packages/db `register`); one that has none (its last environment was forgotten, or an older
 * Soldeck added it) shows a button that creates it.
 */
export default async function ProjectWorkspacePage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<PageSearchParams>;
}) {
  const auth = await resolvePageAuth();
  if (auth.status !== 'authenticated') {
    return <AuthGate status={auth.status} message={auth.message} />;
  }

  const [{ id }, query] = await Promise.all([params, searchParams]);
  const connected = await findTargetCached(auth.actor, id);

  const projectLoc = parseProjectLocation(query);
  const aliasRedirect = connected ? canonicalProjectAliasRedirect(connected.id, query) : null;

  if (!connected) {
    // A disconnected project is not listed, but its environments stay reachable read-only.
    const applications = await getApplicationsRuntime(auth.actor);
    const fallback = await applications.findDefaultProjectEnvironment(id).catch((error: unknown) => {
      if (error instanceof EnvironmentNotFound) return null;
      throw error;
    });
    if (!fallback) notFound();
    if (firstParam(query?.tab) === 'blueprints') {
      redirect(blueprintsHref({ projectId: fallback.cloudTargetId }));
    }
    const disconnectedAlias = canonicalProjectAliasRedirect(fallback.cloudTargetId, query);
    if (disconnectedAlias) {
      redirect(disconnectedAlias);
    }
    if (!projectLoc) {
      redirect(withSearchParams(workspaceHref(fallback.cloudTargetId, fallback.id), query));
    }
    const loaded = await findEnvironment(auth.actor, fallback.id);
    if (!loaded || loaded.cloudTarget.id !== fallback.cloudTargetId) notFound();
    const environments = await applications.listProjectEnvironments(loaded.cloudTarget.id);
    const requestedEnvId = firstParam(query?.env)?.trim();
    const matchedEnv = requestedEnvId ? environments.find(env => env.id === requestedEnvId) : undefined;
    const selected = matchedEnv ?? environments.find(env => env.isDefault) ?? environments[0];
    const selectedLoaded = selected && selected.id !== loaded.environment.id
      ? await findEnvironment(auth.actor, selected.id)
      : loaded;
    const contextEnv: Environment = selectedLoaded?.environment ?? loaded.environment;
    return renderEnvironmentWorkspace({
      actor: auth.actor,
      cloudTarget: loaded.cloudTarget,
      environment: contextEnv,
      scope: 'project',
      contextEnvParam: matchedEnv ? matchedEnv.id : null,
      initialLocation: projectLoc,
    });
  }

  const cloudTarget: WorkspaceCloudTarget = { ...connected, disconnectedAt: null };

  if (firstParam(query?.tab) === 'blueprints') {
    redirect(blueprintsHref({ projectId: cloudTarget.id }));
  }

  if (aliasRedirect) {
    redirect(aliasRedirect);
  }

  if (projectLoc) {
    const applications = await getApplicationsRuntime(auth.actor);
    const environments = await applications.listProjectEnvironments(cloudTarget.id);

    if (environments.length > 0) {
      const requestedEnvId = firstParam(query?.env)?.trim();
      const matchedEnv = requestedEnvId ? environments.find(env => env.id === requestedEnvId) : undefined;
      const selected = matchedEnv ?? environments.find(env => env.isDefault) ?? environments[0];
      const loaded = await findEnvironment(auth.actor, selected.id);
      const contextEnv: Environment = loaded?.environment ?? {
        id: selected.id,
        organizationId: selected.organizationId,
        applicationId: selected.applicationId,
        cloudTargetId: selected.cloudTargetId,
        name: selected.name,
        protectionTier: selected.protectionTier,
      };
      return renderEnvironmentWorkspace({
        actor: auth.actor,
        cloudTarget,
        environment: contextEnv,
        scope: 'project',
        contextEnvParam: matchedEnv ? matchedEnv.id : null,
        initialLocation: projectLoc,
      });
    }
    return <ProjectWithoutEnvironment cloudTargetId={cloudTarget.id} projectName={cloudTarget.displayName} query={query} />;
  }

  const workspaceEnv = await (await getApplicationsRuntime(auth.actor)).findDefaultProjectEnvironment(cloudTarget.id);
  if (!workspaceEnv) {
    return <ProjectWithoutEnvironment cloudTargetId={cloudTarget.id} projectName={cloudTarget.displayName} query={query} />;
  }
  redirect(withSearchParams(workspaceHref(cloudTarget.id, workspaceEnv.id), query));
}
