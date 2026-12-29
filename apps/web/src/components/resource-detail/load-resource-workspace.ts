/**
 * Server-only loading for the detail pages that run on workspace data (Database, Secret, and a
 * Managed Service, whose Settings edit it in place through the workspace resource form).
 *
 * - A Managed resource is shown in its own environment.
 * - A resource that exists only in GCP has no environment. Its page borrows one for workspace
 *   data: the `?env=` environment when it belongs to the same project, otherwise the project's
 *   default environment.
 *
 * Every query is scoped to the actor's organization.
 */
import { gcpConsoleUrl, isUuid, type ActorContext, type ExternalResource, type ManagedResource } from '@soldeck/core';
import { loadEnvironment, type WorkspaceCloudTarget } from '@/app/projects/workspace-page';
import { getAuditLogExplorer } from '@/audit-log-api';
import { getExternalResourcesService } from '@/external-resources-api';
import { getManagedExtras } from '@/managed-extras-api';
import { getManagedResources } from '@/managed-resources-api';
import { getApplicationsRuntime, getRuntime } from '@/runtime';
import type { ResourceWorkspaceProps } from './resource-workspace';
import type { DetailResourceSeed } from './resource-workspace';

/** Jobs, Buckets and Topics are workspace-backed when Managed: their Settings edit them in place. */
export type WorkspaceBackedKind = 'database' | 'secret' | 'service' | 'job' | 'bucket' | 'topic';

export type LoadedResourceWorkspace =
  | { status: 'not_found' }
  | {
    /** A resource that exists only in GCP, in a project that has no environment yet. */
    status: 'no_environment';
    project: { id: string; projectId: string };
    name: string;
  }
  | {
    status: 'ok';
    workspace: Omit<ResourceWorkspaceProps, 'children' | 'removedHref'>;
    seed: DetailResourceSeed;
    project: { id: string; projectId: string };
    /** The resource's own environment, or `null` for a resource that exists only in GCP. */
    environment: { id: string; name: string } | null;
    /** The environment that backs the page's workspace data. */
    workspaceEnvironmentId: string;
    disconnected: boolean;
  };

interface ExternalRow {
  id: string;
  organizationId: string;
  cloudTargetId: string;
  projectId: string;
  cloudTargetDisplayName: string;
  resourceType: ExternalResource['resourceType'];
  nativeName: string;
  region: string;
  status: string;
  metadata: Record<string, unknown> | null;
  lastSyncedAt: Date | string;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

async function loadWorkspaceData(actor: ActorContext, cloudTarget: WorkspaceCloudTarget) {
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
  return { disconnected, externalResources, auditEntries: auditPage.entries, environments };
}

function plainTarget(cloudTarget: WorkspaceCloudTarget) {
  return {
    id: cloudTarget.id,
    organizationId: cloudTarget.organizationId,
    projectId: cloudTarget.projectId,
    displayName: cloudTarget.displayName,
    defaultRegion: cloudTarget.defaultRegion,
    status: cloudTarget.status,
    diagnostics: cloudTarget.diagnostics,
  };
}

/** Loads one Database, Secret or Managed Service with the workspace data its page needs. */
export async function loadResourceWorkspace(actor: ActorContext, input: {
  kind: WorkspaceBackedKind;
  origin: 'managed' | 'external';
  id: string;
  /** `?env=` of the page URL. Used only for a resource that exists only in GCP. */
  contextEnvironmentId?: string | null;
}): Promise<LoadedResourceWorkspace> {
  const { pool } = await getRuntime();
  const organizationId = actor.organizationId;
  const hidden = [...(actor.hiddenCloudTargetIds ?? [])];

  if (input.origin === 'managed') {
    const { rows: [row] } = await pool.query<{ environmentId: string }>(
      `SELECT mr.environment_id AS "environmentId"
       FROM managed_resources mr
       ${hidden.length ? 'JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)' : ''}
       WHERE mr.organization_id = $1 AND mr.id = $2 AND mr.resource_type = $3 AND mr.released_at IS NULL
         ${hidden.length ? 'AND NOT (e.cloud_target_id = ANY($4::uuid[]))' : ''}`,
      hidden.length ? [organizationId, input.id, input.kind, hidden] : [organizationId, input.id, input.kind],
    );
    if (!row) return { status: 'not_found' };
    const { environment, cloudTarget } = await loadEnvironment(actor, row.environmentId);
    const managed: ManagedResource | undefined = input.kind === 'service'
      ? (await (await getManagedResources(actor)).listForEnvironment(environment.id))
        .find(resource => resource.id === input.id && resource.resourceType === 'service')
      : (await (await getManagedExtras(actor)).listForEnvironment(environment.id, input.kind))
        .find(resource => resource.id === input.id);
    if (!managed) return { status: 'not_found' };
    const data = await loadWorkspaceData(actor, cloudTarget);
    return {
      status: 'ok',
      workspace: {
        target: plainTarget(cloudTarget),
        environment,
        environments: data.environments,
        initialExternalResources: data.externalResources,
        initialAuditEntries: data.auditEntries,
      },
      seed: { origin: 'managed', id: input.id, managed },
      project: { id: cloudTarget.id, projectId: cloudTarget.projectId },
      environment: { id: environment.id, name: environment.name },
      workspaceEnvironmentId: environment.id,
      disconnected: data.disconnected,
    };
  }

  const { rows: [row] } = await pool.query<ExternalRow>(
    `SELECT
      er.id,
      er.organization_id AS "organizationId",
      er.cloud_target_id AS "cloudTargetId",
      ct.project_id AS "projectId",
      ct.display_name AS "cloudTargetDisplayName",
      er.resource_type AS "resourceType",
      er.native_name AS "nativeName",
      er.region,
      er.status,
      er.metadata,
      er.last_synced_at AS "lastSyncedAt"
    FROM external_resources er
    JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (er.organization_id, er.cloud_target_id)
    WHERE er.organization_id = $1 AND er.id = $2 AND er.resource_type = $3
      ${hidden.length ? 'AND NOT (er.cloud_target_id = ANY($4::uuid[]))' : ''}`,
    hidden.length ? [organizationId, input.id, input.kind, hidden] : [organizationId, input.id, input.kind],
  );
  if (!row) return { status: 'not_found' };
  const external: ExternalResource = {
    id: row.id,
    organizationId: row.organizationId,
    cloudTargetId: row.cloudTargetId,
    projectId: row.projectId,
    cloudTargetDisplayName: row.cloudTargetDisplayName,
    resourceType: row.resourceType,
    nativeName: row.nativeName,
    region: row.region,
    status: row.status,
    metadata: row.metadata ?? {},
    ownership: 'external',
    consoleUrl: gcpConsoleUrl(row.projectId, row.region, row.resourceType, row.nativeName),
    lastSyncedAt: toIso(row.lastSyncedAt),
  };

  // The `?env=` environment counts only when it is an environment of this resource's project.
  let environmentId: string | null = null;
  const requested = input.contextEnvironmentId?.trim();
  if (requested && isUuid(requested)) {
    const { rows: [match] } = await pool.query<{ id: string }>(
      `SELECT id FROM environments WHERE organization_id = $1 AND id = $2 AND cloud_target_id = $3`,
      [organizationId, requested, row.cloudTargetId],
    );
    environmentId = match?.id ?? null;
  }
  if (!environmentId) {
    const applications = await getApplicationsRuntime(actor);
    environmentId = (await applications.findDefaultProjectEnvironment(row.cloudTargetId))?.id ?? null;
  }
  if (!environmentId) {
    return {
      status: 'no_environment',
      project: { id: row.cloudTargetId, projectId: row.projectId },
      name: row.nativeName,
    };
  }

  const { environment, cloudTarget } = await loadEnvironment(actor, environmentId);
  const data = await loadWorkspaceData(actor, cloudTarget);
  return {
    status: 'ok',
    workspace: {
      target: plainTarget(cloudTarget),
      environment,
      environments: data.environments,
      initialExternalResources: data.externalResources,
      initialAuditEntries: data.auditEntries,
    },
    seed: { origin: 'external', id: input.id, external },
    project: { id: cloudTarget.id, projectId: cloudTarget.projectId },
    environment: null,
    workspaceEnvironmentId: environment.id,
    disconnected: data.disconnected,
  };
}
