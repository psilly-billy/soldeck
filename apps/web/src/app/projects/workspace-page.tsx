/**
 * Server-side loading shared by the project workspace routes:
 * `/projects/{id}` (redirects to the default environment), `/projects/{id}/environments/{envId}`
 * and the legacy `/environments/{envId}` redirects.
 */
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { EnvironmentNotFound, type ActorContext, type CloudTarget, type Environment } from '@soldeck/core';
import { Workspace } from '@/components/workspace/workspace';
import { RecordsCopyLine } from '@/components/records-copy/records-copy-line-server';
import type { WorkspaceTab } from '@/components/workspace/workspace-context';
import { getApplicationsRuntime } from '@/runtime';
import { getExternalResourcesService } from '@/external-resources-api';
import { getAuditLogExplorer } from '@/audit-log-api';
import { resolvePageAuth } from '@/server-auth';
import { cacheForActor } from '@/lib/cached-actor';
import { formatDeployTitle, formatProjectTitle, formatWorkspaceTitle, PLAIN_TITLE_METADATA } from '@/lib/page-titles';
import { readServerSensitivePreferences } from '@/lib/sensitive-server';
import {
  resolveProjectLocation, resolveWorkspaceLocation,
  type PageSearchParams, type ProjectLocation, type WorkspaceLocation, type WorkspaceScope,
} from '@/lib/workspace-urls';

export { formatProjectTitle };

export function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * The workspace location a page query asks for: `?tab=` plus `?kind=` / `?view=`.
 * Legacy tab ids (`workloads`, `data`, `architecture`, `drift`, `iam`, `apis`) map to the
 * current tabs. The URL hash never reaches the server; the client reads it.
 */
export function parseInitialLocation(query: PageSearchParams | null | undefined): WorkspaceLocation | undefined {
  return resolveWorkspaceLocation({
    tab: firstParam(query?.tab), kind: firstParam(query?.kind), view: firstParam(query?.view),
    section: firstParam(query?.section),
  });
}

/** The project-area location a `/projects/{id}` query asks for, or `undefined` when it targets an environment. */
export function parseProjectLocation(query: PageSearchParams | null | undefined): ProjectLocation | undefined {
  return resolveProjectLocation({
    tab: firstParam(query?.tab), view: firstParam(query?.view), section: firstParam(query?.section),
  });
}

/** The tab a page query asks for, after legacy ids are mapped. */
export function parseInitialTab(value: string | string[] | undefined): WorkspaceTab | undefined {
  return resolveWorkspaceLocation({ tab: firstParam(value) })?.tab;
}

export type WorkspaceCloudTarget = CloudTarget & {
  disconnectedAt: Date | string | null;
  /** Set when the project was deleted in Google Cloud (it is then disconnected too). */
  googleDeletedAt?: Date | string | null;
};

const loadEnvironmentCached = cacheForActor(async (
  actor: ActorContext,
  environmentId: string,
): Promise<{ environment: Environment; cloudTarget: WorkspaceCloudTarget } | null> => {
  const service = await getApplicationsRuntime(actor);
  try {
    const { environment, cloudTarget } = await service.getEnvironmentOverview(environmentId);
    if (actor.hiddenCloudTargetIds?.includes(cloudTarget.id)) return null;
    return { environment, cloudTarget: cloudTarget as WorkspaceCloudTarget };
  } catch (error: unknown) {
    if (error instanceof EnvironmentNotFound) return null;
    throw error;
  }
});

/** Loads one environment with its project, returning `null` when not found (deduped per request). */
export async function findEnvironment(actor: ActorContext, environmentId: string) {
  return loadEnvironmentCached(actor, environmentId);
}

/**
 * Loads one environment with its project, including a disconnected project.
 * Unknown or foreign environments end in `notFound()`.
 */
export async function loadEnvironment(actor: ActorContext, environmentId: string) {
  const found = await findEnvironment(actor, environmentId);
  if (!found) notFound();
  return found;
}

/** `generateMetadata` helper for `/projects/{id}/environments/{envId}`. Never throws or leaks names. */
export async function generateEnvironmentWorkspaceMetadata({
  params,
  searchParams,
}: {
  params: Promise<{ id: string; envId: string }>;
  searchParams?: Promise<PageSearchParams>;
}): Promise<Metadata> {
  try {
    const auth = await resolvePageAuth();
    if (auth.status !== 'authenticated') return PLAIN_TITLE_METADATA;
    const [{ id, envId }, query, prefs] = await Promise.all([params, searchParams, readServerSensitivePreferences()]);
    const found = await findEnvironment(auth.actor, envId);
    if (!found || found.cloudTarget.id !== id) return PLAIN_TITLE_METADATA;
    const location = parseInitialLocation(query);
    return {
      title: formatWorkspaceTitle({
        tab: location?.tab,
        environmentName: found.environment.name,
        projectId: found.cloudTarget.projectId,
        hideProjectId: prefs.hideProjectIds,
      }),
    };
  } catch {
    return PLAIN_TITLE_METADATA;
  }
}

/** `generateMetadata` helper for `/projects/{id}/environments/{envId}/deploy` and `.../github-deploy`. */
export async function generateEnvironmentDeployMetadata({
  params,
}: {
  params: Promise<{ id: string; envId: string }>;
}): Promise<Metadata> {
  try {
    const auth = await resolvePageAuth();
    if (auth.status !== 'authenticated') return PLAIN_TITLE_METADATA;
    const [{ id, envId }, prefs] = await Promise.all([params, readServerSensitivePreferences()]);
    const found = await findEnvironment(auth.actor, envId);
    if (!found || found.cloudTarget.id !== id) return PLAIN_TITLE_METADATA;
    return {
      title: formatDeployTitle({
        environmentName: found.environment.name,
        projectId: found.cloudTarget.projectId,
        hideProjectId: prefs.hideProjectIds,
      }),
    };
  } catch {
    return PLAIN_TITLE_METADATA;
  }
}

/** Loads and renders the workspace of one environment or the project-level area. */
export async function renderEnvironmentWorkspace({
  actor, cloudTarget, environment, initialLocation, scope = 'environment', contextEnvParam = null,
}: {
  actor: ActorContext;
  cloudTarget: WorkspaceCloudTarget;
  environment: Environment;
  /** From `parseInitialLocation` / `parseProjectLocation`. Omitted opens the default tab for the scope. */
  initialLocation?: WorkspaceLocation;
  /** Whether to render the environment workspace or the project-level area. */
  scope?: WorkspaceScope;
  /** Validated `?env=` environment id on the project area, preserved across project tabs. */
  contextEnvParam?: string | null;
}) {
  const disconnected = cloudTarget.disconnectedAt !== null && cloudTarget.disconnectedAt !== undefined;
  const [externalService, auditExplorer, applications] = await Promise.all([
    getExternalResourcesService(actor),
    getAuditLogExplorer(actor),
    getApplicationsRuntime(actor),
  ]);
  const [externalResources, auditPage, environments] = await Promise.all([
    // Synced GCP resources are only available while the project is connected.
    disconnected ? [] : externalService.listForCloudTarget(cloudTarget.id),
    auditExplorer.query({ cloudTargetId: cloudTarget.id, limit: 50 }),
    applications.listProjectEnvironments(cloudTarget.id),
  ]);

  return (
    <main id="main-content" className="page-content">
      <Workspace
        target={{
          id: cloudTarget.id,
          organizationId: cloudTarget.organizationId,
          projectId: cloudTarget.projectId,
          displayName: cloudTarget.displayName,
          defaultRegion: cloudTarget.defaultRegion,
          status: cloudTarget.status,
          diagnostics: cloudTarget.diagnostics,
        }}
        environment={environment}
        environments={environments}
        initialExternalResources={externalResources}
        initialAuditEntries={auditPage.entries}
        disconnected={disconnected}
        deletedInGoogleAt={cloudTarget.googleDeletedAt ? new Date(cloudTarget.googleDeletedAt).toISOString() : null}
        scope={scope}
        contextEnvParam={contextEnvParam}
        initialTab={initialLocation?.tab}
        initialLocation={initialLocation}
        googleEmail={actor.googleEmail ?? null}
      />
      {scope === 'environment' && <RecordsCopyLine organizationId={actor.organizationId} environmentId={environment.id} projectId={cloudTarget.projectId} />}
    </main>
  );
}
