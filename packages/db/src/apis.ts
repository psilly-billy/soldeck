import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { ActorContext } from '../../core/src/actor';
import { isUuid } from '../../core/src/applications';
import {
  ProjectApiError, parseDisableApiRequest, parseEnableApiRequest, projectApiLocks,
  type ApiMutationResult, type ProjectApis, type ProjectApiUsage, type ServiceUsagePort, type WorkloadCount,
} from '../../core/src/apis';
import { requireOverrides, splitConfirmOverrides, type OverridableWarning, type OverrideCode } from '../../core/src/overrides';
import { systemResourceConfigFromEnv, type SystemResourceConfig } from '../../core/src/system-resources';
import { invalidateProjectBillingCache } from './billing';
import { bucketProjectEnvironments, lockBucketProject } from './buckets';
import { isLockNotAvailable, queuedBehindChanges, waitBrieflyForLocks } from './change-queue';
import { hiddenTargetsOf, refuseHidden } from './project-reach';
import { WAITING_FOR_CHANGE_CODE } from '../../core/src/waiting-for-change';
import { invalidateProjectIamCache, protectedEnvironmentWarning } from './iam';
import { foreignInstallSql } from './physical-ownership';

type Target = { projectId: string; disconnected: boolean };

interface UsageRow {
  kind: string;
  services: number;
  jobs: number;
  databases: number;
  secrets: number;
  buckets: number;
  topics: number;
  alerts: number;
  schedules: number;
}

/**
 * What in a GCP project depends on which API (`ProjectApiUsage`): live Managed Resources in every
 * Environment and organization (adopted services by their GCP identity), existing resources
 * discovered there, resources another Soldeck install manages there (`otherInstall`), the last
 * architecture scan, where the state lives, and the webhook receiver.
 */
export async function projectApiUsage(db: Pool | PoolClient, projectId: string,
  config: SystemResourceConfig = systemResourceConfigFromEnv()): Promise<ProjectApiUsage> {
  const registry = `%-docker.pkg.dev/${projectId}/%`;
  const { rows } = await db.query<UsageRow>(`
    WITH managed AS (
      SELECT mr.organization_id, mr.environment_id, mr.id, mr.resource_type,
        COALESCE(mr.adoption #>> '{identity,nativeName}', mr.name) AS name, COALESCE(mr.applied_spec, mr.spec) AS spec
      FROM managed_resources mr
      JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
      JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
      WHERE COALESCE(mr.adoption #>> '{identity,projectId}', ct.project_id) = $1 AND mr.released_at IS NULL
        AND (mr.applied_spec IS NOT NULL OR mr.status = 'pending' OR mr.adoption IS NOT NULL)
    ), managed_flags AS (
      SELECT m.resource_type, m.name,
        m.resource_type = 'job' AND COALESCE(m.spec->>'schedule', '') <> '' AS scheduled,
        EXISTS (SELECT 1 FROM deployment_sources ds
          WHERE (ds.organization_id, ds.environment_id, ds.managed_resource_id) = (m.organization_id, m.environment_id, m.id)
            AND ds.config->>'sourceType' = 'git_cloud_build')
        OR EXISTS (SELECT 1 FROM deployments d
          WHERE (d.organization_id, d.environment_id, d.managed_resource_id) = (m.organization_id, m.environment_id, m.id)
            AND d.active AND d.source_config->>'sourceType' = 'git_cloud_build') AS built,
        EXISTS (SELECT 1 FROM deployments d
          WHERE (d.organization_id, d.environment_id, d.managed_resource_id) = (m.organization_id, m.environment_id, m.id)
            AND d.active AND d.image LIKE $2) AS registry,
        m.resource_type = 'service' AND jsonb_typeof(m.spec->'domains') = 'array' AND jsonb_array_length(m.spec->'domains') > 0 AS domains,
        m.resource_type = 'service' AND jsonb_typeof(m.spec->'domains') = 'array' AND jsonb_array_length(m.spec->'domains') > 0
          AND COALESCE(m.spec->>'dnsZone', '') <> '' AS dns_zone
      FROM managed m
    ), external AS (
      SELECT DISTINCT er.resource_type, er.region, er.native_name,
        EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(er.metadata->'images') = 'array'
          THEN er.metadata->'images' ELSE '[]'::jsonb END) image WHERE image LIKE $2) AS registry
      FROM external_resources er
      JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (er.organization_id, er.cloud_target_id)
      WHERE ct.project_id = $1 AND NOT ${foreignInstallSql('er')}
        AND NOT EXISTS (SELECT 1 FROM managed_resources mr WHERE mr.released_at IS NULL AND mr.adoption IS NOT NULL
          AND mr.adoption #>> '{identity,projectId}' = ct.project_id AND mr.adoption #>> '{identity,region}' = er.region
          AND mr.adoption #>> '{identity,nativeName}' = er.native_name)
    ), other_install AS (
      -- Resources another Soldeck install manages here: this install can't see what they need, so their APIs ask first.
      SELECT DISTINCT er.resource_type, er.region, er.native_name
      FROM external_resources er
      JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (er.organization_id, er.cloud_target_id)
      WHERE ct.project_id = $1 AND ${foreignInstallSql('er')}
        -- A claimed ("This is mine") service is this install's adopted service now.
        AND NOT (er.resource_type = 'service' AND EXISTS (SELECT 1 FROM managed_resources mr WHERE mr.released_at IS NULL AND mr.adoption IS NOT NULL
          AND mr.adoption #>> '{identity,projectId}' = ct.project_id AND mr.adoption #>> '{identity,region}' = er.region
          AND mr.adoption #>> '{identity,nativeName}' = er.native_name))
    ), architecture AS (
      SELECT DISTINCT edge->>'label' AS label, node->>'name' AS name, node->>'kind' AS node_kind
      FROM project_architectures pa
      JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (pa.organization_id, pa.cloud_target_id)
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(pa.snapshot->'edges') = 'array'
        THEN pa.snapshot->'edges' ELSE '[]'::jsonb END) edge
      JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(pa.snapshot->'nodes') = 'array'
        THEN pa.snapshot->'nodes' ELSE '[]'::jsonb END) node ON node->>'id' = edge->>'from'
      WHERE ct.project_id = $1 AND edge->>'label' IN ('VPC access connector', 'VPC egress network', 'Private network configuration')
    ), counted AS (
      -- One row per resource and reason; the same resource seen twice (managed and in the scan) counts once, by name.
      SELECT 'all' AS kind, resource_type, name FROM managed_flags
      UNION SELECT 'all', resource_type, native_name FROM external
      UNION SELECT 'other_install', resource_type, native_name FROM other_install
      UNION SELECT 'scheduled', resource_type, name FROM managed_flags WHERE scheduled
      UNION SELECT 'built', resource_type, name FROM managed_flags WHERE built
      UNION SELECT 'registry', resource_type, name FROM managed_flags WHERE built OR registry
      UNION SELECT 'registry', resource_type, native_name FROM external WHERE registry
      UNION SELECT 'private_database', resource_type, name FROM managed_flags WHERE resource_type = 'database'
      UNION SELECT 'domains', resource_type, name FROM managed_flags WHERE domains
      UNION SELECT 'dns_zone', resource_type, name FROM managed_flags WHERE dns_zone
      UNION SELECT CASE label WHEN 'VPC access connector' THEN 'vpc_connector' WHEN 'VPC egress network' THEN 'vpc_egress'
          ELSE 'private_database' END,
        CASE node_kind WHEN 'cloud-run' THEN 'service' WHEN 'cloud-run-job' THEN 'job' WHEN 'cloud-sql' THEN 'database' END, name
        FROM architecture
    )
    SELECT kind,
      count(*) FILTER (WHERE resource_type = 'service')::int AS services,
      count(*) FILTER (WHERE resource_type = 'job')::int AS jobs,
      count(*) FILTER (WHERE resource_type = 'database')::int AS databases,
      count(*) FILTER (WHERE resource_type = 'secret')::int AS secrets,
      count(*) FILTER (WHERE resource_type = 'bucket')::int AS buckets,
      count(*) FILTER (WHERE resource_type = 'topic')::int AS topics,
      count(*) FILTER (WHERE resource_type = 'alert')::int AS alerts,
      count(*) FILTER (WHERE resource_type = 'schedule')::int AS schedules
    FROM counted GROUP BY kind`, [projectId, registry]);
  const { rows: [flags] } = await db.query<{ stateInProject: boolean; receiverFound: boolean }>(`SELECT
    EXISTS (SELECT 1 FROM cloud_targets WHERE project_id = $1 AND state_bucket_source = 'project') AS "stateInProject",
    EXISTS (SELECT 1 FROM external_resources er
      JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (er.organization_id, er.cloud_target_id)
      WHERE ct.project_id = $1 AND er.resource_type = 'service' AND lower(er.native_name) = ANY($2::text[])) AS "receiverFound"`,
  [projectId, config.githubWebhookServices]);
  const row = (kind: string) => rows.find(item => item.kind === kind);
  const workloads = (kind: string): WorkloadCount => ({ services: row(kind)?.services ?? 0, jobs: row(kind)?.jobs ?? 0 });
  return {
    workloads: workloads('all'),
    scheduledJobs: row('scheduled')?.jobs ?? 0,
    builtFromSource: workloads('built'),
    registryImages: workloads('registry'),
    databases: row('all')?.databases ?? 0,
    privateNetworkDatabases: row('private_database')?.databases ?? 0,
    domainServices: row('domains')?.services ?? 0,
    dnsZoneServices: row('dns_zone')?.services ?? 0,
    vpcEgress: workloads('vpc_egress'),
    vpcConnector: workloads('vpc_connector'),
    secrets: row('all')?.secrets ?? 0,
    buckets: row('all')?.buckets ?? 0,
    topics: row('all')?.topics ?? 0,
    alerts: row('all')?.alerts ?? 0,
    outsideSchedules: row('all')?.schedules ?? 0,
    otherInstall: {
      services: row('other_install')?.services ?? 0,
      jobs: row('other_install')?.jobs ?? 0,
      databases: row('other_install')?.databases ?? 0,
      secrets: row('other_install')?.secrets ?? 0,
      buckets: row('other_install')?.buckets ?? 0,
    },
    stateBucketInProject: flags.stateInProject,
    hostsGithubWebhookReceiver: flags.receiverFound || (config.githubWebhookProjects ?? []).includes(projectId),
  };
}

/** What uses this API in this project (or why Soldeck needs it), or null: the text of its `api_in_use` warning. */
export async function apiDisableLock(db: Pool | PoolClient, projectId: string, serviceName: string): Promise<string | null> {
  return projectApiLocks(await projectApiUsage(db, projectId))[serviceName] ?? null;
}

export function projectApis(pool: Pool, actor: ActorContext, port: ServiceUsagePort) {
  /** `brief`: gives up after a short wait for the project row instead of blocking behind a running change (change-queue.ts). */
  async function transaction<T>(run: (client: PoolClient) => Promise<T>, brief = false): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (brief) await waitBrieflyForLocks(client);
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async function target(db: Pool | PoolClient, id: string, lock = false): Promise<Target> {
    const missing = () => new ProjectApiError('not_found', 404, 'Project was not found.');
    if (!isUuid(id)) throw missing();
    // A project the account cannot reach is answered like one that does not exist.
    await refuseHidden(db, actor, id, missing);
    const { rows: [row] } = await db.query<Target>(`SELECT project_id AS "projectId",
      disconnected_at IS NOT NULL AS disconnected FROM cloud_targets
      WHERE organization_id = $1 AND id = $2 ${lock ? 'FOR UPDATE' : ''}`, [actor.organizationId, id]);
    if (!row) throw missing();
    if (row.disconnected) throw new ProjectApiError('target_disconnected', 409, 'Project is disconnected.');
    return row;
  }

  async function list(cloudTargetId: string): Promise<ProjectApis> {
    const { projectId } = await target(pool, cloudTargetId);
    const [listed, environments, usage] = await Promise.all([
      port.listEnabledServices(projectId),
      bucketProjectEnvironments(pool, projectId),
      projectApiUsage(pool, projectId),
    ]);
    const protectedEnvironments = environments.filter(environment =>
      environment.organizationId === actor.organizationId.toLowerCase() && environment.protectionTier === 'protected',
    ).map(({ id, name }) => ({ id, name }));
    return { cloudTargetId, projectId, ...listed, protectedEnvironments, locks: projectApiLocks(usage) };
  }

  /** While another change runs in the project nothing is sent to Google: the caller gets `waiting_for_change`. */
  function mutate(id: string, action: 'enable' | 'disable', raw: unknown): Promise<ApiMutationResult> {
    return queuedBehindChanges(pool, { organizationId: actor.organizationId, cloudTargetId: id, hiddenCloudTargetIds: hiddenTargetsOf(actor) },
      () => mutateNow(id, action, raw));
  }

  async function mutateNow(id: string, action: 'enable' | 'disable', raw: unknown): Promise<ApiMutationResult> {
    const { body, confirmed } = splitConfirmOverrides(raw);
    const { serviceName, protectedEnvironmentConfirmations = [] } =
      action === 'enable' ? parseEnableApiRequest(body) : parseDisableApiRequest(body);
    const { projectId } = await target(pool, id);
    const correlationId = randomUUID();
    let accepted: OverrideCode[] = [];
    /**
     * Every warning for this change, asked once: turning off an API something uses (or
     * Soldeck needs) and any change in a project running Protected Environments. Checked again
     * right before dispatch, under the project lock: something may have started using it.
     */
    async function check(client: PoolClient) {
      await lockBucketProject(client, projectId);
      const current = await target(client, id, true);
      if (current.projectId !== projectId) throw new ProjectApiError('failed_precondition', 409, 'Project changed. Refresh and retry.');
      const inUse = action === 'disable' ? await apiDisableLock(client, projectId, serviceName) : null;
      const warnings: Array<OverridableWarning | null> = [
        inUse ? { code: 'api_in_use', message: `${inUse} Turning off ${serviceName} can stop it working.` } : null,
        await protectedEnvironmentWarning(client, projectId, actor.organizationId, protectedEnvironmentConfirmations),
      ];
      accepted = requireOverrides(confirmed, warnings).map(warning => warning.code);
    }

    async function audit(db: Pool | PoolClient, outcome: string, details: object = {}) {
      const prefix = `gcp_api_${action}`;
      const event = outcome === 'requested' ? `${prefix}_requested` : prefix;
      await db.query(`INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
        VALUES ($1,$2,$3,$4,$5,$6)`, [
        actor.organizationId, id, actor.actor, event, outcome, { correlationId, projectId, serviceName, ...details },
      ]);
    }

    await transaction(async client => {
      await check(client);
      await audit(client, 'requested', { protectedEnvironmentConfirmations, confirmedWarnings: accepted });
    }, true);

    let dispatched = false;
    try {
      return await transaction(async client => {
        await check(client);
        dispatched = true;
        const result = await (action === 'enable'
          ? port.enableService(projectId, serviceName)
          : port.disableService(projectId, serviceName));
        await invalidateProjectIamCache(client, projectId);
        await invalidateProjectBillingCache(client, projectId);
        await audit(client, result.status === 'pending' ? 'queued' : result.status, { ...result, confirmedWarnings: accepted });
        return { ...result, serviceName, correlationId };
      }, true);
    } catch (error) {
      if (!dispatched && isLockNotAvailable(error)) {
        // Another change took the project between the two steps: nothing was sent to Google.
        await audit(pool, 'failed', { code: WAITING_FOR_CHANGE_CODE });
        throw error;
      }
      if (dispatched && !(error instanceof ProjectApiError)) {
        await transaction(async client => {
          await lockBucketProject(client, projectId);
          await invalidateProjectIamCache(client, projectId);
          await invalidateProjectBillingCache(client, projectId);
          await audit(client, 'unknown');
        });
        return { status: 'unknown', serviceName, correlationId };
      }
      const failure = error instanceof ProjectApiError ? error :
        new ProjectApiError('provider_error', 502, 'The Service Usage request failed.');
      // Google's terms and billing refusals keep their plain sentence (and the terms page), so
      // Activity can say what to do; other failures keep only their code, as before.
      const explained = failure.code === 'terms_not_accepted' || failure.code === 'billing_required'
        ? { errorMessage: failure.message, ...(failure.details?.termsUrl && { termsUrl: failure.details.termsUrl }) }
        : {};
      await audit(pool, 'failed', { code: failure.code, ...explained });
      throw failure;
    }
  }

  return {
    list,
    enable: (id: string, input: unknown) => mutate(id, 'enable', input),
    disable: (id: string, input: unknown) => mutate(id, 'disable', input),
  };
}
