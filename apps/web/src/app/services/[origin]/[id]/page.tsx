import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { gcpConsoleUrl, isUuid, type ActorContext, type OwnershipChange, type ServiceAdoptionSummary } from '@soldeck/core';
import { AuthGate } from '@/components/auth-gate';
import { loadResourceWorkspace } from '@/components/resource-detail/load-resource-workspace';
import { ResourceWorkspace } from '@/components/resource-detail/resource-workspace';
import { ServiceDetail, type ServiceDeploymentSummary } from '@/components/services/service-detail';
import { cacheForActor } from '@/lib/cached-actor';
import { formatResourceTitle, PLAIN_TITLE_METADATA } from '@/lib/page-titles';
import { readServerSensitivePreferences } from '@/lib/sensitive-server';
import { workspaceHref } from '@/lib/workspace-urls';
import { adoptionSummaryForReader, dependenciesForReader, DEPLOYMENT_STARTED_BY_SQL } from '@soldeck/db';
import { getRuntime } from '../../../../runtime';
import { resolvePageAuth } from '../../../../server-auth';

export const dynamic = 'force-dynamic';

interface ManagedServiceRow {
  id: string;
  name: string;
  status: string;
  spec: Record<string, unknown>;
  appliedSpec: Record<string, unknown> | null;
  adoption: ServiceAdoptionSummary | null;
  consoleUrl: string | null;
  environmentId: string;
  environmentName: string;
  protectionTier: string;
  cloudTargetId: string;
  projectId: string;
  displayName: string;
  region: string;
  disconnectedAt: string | null;
}

interface ExternalServiceRow {
  id: string;
  nativeName: string;
  region: string;
  status: string;
  consoleUrl: string | null;
  lastSyncedAt: string;
  cloudTargetId: string;
  projectId: string;
  displayName: string;
  targetDefaultRegion: string;
  disconnectedAt: string | null;
}

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

const loadManagedServiceRow = cacheForActor(async (actor: ActorContext, id: string): Promise<ManagedServiceRow | null> => {
  const { pool } = await getRuntime();
  const hidden = [...(actor.hiddenCloudTargetIds ?? [])];
  const { rows: [row] } = await pool.query<ManagedServiceRow>(
    `SELECT
      mr.id,
      mr.name,
      mr.status,
      mr.spec,
      mr.applied_spec AS "appliedSpec",
      mr.adoption,
      mr.console_url AS "consoleUrl",
      e.id AS "environmentId",
      e.name AS "environmentName",
      e.protection_tier AS "protectionTier",
      e.cloud_target_id AS "cloudTargetId",
      ct.project_id AS "projectId",
      ct.display_name AS "displayName",
      ct.default_region AS "region",
      ct.disconnected_at::text AS "disconnectedAt"
    FROM managed_resources mr
    JOIN environments e
      ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
    JOIN cloud_targets ct
      ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
    WHERE mr.organization_id = $1
      AND mr.id = $2
      AND mr.resource_type = 'service'
      AND mr.released_at IS NULL
      AND NOT (e.cloud_target_id = ANY($3::uuid[]))`,
    [actor.organizationId, id, hidden],
  );
  if (!row) return null;
  // A stored summary can name a dependency in a project this account cannot reach.
  return { ...row, adoption: await adoptionSummaryForReader(pool, actor.organizationId, hidden, row.adoption) };
});

const loadExternalServiceRow = cacheForActor(async (actor: ActorContext, id: string): Promise<ExternalServiceRow | null> => {
  const { pool } = await getRuntime();
  const hidden = [...(actor.hiddenCloudTargetIds ?? [])];
  const { rows: [row] } = await pool.query<ExternalServiceRow>(
    `SELECT
      er.id,
      er.native_name AS "nativeName",
      er.region,
      er.status,
      NULL::text AS "consoleUrl",
      er.last_synced_at::text AS "lastSyncedAt",
      er.cloud_target_id AS "cloudTargetId",
      ct.project_id AS "projectId",
      ct.display_name AS "displayName",
      ct.default_region AS "targetDefaultRegion",
      ct.disconnected_at::text AS "disconnectedAt"
    FROM external_resources er
    JOIN cloud_targets ct
      ON (ct.organization_id, ct.id) = (er.organization_id, er.cloud_target_id)
    WHERE er.organization_id = $1
      AND er.id = $2
      AND er.resource_type = 'service'
      AND NOT (er.cloud_target_id = ANY($3::uuid[]))`,
    [actor.organizationId, id, hidden],
  );
  return row ?? null;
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
    if (origin === 'managed') {
      const row = await loadManagedServiceRow(auth.actor, id);
      if (!row) return PLAIN_TITLE_METADATA;
      return {
        title: formatResourceTitle({
          name: row.name,
          environmentName: row.environmentName,
          projectId: row.projectId,
          hideProjectId: prefs.hideProjectIds,
        }),
      };
    }
    const row = await loadExternalServiceRow(auth.actor, id);
    if (!row) return PLAIN_TITLE_METADATA;
    return {
      title: formatResourceTitle({
        name: row.nativeName,
        projectId: row.projectId,
        hideProjectId: prefs.hideProjectIds,
      }),
    };
  } catch {
    return PLAIN_TITLE_METADATA;
  }
}

export default async function ServiceDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ origin: string; id: string }>;
  searchParams?: Promise<{
    githubSetup?: string | string[]; tab?: string | string[]; env?: string | string[]; action?: string | string[];
  }>;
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
  const initialTab = firstParam(query?.tab);
  const contextEnvironmentId = firstParam(query?.env);
  const githubSetup = firstParam(query?.githubSetup);
  const initialAction = firstParam(query?.action);

  const { pool } = await getRuntime();

  const findActiveOwnershipChange = async (
    projectId: string,
    region: string,
    nativeName: string,
  ): Promise<OwnershipChange | null> => {
    const { rows: [change] } = await pool.query<OwnershipChange>(
      `SELECT
        id,
        organization_id AS "organizationId",
        environment_id AS "environmentId",
        cloud_target_id AS "cloudTargetId",
        action,
        status,
        jsonb_build_object('projectId', project_id, 'region', region, 'nativeName', native_name) AS identity,
        managed_resource_id AS "managedResourceId",
        external_resource_id AS "externalResourceId",
        preview,
        preview_digest AS "previewDigest",
        expires_at::text AS "expiresAt",
        created_at::text AS "createdAt",
        completed_at::text AS "completedAt",
        error_message AS "errorMessage"
      FROM resource_ownership_changes
      WHERE organization_id = $1 AND project_id = $2 AND region = $3 AND native_name = $4
        AND status IN ('planning', 'awaiting_confirmation', 'executing', 'recovery_required')
        AND (status <> 'awaiting_confirmation' OR expires_at > clock_timestamp())
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
      [auth.actor.organizationId, projectId, region, nativeName],
    );
    if (!change?.preview?.dependencies?.length) return change ?? null;
    // The stored preview can name a secret or database in a project this account cannot reach.
    const hidden = [...(auth.actor.hiddenCloudTargetIds ?? [])];
    const dependencies = await dependenciesForReader(pool, auth.actor.organizationId, hidden, change.preview.dependencies);
    return dependencies === change.preview.dependencies ? change : { ...change, preview: { ...change.preview, dependencies: [...dependencies] } };
  };

  if (origin === 'managed') {
    const row = await loadManagedServiceRow(auth.actor, id);
    if (!row) notFound();

    const { rows: deployments } = await pool.query<ServiceDeploymentSummary>(
      `SELECT
        id,
        commit_sha AS "commitSha",
        actor, ${DEPLOYMENT_STARTED_BY_SQL} AS "startedBy",
        status, error_message AS "errorMessage", service_rollout->'baseline' AS "baselineTraffic",
        revision_name AS "revisionName",
        created_at::text AS "createdAt",
        completed_at::text AS "completedAt"
      FROM deployments
      WHERE organization_id = $1
        AND managed_resource_id = $2
      ORDER BY created_at DESC, id DESC
      LIMIT 30`,
      [auth.actor.organizationId, row.id],
    );

    const activeOwnershipChange = row.adoption
      ? await findActiveOwnershipChange(row.projectId, row.adoption.identity.region, row.adoption.identity.nativeName)
      : null;

    // A Managed Service that Soldeck created is edited and deleted in place: the page mounts the
    // workspace provider so Settings use the workspace resource form and removal dialog. Adopted
    // Services keep their configuration in GCP and need none of it.
    const loaded = row.adoption
      ? null
      : await loadResourceWorkspace(auth.actor, { kind: 'service', origin: 'managed', id: row.id });
    const workspace = loaded?.status === 'ok' ? loaded : null;

    const detail = (
        <ServiceDetail
          key={row.id}
          origin="managed"
          resourceId={row.id}
          serviceName={row.name}
          region={row.region}
          lastKnownStatus={row.status}
          consoleUrl={row.consoleUrl || gcpConsoleUrl(row.projectId, row.region, 'service', row.name)}
          provisioned={row.appliedSpec !== null}
          disconnected={row.disconnectedAt !== null}
          observeBaseUrl={`/api/environments/${encodeURIComponent(row.environmentId)}/observe?resourceId=${encodeURIComponent(row.id)}`}
          target={{
            id: row.cloudTargetId,
            projectId: row.projectId,
            displayName: row.displayName,
          }}
          environment={{
            id: row.environmentId,
            name: row.environmentName,
            protectionTier: row.protectionTier,
          }}
          managedSpec={row.spec}
          appliedSpec={row.appliedSpec}
          adoption={row.adoption}
          activeOwnershipChange={activeOwnershipChange}
          deployments={deployments}
          githubSetup={githubSetup}
          initialTab={initialTab}
          initialAction={initialAction}
          workspaceSeed={workspace?.seed}
        />
    );

    return (
      <main id="main-content" className="page-content">
        {workspace ? (
          <ResourceWorkspace
            {...workspace.workspace}
            removedHref={workspaceHref(row.cloudTargetId, row.environmentId, { tab: 'resources', kind: 'service' })}
          >
            {detail}
          </ResourceWorkspace>
        ) : detail}
      </main>
    );
  }

  const row = await loadExternalServiceRow(auth.actor, id);
  if (!row) notFound();

  const { rows: availableEnvironments } = await pool.query<{
    id: string;
    name: string;
    protectionTier: 'standard' | 'protected';
  }>(
    `SELECT id, name, protection_tier AS "protectionTier"
     FROM environments
     WHERE organization_id = $1 AND cloud_target_id = $2
     ORDER BY name`,
    [auth.actor.organizationId, row.cloudTargetId],
  );

  const activeOwnershipChange = await findActiveOwnershipChange(row.projectId, row.region, row.nativeName);

  return (
    <main id="main-content" className="page-content">
      <ServiceDetail
        key={row.id}
        origin="external"
        resourceId={row.id}
        serviceName={row.nativeName}
        region={row.region}
        lastKnownStatus={row.status}
        consoleUrl={row.consoleUrl || gcpConsoleUrl(row.projectId, row.region, 'service', row.nativeName)}
        provisioned={true}
        disconnected={row.disconnectedAt !== null}
        observeBaseUrl={`/api/external-resources/${encodeURIComponent(row.id)}/observe`}
        target={{
          id: row.cloudTargetId,
          projectId: row.projectId,
          displayName: row.displayName,
        }}
        targetDefaultRegion={row.targetDefaultRegion}
        availableEnvironments={availableEnvironments}
        activeOwnershipChange={activeOwnershipChange}
        lastSyncedAt={row.lastSyncedAt}
        initialTab={initialTab}
        contextEnvironmentId={contextEnvironmentId}
      />
    </main>
  );
}
