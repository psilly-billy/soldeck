import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { managedScheduleName } from '../../core/src/external-resources';
import {
  isGithubWebhookServiceName, systemResourceConfigFromEnv, webhookServiceNameReservation,
  type SystemResourceConfig,
} from '../../core/src/system-resources';
import type { OverridableWarning } from '../../core/src/overrides';

export function databaseNameMatchesSql(parameter: string): string {
  return "(mr.name = ANY(" + parameter + "::text[]) OR EXISTS (" +
    "SELECT 1 FROM jsonb_array_elements(COALESCE(mr.spec->'readReplicas', '[]') || " +
    "COALESCE(mr.applied_spec->'readReplicas', '[]')) replica WHERE replica->>'name' = ANY(" +
    parameter + "::text[])))";
}

/**
 * SQL boolean: the External Resource row `alias` is managed by another Soldeck install (see
 * `isForeignInstallMetadata`). `alias` is a table alias written by the caller, never request input.
 */
export function foreignInstallSql(alias: string): string {
  return `(COALESCE(${alias}.metadata->>'soldeckInstall' IN ('other', 'this_unrecorded'), false)
    OR COALESCE(${alias}.metadata->'labels'->>'managed-by' = 'soldeck', false)
    OR COALESCE(jsonb_typeof(${alias}.metadata->'labels'->'soldeck-install') = 'string', false))`;
}

/** Whether the External Resource `id` is managed by another Soldeck install. */
export async function isForeignInstallExternal(db: Pool | PoolClient, organizationId: string, id: string): Promise<boolean> {
  const { rows: [row] } = await db.query<{ foreign: boolean }>(
    `SELECT ${foreignInstallSql('er')} AS foreign FROM external_resources er WHERE er.organization_id = $1 AND er.id = $2`,
    [organizationId, id]);
  return row?.foreign === true;
}

/**
 * Environment ids, among `candidates`, that belong to this install: a current environment, or one
 * this install's history still names (audit log, operations, teardowns). Environments are deleted
 * outright, so a deleted environment counts as ours only while some record of it remains.
 */
export async function knownEnvironmentIds(db: Pool | PoolClient, candidates: readonly string[]): Promise<Set<string>> {
  const ids = [...new Set(candidates.map(id => id.toLowerCase()).filter(isUuidLike))];
  if (!ids.length) return new Set();
  const { rows } = await db.query<{ id: string }>(`
    SELECT id::text AS id FROM environments WHERE id = ANY($1::uuid[])
    UNION SELECT environment_id::text FROM environment_teardowns WHERE environment_id = ANY($1::uuid[])
    UNION SELECT environment_id::text FROM operations WHERE environment_id = ANY($1::uuid[])
    UNION SELECT environment_id::text FROM audit_log
      WHERE organization_id IN (SELECT id FROM organizations) AND environment_id = ANY($1::uuid[])`, [ids]);
  return new Set(rows.map(row => row.id.toLowerCase()));
}

function isUuidLike(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
}

// Arguments are SQL expressions supplied by callers, never request values.
export function physicalOwnerSql(type: string, names: string, project: string, region: string, exclude = 'FALSE') {
  return `SELECT 1 FROM managed_resources mr
    JOIN environments owner_env ON (owner_env.organization_id, owner_env.id) = (mr.organization_id, mr.environment_id)
    JOIN cloud_targets owner_target ON (owner_target.organization_id, owner_target.id) = (owner_env.organization_id, owner_env.cloud_target_id)
    WHERE mr.resource_type = ${type}
      AND mr.released_at IS NULL AND NOT (mr.status = 'healthy' AND mr.applied_spec IS NULL)
      AND (${type} = 'bucket' OR coalesce(mr.adoption #>> '{identity,projectId}', owner_target.project_id) = ${project})
      AND (${type} NOT IN ('service', 'job') OR coalesce(mr.adoption #>> '{identity,region}', owner_target.default_region) = ${region})
      AND (coalesce(mr.adoption #>> '{identity,nativeName}', mr.name) = ANY(${names}::text[])
        OR (${type} = 'database' AND ${databaseNameMatchesSql(names)}))
      AND NOT (${exclude})`;
}

export async function hasPhysicalOwner(db: Pool | PoolClient, resource: {
  resourceType: string; projectId: string; region: string; name: string;
}, exceptOrganizationId?: string) {
  const { rowCount } = await db.query(
    `${physicalOwnerSql('$1', '$2', '$3', '$4', 'mr.organization_id IS NOT DISTINCT FROM $5::uuid')} LIMIT 1`,
    [resource.resourceType, [resource.name], resource.projectId, resource.region, exceptOrganizationId ?? null],
  );
  return Boolean(rowCount);
}

export async function hasPhysicalCollision(db: Pool | PoolClient, target: {
  projectId: string; region: string; organizationId: string; id: string;
}, resourceType: string, name: string, allowExisting = false, includeExternal = true) {
  const { rowCount } = await db.query(`
    ${physicalOwnerSql('$1', '$2', '$3', '$4', "$7 AND (mr.organization_id, mr.environment_id, mr.name) = ($5::uuid, $6::uuid, ($2::text[])[1])")}
    UNION ALL
    SELECT 1 FROM external_resources er
    JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (er.organization_id, er.cloud_target_id)
    WHERE $8::boolean
      AND er.resource_type = $1 AND er.native_name = ANY($2::text[])
      AND ($1 = 'bucket' OR ct.project_id = $3)
      AND ($1 NOT IN ('service', 'job') OR er.region = $4)
    LIMIT 1`, [resourceType, [name], target.projectId, target.region, target.organizationId, target.id, allowExisting, includeExternal]);
  return Boolean(rowCount);
}

/**
 * True when a new Soldeck service with this name would replace the GitHub webhook receiver in this
 * project (see `webhookServiceNameReservation`): callers ask first (`webhookServiceNameWarning`).
 * The receiver counts as found here when discovery recorded a Cloud Run service with that name in
 * the project, in any region.
 */
export async function isWebhookServiceName(db: Pool | PoolClient, projectId: string, name: string,
  config: SystemResourceConfig = systemResourceConfigFromEnv()): Promise<boolean> {
  if (!isGithubWebhookServiceName(name, config)) return false;
  const { rowCount } = await db.query(`SELECT 1 FROM external_resources er
    JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (er.organization_id, er.cloud_target_id)
    WHERE ct.project_id = $1 AND er.resource_type = 'service' AND lower(er.native_name) = lower($2) LIMIT 1`, [projectId, name]);
  return webhookServiceNameReservation(projectId, name, config, Boolean(rowCount)) !== null;
}

/** The "Are you sure?" warning for deploying a service under the webhook receiver's name. */
export function webhookServiceNameWarning(name: string): OverridableWarning {
  return { code: 'system_resource',
    message: `${name} is Soldeck's GitHub webhook receiver in this project. Deploying a service with this name replaces it.` };
}

/**
 * The Cloud Scheduler job name Soldeck gives the schedule of a Job it manages: the same expression
 * as `google_cloud_scheduler_job.jobs` in infra/opentofu/serverless-core
 * (`soldeck-<20 hex of sha256("<organization>/<environment>")>-<job name>`).
 */
export function managedJobScheduleName(organizationId: string, environmentId: string, jobName: string): string {
  const digest = createHash('sha256').update(`${organizationId}/${environmentId}`).digest('hex').slice(0, 20);
  return managedScheduleName(digest, jobName);
}

/**
 * The Cloud Scheduler job names Soldeck's records give to the Jobs it manages in a GCP project.
 * Scheduler jobs carry no labels, so this exact name is how discovery tells Soldeck's own schedules
 * from the ones made outside it. Every Job in the records counts, with or without a schedule set:
 * the name is reserved for that Job, and a schedule that is being added or removed still has it.
 */
export async function managedScheduleNames(db: Pool | PoolClient, projectId: string): Promise<Set<string>> {
  const { rows } = await db.query<{ organizationId: string; environmentId: string; name: string }>(`
    SELECT mr.organization_id::text AS "organizationId", mr.environment_id::text AS "environmentId", mr.name
    FROM managed_resources mr
    JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
    JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
    WHERE mr.resource_type = 'job' AND ct.project_id = $1`, [projectId]);
  return new Set(rows.map(row => managedJobScheduleName(row.organizationId, row.environmentId, row.name)));
}

export function physicalJobLockKey(projectId: string, region: string, name: string) {
  return `physical-job/${projectId}/${region}/${name}`;
}
