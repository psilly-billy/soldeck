import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import type { ActorContext } from '../../core/src/actor';
import { requireOverrides, type OverridableWarning } from '../../core/src/overrides';
import { isUuid } from '../../core/src/applications';
import {
  classifySystemResource, systemResourceWarning,
  type SystemResourceConfig,
} from '../../core/src/system-resources';
import type { AdoptionDependency, ConfirmOwnershipChange, OwnershipAction, OwnershipChange } from '../../core/src/resource-adoption';
import { activeStateMoveSql, systemResourceConfig } from './state-location';
import { hiddenTargetsOf } from './project-reach';
import { copiedDatabaseCheck } from './install-identity';
import {
  FOREIGN_INSTALL_CODE, FOREIGN_INSTALL_METADATA_VALUE, FOREIGN_INSTALL_REFUSAL, SOLDECK_ENV_LABEL_KEY,
  UNRECORDED_ENVIRONMENT_METADATA_VALUE, hasSoldeckOwnershipLabels,
} from '../../core/src/external-resources';
import { SOLDECK_INSTALL_LABEL_KEY, isInstallConflictError } from '../../core/src/install-identity';
import {
  CLAIM_AUDIT_ACTIONS, CLAIM_LABEL, CLAIM_LABELS_CHANGED_REFUSAL, CLAIM_NAME_MISMATCH_REFUSAL, CLAIM_NOT_ORPHAN_REFUSAL,
  CLAIM_NO_ENV_LABEL_REFUSAL, CLAIM_UNSUPPORTED_TYPE_REFUSAL, CLAIMABLE_RESOURCE_TYPES, type ResourceClaimRecord,
} from '../../core/src/resource-claim';

export const OWNERSHIP_QUEUE = 'resource-ownership-change';

export class OwnershipRequestError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409, readonly code?: string) {
    super(message);
  }
}

type LabelledSubject = { labels?: Record<string, unknown> | null; soldeckInstall?: string | null };

function labelValue(labels: Record<string, unknown> | null | undefined, key: string): string | null {
  const value = labels?.[key];
  return typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : null;
}

/** Whether discovery keeps this External Resource read-only as a Soldeck install's (another's, or ours unrecorded). */
function isClaimableSubject(subject: LabelledSubject): boolean {
  return subject.soldeckInstall === FOREIGN_INSTALL_METADATA_VALUE ||
    subject.soldeckInstall === UNRECORDED_ENVIRONMENT_METADATA_VALUE ||
    hasSoldeckOwnershipLabels(subject.labels) || labelValue(subject.labels, SOLDECK_INSTALL_LABEL_KEY) !== null;
}

/** The claim was recorded for these labels; refuse when the stored resource no longer matches. */
function assertClaimSubject(subject: LabelledSubject, claim: ResourceClaimRecord) {
  if (!isClaimableSubject(subject) || labelValue(subject.labels, SOLDECK_ENV_LABEL_KEY) !== claim.labelEnvironmentId ||
      labelValue(subject.labels, SOLDECK_INSTALL_LABEL_KEY) !== claim.labelInstallId) {
    throw new OwnershipRequestError(CLAIM_LABELS_CHANGED_REFUSAL, 409, FOREIGN_INSTALL_CODE);
  }
}

/** One Activity entry for a claim step ("This is mine"). Details never include secrets. */
export async function recordClaimAudit(db: Pool | PoolClient, entry: {
  organizationId: string; cloudTargetId: string; environmentId?: string | null; actor: string;
  step: keyof typeof CLAIM_AUDIT_ACTIONS; outcome: string; details: Record<string, unknown>;
}) {
  await db.query(`INSERT INTO audit_log (organization_id, cloud_target_id, environment_id, actor, action, outcome, details)
    VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
  [entry.organizationId, entry.cloudTargetId, entry.environmentId ?? null, entry.actor, CLAIM_AUDIT_ACTIONS[entry.step],
    entry.outcome, JSON.stringify({ label: CLAIM_LABEL, ...entry.details })]);
}

/**
 * Refuse taking ownership of a resource another Soldeck install manages (two OpenTofu states would
 * then own it). Taking ownership of one of Soldeck's own resources is an "Are you sure?" warning
 * (`system_resource` / `state_bucket`), returned for the caller to ask. Decided from the discovered
 * identity and labels.
 */
function systemResourceAdoptionWarning(subject: {
  type: string; name: string; labels?: Record<string, unknown> | null; soldeckInstall?: string | null;
}, projectId: string, config: SystemResourceConfig, claim?: ResourceClaimRecord | null): OverridableWarning | null {
  // A recorded claim ("This is mine", typed name verified) is the one override of the
  // foreign-install refusal, and only for the exact labels it was recorded with.
  if (claim) assertClaimSubject(subject, claim);
  else if (isClaimableSubject(subject)) {
    throw new OwnershipRequestError(FOREIGN_INSTALL_REFUSAL, 409, FOREIGN_INSTALL_CODE);
  }
  const kind = subject.type === 'bucket' ? 'bucket' : subject.type;
  const system = classifySystemResource({ projectId, kind, name: subject.name, labels: subject.labels ?? null }, config);
  return system ? systemResourceWarning(system, 'add this resource to an Environment') : null;
}

const ownershipColumnsWith = (status: string) => `id, organization_id AS "organizationId", environment_id AS "environmentId",
  cloud_target_id AS "cloudTargetId", action, ${status} AS status,
  jsonb_build_object('projectId', project_id, 'region', region, 'nativeName', native_name) AS identity,
  managed_resource_id AS "managedResourceId", external_resource_id AS "externalResourceId",
  preview, preview_digest AS "previewDigest", expires_at::text AS "expiresAt",
  created_at::text AS "createdAt", completed_at::text AS "completedAt", error_message AS "errorMessage"`;
export const ownershipColumns = ownershipColumnsWith('status');

export async function ownershipTransaction<T>(pool: Pool, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    if (['ownership_change_active_environment', 'ownership_change_active_service', 'adopted_service_active_identity']
      .includes((error as { constraint?: string }).constraint ?? '')) {
      throw new OwnershipRequestError('The Environment or Cloud Run service is already reserved.', 409);
    }
    throw error;
  } finally {
    client.release();
  }
}

export interface OwnershipJob {
  organizationId: string;
  id: string;
  phase: 'plan' | 'execute' | 'reconcile';
}

export async function ensureOwnershipQueue(boss: PgBoss) {
  await boss.createQueue(OWNERSHIP_QUEUE, { expireInSeconds: 1800, retryLimit: 0 });
}

async function enqueue(client: PoolClient, boss: PgBoss, change: OwnershipChange, phase: OwnershipJob['phase']) {
  const payload: OwnershipJob = { organizationId: change.organizationId, id: change.id, phase };
  const id = await boss.send(OWNERSHIP_QUEUE, payload, {
    db: { executeSql: (sql, values) => client.query(sql, values) },
  });
  if (!id) throw new Error('Ownership change could not be queued.');
}

export async function readOwnershipEnvironment(
  client: PoolClient, organizationId: string, environmentId: string, lock = false, hidden: readonly string[] = [],
) {
  const { rows: [environment] } = await client.query<{
    id: string; name: string; tier: string; target: string; project: string; region: string; disconnected: boolean;
  }>(`SELECT e.id, e.name, e.protection_tier AS tier, ct.id AS target, ct.project_id AS project,
    ct.default_region AS region, ct.disconnected_at IS NOT NULL AS disconnected
    FROM environments e JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
    WHERE e.organization_id = $1 AND e.id = $2 AND NOT (e.cloud_target_id = ANY($3::uuid[])) ${lock ? 'FOR UPDATE OF e FOR SHARE OF ct' : ''}`,
  [organizationId, environmentId, [...hidden]]);
  if (!environment) throw new OwnershipRequestError('Environment not found.', 404);
  return environment;
}

/**
 * Records ownership changes whose background job died (planning or executing with no queued or
 * running job: failed, or recovery needed once Google Cloud was changed) and previews whose time to
 * confirm ran out (expired). Run by the worker's sweep and by requests that change an ownership
 * change; never by a read. `hidden`: projects the signed-in account cannot reach, left alone.
 */
async function expire(pool: Pool | PoolClient, organizationId: string | null, hidden: readonly string[] = []) {
  await pool.query(`UPDATE resource_ownership_changes c SET
    status = CASE WHEN c.status = 'executing' AND c.execution_metadata @> '{"mutationStarted":true}'
      THEN 'recovery_required' ELSE 'failed' END,
    error_message = 'The ownership worker stopped before recording an outcome.',
    completed_at = CASE WHEN c.status = 'executing' AND c.execution_metadata @> '{"mutationStarted":true}'
      THEN NULL ELSE clock_timestamp() END
    WHERE ($1::uuid IS NULL OR c.organization_id = $1) AND c.status IN ('planning', 'executing')
      AND NOT (c.cloud_target_id = ANY($3::uuid[]))
      AND NOT EXISTS (SELECT 1 FROM pgboss.job j WHERE j.name = $2
        AND j.data->>'organizationId' = c.organization_id::text AND j.data->>'id' = c.id::text
        AND j.state IN ('created', 'retry', 'active'))`, [organizationId, OWNERSHIP_QUEUE, [...hidden]]);
  await pool.query(`UPDATE resource_ownership_changes SET status = 'expired', completed_at = clock_timestamp()
    WHERE ($1::uuid IS NULL OR organization_id = $1) AND status = 'awaiting_confirmation' AND expires_at <= clock_timestamp()
      AND NOT (cloud_target_id = ANY($2::uuid[]))`, [organizationId, [...hidden]]);
}

/** Every minute the ownership worker records dead and expired ownership changes. */
export const OWNERSHIP_RECONCILIATION_QUEUE = 'resource-ownership-reconciliation';

/**
 * The worker's sweep for ownership changes (adopt, release, "This is mine"): one whose job died is
 * recorded as failed (or as needing recovery), a preview past its time is recorded as expired.
 * Pages and other reads show ownership changes as stored, except that a preview past its time
 * reads as expired at once. Projects the signed-in account cannot reach are left alone.
 */
export async function reconcileOwnershipChangesEverywhere(pool: Pool, hiddenCloudTargetIds: readonly string[] = []) {
  await expire(pool, null, hiddenCloudTargetIds);
}

/**
 * The columns as a reader sees them: a preview whose time to confirm ran out reads as expired, so
 * nobody is offered a confirmation that would be refused. The row itself is recorded as expired by
 * the worker's sweep (or the next request that changes it); a read writes nothing.
 */
const ownershipReadColumns = ownershipColumnsWith(
  `CASE WHEN status = 'awaiting_confirmation' AND expires_at <= clock_timestamp() THEN 'expired' ELSE status END`);

function validateId(id: string) {
  if (!isUuid(id)) throw new OwnershipRequestError('Resource not found.', 404);
}

/**
 * What a service refers to (a secret, a database), as an account with these hidden projects may
 * read it. What Google answered about a dependency ("resolved" or "missing") was answered to the
 * account that made the preview, so this account reads it only for a dependency PROVEN to be in a
 * project it reaches:
 * - its stored id names an inventory row of a reachable project (ids compare in lower case), or
 * - the project part of its name is the Google Cloud project ID of a reachable stored project.
 * Every other dependency reads "unread", the same as one Google was not asked about: one in a
 * hidden project, one in a project Soldeck does not store, and one named by project NUMBER
 * (`projects/123456789012/secrets/x`), because Soldeck stores no project numbers and so cannot
 * tell whose project that is. A stored id that is not proven (hidden, or since deleted from the
 * inventory) is always left out. Returns the same array when nothing changes.
 */
export async function dependenciesForReader<D extends AdoptionDependency>(
  db: Pool | PoolClient, organizationId: string, hidden: readonly string[], dependencies: readonly D[],
): Promise<readonly D[]> {
  if (!hidden.length || !dependencies.length) return dependencies;
  // A project id is reachable when at least one stored row of it is.
  const { rows: projects } = await db.query<{ project: string }>(
    `SELECT project_id AS project FROM cloud_targets WHERE organization_id = $1
     GROUP BY project_id HAVING NOT bool_and(id = ANY($2::uuid[]))`, [organizationId, [...hidden]]);
  const reachableProjects = new Set(projects.map(row => row.project.toLowerCase()));
  const idOf = (dependency: D) => typeof dependency.externalResourceId === 'string' && isUuid(dependency.externalResourceId.toLowerCase())
    ? dependency.externalResourceId.toLowerCase() : null;
  const ids = dependencies.map(idOf).filter((id): id is string => id !== null);
  const { rows: visibleResources } = ids.length ? await db.query<{ id: string }>(
    `SELECT id FROM external_resources
     WHERE organization_id = $1 AND id = ANY($2::uuid[]) AND NOT (cloud_target_id = ANY($3::uuid[]))`,
    [organizationId, ids, [...hidden]]) : { rows: [] };
  const visibleIds = new Set(visibleResources.map(row => row.id.toLowerCase()));
  // `projects/<project>/secrets/<name>`, or `<project>:<region>:<instance>` for a database.
  const projectOf = (nativeName: string) => (/^projects\/([^/]+)\//.exec(nativeName)?.[1] ?? /^([^:/]+):/.exec(nativeName)?.[1] ?? '').toLowerCase();
  let changed = false;
  const readable = dependencies.map(dependency => {
    const id = idOf(dependency);
    const idProven = id !== null && visibleIds.has(id);
    const projectProven = reachableProjects.has(projectOf(dependency.nativeName));
    if (idProven || (projectProven && dependency.externalResourceId === undefined)) return dependency;
    changed = true;
    const { externalResourceId: _unprovenId, ...rest } = dependency;
    return (projectProven ? rest : { ...rest, resolution: 'unread' as const }) as D;
  });
  return changed ? readable : dependencies;
}

/**
 * The summary kept with an adopted service (`managed_resources.adoption`), as an account with these
 * hidden projects may read it. Summaries stored by earlier versions can hold the id of a dependency
 * in another project; every place that returns a summary passes it through here.
 */
export async function adoptionSummaryForReader<S extends { dependencies?: readonly AdoptionDependency[] } | null | undefined>(
  db: Pool | PoolClient, organizationId: string, hidden: readonly string[], summary: S,
): Promise<S> {
  if (!summary?.dependencies?.length) return summary;
  const readable = await dependenciesForReader(db, organizationId, hidden, summary.dependencies);
  return readable === summary.dependencies ? summary : { ...summary, dependencies: readable };
}

export function resourceAdoption(pool: Pool, boss: PgBoss, actor: ActorContext,
  systemConfig?: SystemResourceConfig) {
  const org = actor.organizationId;
  const hidden = hiddenTargetsOf(actor);
  // Recorded state buckets come from the database; an explicit config (tests) is used as given.
  const loadSystemConfig = async (db: PoolClient) => systemConfig ?? await systemResourceConfig(db, { hiddenCloudTargetIds: hidden });
  /**
   * A change as the calling account may read it. A preview lists what the service refers to (a
   * secret, a database), and such a dependency can be in another stored project. When the calling
   * account cannot reach that project, the dependency reads exactly like one Soldeck does not
   * know and Google was not asked about: its name as Cloud Run gives it, no id, "unread".
   * (The worker stores an id only for a resource in the project of the change itself; this also
   * covers previews stored before that rule and what Google answered to another account.)
   */
  async function forReader<T extends OwnershipChange>(db: Pool | PoolClient, change: T): Promise<T> {
    const dependencies = change.preview?.dependencies;
    if (!change.preview || !dependencies?.length) return change;
    const readable = await dependenciesForReader(db, org, hidden, dependencies);
    return readable === dependencies ? change : { ...change, preview: { ...change.preview, dependencies: readable } };
  }

  async function preview(action: OwnershipAction, id: string, requestId: string, environmentId?: string,
    claimInput?: { confirmationName: string }, confirmOverrides?: ReadonlySet<string>) {
    validateId(id);
    if (typeof requestId !== 'string' || requestId.trim() !== requestId || !requestId || requestId.length > 200 ||
        (action === 'adopt' && (typeof environmentId !== 'string' || !isUuid(environmentId)))) {
      throw new OwnershipRequestError('Provide a request ID and a valid target Environment for adoption.', 400);
    }
    if (claimInput && (typeof claimInput.confirmationName !== 'string' || !claimInput.confirmationName)) {
      throw new OwnershipRequestError(CLAIM_NAME_MISMATCH_REFUSAL, 400);
    }
    const digest = createHash('sha256').update(JSON.stringify(claimInput
      ? [action, id, environmentId, 'claim', claimInput.confirmationName] : [action, id, environmentId])).digest('hex');
    await expire(pool, org);
    // Set once the resource is read, so a refused claim can be recorded with what was claimed.
    const claimState: { subject: {
      cloudTargetId: string; name: string; type: string; region: string; labelEnvironmentId: string | null;
      labelInstallId: string | null; soldeckInstall: string | null;
    } | null } = { subject: null };
    try {
    return await ownershipTransaction(pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [JSON.stringify(['ownership-request', org, actor.actor, requestId])]);
      const { rows: [previous] } = await client.query<OwnershipChange & { requestDigest: string }>(
        `SELECT ${ownershipColumns}, request_digest AS "requestDigest" FROM resource_ownership_changes
          WHERE organization_id = $1 AND actor = $2 AND request_id = $3`, [org, actor.actor, requestId]);
      if (previous) {
        if (hidden.includes(previous.cloudTargetId)) throw new OwnershipRequestError('Resource not found.', 404);
        const { requestDigest, ...change } = previous;
        if (requestDigest !== digest) throw new OwnershipRequestError('This request ID was used for different input.', 409);
        return forReader(client, change);
      }

      type Subject = { type: string; name: string; region: string; target: string; environmentId?: string;
        projectId?: string; labels?: Record<string, unknown> | null; soldeckInstall?: string | null };
      const { rows: [subject] } = action === 'adopt'
        ? await client.query<Subject>(
          `SELECT er.resource_type AS type, er.native_name AS name, er.region, er.cloud_target_id AS target,
             ct.project_id AS "projectId", er.metadata->'labels' AS labels, er.metadata->>'soldeckInstall' AS "soldeckInstall"
           FROM external_resources er JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (er.organization_id, er.cloud_target_id)
           WHERE er.organization_id = $1 AND er.id = $2 AND NOT (er.cloud_target_id = ANY($3::uuid[]))`, [org, id, hidden])
        : await client.query<Subject>(
          `SELECT mr.resource_type AS type, mr.name, mr.adoption #>> '{identity,region}' AS region,
             e.cloud_target_id AS target, mr.environment_id AS "environmentId"
           FROM managed_resources mr JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
           WHERE mr.organization_id = $1 AND mr.id = $2 AND mr.released_at IS NULL AND NOT (e.cloud_target_id = ANY($3::uuid[]))`,
          [org, id, hidden]);
      if (!subject) throw new OwnershipRequestError('Resource not found.', 404);
      let claim: ResourceClaimRecord | null = null;
      if (claimInput) {
        claimState.subject = { cloudTargetId: subject.target, name: subject.name, type: subject.type, region: subject.region,
          labelEnvironmentId: labelValue(subject.labels, SOLDECK_ENV_LABEL_KEY),
          labelInstallId: labelValue(subject.labels, SOLDECK_INSTALL_LABEL_KEY), soldeckInstall: subject.soldeckInstall ?? null };
        if (!isClaimableSubject(subject)) throw new OwnershipRequestError(CLAIM_NOT_ORPHAN_REFUSAL, 409);
        if (!(CLAIMABLE_RESOURCE_TYPES as readonly string[]).includes(subject.type) || !subject.region) {
          throw new OwnershipRequestError(CLAIM_UNSUPPORTED_TYPE_REFUSAL, 409);
        }
        if (claimInput.confirmationName !== subject.name) throw new OwnershipRequestError(CLAIM_NAME_MISMATCH_REFUSAL, 400);
        const labelEnvironmentId = labelValue(subject.labels, SOLDECK_ENV_LABEL_KEY);
        if (!labelEnvironmentId) throw new OwnershipRequestError(CLAIM_NO_ENV_LABEL_REFUSAL, 409);
        claim = {
          claimedBy: actor.actor, claimedAt: new Date().toISOString(), confirmationVerified: true,
          resourceType: subject.type, resourceName: subject.name, region: subject.region,
          targetEnvironmentId: environmentId!, targetEnvironmentName: '',
          labelEnvironmentId, labelInstallId: labelValue(subject.labels, SOLDECK_INSTALL_LABEL_KEY),
          owner: subject.soldeckInstall === UNRECORDED_ENVIRONMENT_METADATA_VALUE ? 'this_install_unrecorded' : 'other_install',
        };
      }
      const systemWarning = action === 'adopt'
        ? systemResourceAdoptionWarning(subject, subject.projectId ?? '', await loadSystemConfig(client), claim) : null;
      if (subject.type !== 'service' || !subject.region) throw new OwnershipRequestError('This resource does not support the requested ownership change.', 409);
      const selectedEnvironment = environmentId ?? subject.environmentId!;
      const initialEnvironment = await readOwnershipEnvironment(client, org, selectedEnvironment, false, hidden);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`service-ownership/${initialEnvironment.project}/${subject.region}/${subject.name}`]);
      const environment = await readOwnershipEnvironment(client, org, selectedEnvironment, true, hidden);
      // Accepted warnings are kept with the change, so confirming it does not ask again.
      const copied = await copiedDatabaseCheck(client, org, [environment.id]);
      const acceptedOverrides = requireOverrides(confirmOverrides, [systemWarning, copied.warning]).map(warning => warning.code);
      if (copied.warning) await copied.allow();
      if (environment.project !== initialEnvironment.project || environment.disconnected || environment.target !== subject.target || environment.region !== subject.region) {
        throw new OwnershipRequestError('Choose an active Environment on the matching project and region.', 409);
      }

      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`github-deploy/${environment.project}/${subject.region}/${subject.name}`]);
      await client.query(`UPDATE resource_ownership_changes SET status = 'expired', completed_at = clock_timestamp()
        WHERE project_id = $1 AND region = $2 AND native_name = $3 AND status = 'awaiting_confirmation'
          AND expires_at <= clock_timestamp()`, [environment.project, subject.region, subject.name]);
      const busy = await client.query(`
        SELECT 1 FROM structural_changes WHERE organization_id = $1 AND environment_id = $2
          AND status IN ('planning', 'awaiting_confirmation', 'applying', 'recovery_required')
        UNION ALL SELECT 1 FROM environment_teardowns WHERE organization_id = $1 AND environment_id = $2
          AND status IN ('planning', 'awaiting_confirmation', 'destroying', 'auditing', 'recovery_required')
        UNION ALL SELECT 1 FROM deployments WHERE organization_id = $1 AND environment_id = $2
          AND status IN ('queued', 'building', 'migrating', 'rolling_out')
        UNION ALL SELECT 1 FROM operations WHERE organization_id = $1 AND environment_id = $2
          AND status IN ('awaiting_confirmation', 'queued', 'running')
        UNION ALL SELECT 1 FROM operations WHERE resource_name = $5
          AND parameters->>'projectId' = $3 AND parameters->>'region' = $4
          AND operation_type LIKE 'service_%' AND status IN ('awaiting_confirmation', 'queued', 'running')
        UNION ALL ${activeStateMoveSql('$1', '= $2')}
        LIMIT 1`, [org, environment.id, environment.project, subject.region, subject.name]);
      if (busy.rowCount) throw new OwnershipRequestError('The Environment has an active change or operation.', 409);

      if (action === 'release') {
        const present = await client.query(`SELECT 1 FROM managed_resources
          WHERE organization_id = $1 AND environment_id = $2 AND id = $3 AND adoption IS NOT NULL AND released_at IS NULL
            AND adoption #>> '{identity,projectId}' = $4 AND adoption #>> '{identity,region}' = $5
            AND adoption #>> '{identity,nativeName}' = $6`,
        [org, environment.id, id, environment.project, subject.region, subject.name]);
        if (!present.rowCount) throw new OwnershipRequestError('The adopted resource is no longer available.', 409);
      }
      let managedId = id;
      if (action === 'adopt') {
        const { rows: collisions } = await client.query<{ id: string; reusable: boolean }>(
          `SELECT mr.id, (mr.organization_id = $4 AND mr.environment_id = $5
             AND mr.released_at IS NOT NULL AND mr.adoption IS NOT NULL
             AND mr.adoption #>> '{identity,projectId}' = $1 AND mr.adoption #>> '{identity,region}' = $2
             AND mr.adoption #>> '{identity,nativeName}' = $3) AS reusable
           FROM managed_resources mr
           JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
           JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
           WHERE mr.resource_type = 'service' AND mr.name = $3
             AND ((mr.organization_id = $4 AND mr.environment_id = $5)
               OR (ct.project_id = $1 AND ct.default_region = $2 AND mr.released_at IS NULL
                 AND (mr.adoption IS NOT NULL OR mr.applied_spec IS NOT NULL OR mr.status <> 'healthy')))`,
          [environment.project, subject.region, subject.name, org, environment.id]);
        if (collisions.some(collision => !collision.reusable)) throw new OwnershipRequestError('This service already has a managed resource.', 409);
        managedId = collisions[0]?.id ?? randomUUID();
      }

      if (claim) claim.targetEnvironmentName = environment.name;
      const { rows: [change] } = await client.query<OwnershipChange>(
        `INSERT INTO resource_ownership_changes (organization_id, environment_id, cloud_target_id, actor, request_id,
          request_digest, action, status, project_id, region, native_name, managed_resource_id, external_resource_id,
          execution_metadata)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'planning',$8,$9,$10,$11,$12,$13) RETURNING ${ownershipColumns}`,
        [org, environment.id, environment.target, actor.actor, requestId, digest, action, environment.project,
          subject.region, subject.name, managedId, action === 'adopt' ? id : null,
          claim || acceptedOverrides.length ? { ...(claim ? { claim } : {}), ...(acceptedOverrides.length ? { acceptedOverrides } : {}) } : null]);
      if (claim) {
        await recordClaimAudit(client, { organizationId: org, cloudTargetId: environment.target, environmentId: environment.id,
          actor: actor.actor, step: 'requested', outcome: 'requested',
          details: { ...claim, ownershipChangeId: change.id, externalResourceId: id } });
      }
      await enqueue(client, boss, change, 'plan');
      return change;
    });
    } catch (error) {
      // A claim refused here is recorded too (the refusal reason, not the request body).
      if (claimInput && claimState.subject && (error instanceof OwnershipRequestError || isInstallConflictError(error))) {
        const { cloudTargetId, ...subjectDetails } = claimState.subject;
        await recordClaimAudit(pool, { organizationId: org, cloudTargetId,
          environmentId: environmentId && isUuid(environmentId) ? environmentId : null, actor: actor.actor,
          step: 'refused', outcome: 'refused',
          details: { ...subjectDetails, externalResourceId: id, targetEnvironmentId: environmentId, reason: (error as Error).message } })
          .catch(() => {});
      }
      throw error;
    }
  }

  return {
    adopt: (id: string, requestId: string, environmentId: string, confirmOverrides?: ReadonlySet<string>) =>
      preview('adopt', id, requestId, environmentId, undefined, confirmOverrides),
    /**
     * "This is mine": adopt an orphaned resource that discovery keeps read-only as a
     * Soldeck install's, overriding adoption's foreign-install refusal with a recorded claim. The
     * worker checks for a live install marker before planning and again before importing.
     */
    claim: (id: string, requestId: string, environmentId: string, confirmationName: string, confirmOverrides?: ReadonlySet<string>) =>
      preview('adopt', id, requestId, environmentId, { confirmationName }, confirmOverrides),
    release: (id: string, requestId: string, confirmOverrides?: ReadonlySet<string>) =>
      preview('release', id, requestId, undefined, undefined, confirmOverrides),
    async read(id: string) {
      validateId(id);
      const { rows: [change] } = await pool.query<OwnershipChange>(
        `SELECT ${ownershipReadColumns} FROM resource_ownership_changes
         WHERE organization_id = $1 AND id = $2 AND NOT (cloud_target_id = ANY($3::uuid[]))`, [org, id, hidden]);
      if (!change) throw new OwnershipRequestError('Ownership change not found.', 404);
      return forReader(pool, change);
    },
    async list(environmentId: string) {
      validateId(environmentId);
      return ownershipTransaction(pool, async client => {
        await readOwnershipEnvironment(client, org, environmentId, false, hidden);
        const { rows } = await client.query<OwnershipChange>(
          `SELECT ${ownershipReadColumns} FROM resource_ownership_changes
           WHERE organization_id = $1 AND environment_id = $2 AND NOT (cloud_target_id = ANY($3::uuid[]))
           ORDER BY created_at DESC, id`, [org, environmentId, hidden]);
        return Promise.all(rows.map(row => forReader(client, row)));
      });
    },
    async transition(id: string, command: 'confirm' | 'cancel' | 'reconcile', input?: ConfirmOwnershipChange) {
      validateId(id);
      await expire(pool, org);
      return ownershipTransaction(pool, async client => {
        const { rows: [current] } = await client.query<OwnershipChange & {
          checkpoint: { environmentName?: string; protectionTier?: string; claim?: ResourceClaimRecord; acceptedOverrides?: string[] } | null;
        }>(
          `SELECT ${ownershipColumns}, execution_metadata AS checkpoint FROM resource_ownership_changes
           WHERE organization_id = $1 AND id = $2 AND NOT (cloud_target_id = ANY($3::uuid[])) FOR UPDATE`, [org, id, hidden]);
        if (!current) throw new OwnershipRequestError('Ownership change not found.', 404);
        let status: OwnershipChange['status'];
        if (command === 'confirm') {
          if (current.status !== 'awaiting_confirmation' || !current.environmentId || !current.preview?.canConfirm || !current.expiresAt ||
              new Date(current.expiresAt).getTime() <= Date.now()) {
            throw new OwnershipRequestError('This preview cannot be confirmed.', 409);
          }
          if (input?.previewDigest !== current.previewDigest) throw new OwnershipRequestError('The preview digest does not match.', 409);
          if (current.action === 'adopt' && current.externalResourceId) {
            const { rows: [external] } = await client.query<{
              type: string; name: string; labels: Record<string, unknown> | null; soldeckInstall: string | null;
            }>(
              `SELECT resource_type AS type, native_name AS name, metadata->'labels' AS labels,
                 metadata->>'soldeckInstall' AS "soldeckInstall"
               FROM external_resources WHERE organization_id = $1 AND id = $2`, [org, current.externalResourceId]);
            const claim = current.checkpoint?.claim ?? null;
            // The warnings accepted when the preview was requested still cover it; a new one is asked.
            const copied = await copiedDatabaseCheck(client, org, [current.environmentId]);
            const accepted = new Set([...(current.checkpoint?.acceptedOverrides ?? []), ...(input?.confirmOverrides ?? [])]);
            const newlyAccepted = requireOverrides(accepted, [systemResourceAdoptionWarning(
              external ?? { type: 'service', name: current.identity.nativeName },
              current.identity.projectId, await loadSystemConfig(client), claim), copied.warning])
              .map(warning => warning.code).filter(code => !current.checkpoint?.acceptedOverrides?.includes(code));
            if (newlyAccepted.length) {
              // Recorded on the change (migration 051) so the worker honours them; the preview stays as reviewed.
              await client.query(`UPDATE resource_ownership_changes
                SET confirmed_overrides = ARRAY(SELECT DISTINCT unnest(confirmed_overrides || $3::text[]) ORDER BY 1)
                WHERE organization_id = $1 AND id = $2`, [org, id, newlyAccepted]);
            }
          }
          const environment = await readOwnershipEnvironment(client, org, current.environmentId, false, hidden);
          if (environment.disconnected || environment.target !== current.cloudTargetId ||
              environment.project !== current.identity.projectId || environment.region !== current.identity.region) {
            throw new OwnershipRequestError('The project changed. Request a new preview.', 409);
          }
          if (environment.tier === 'protected') {
            if (input?.confirmationText !== environment.name) throw new OwnershipRequestError('Enter the exact Environment name.', 400);
          }
          if (current.checkpoint?.environmentName !== environment.name || current.checkpoint.protectionTier !== environment.tier) {
            throw new OwnershipRequestError('The Environment changed. Request a new preview.', 409);
          }
          status = 'executing';
        } else if (command === 'cancel') {
          if (current.status !== 'planning' && current.status !== 'awaiting_confirmation') {
            throw new OwnershipRequestError('This ownership change can no longer be cancelled.', 409);
          }
          status = 'cancelled';
        } else {
          if (current.status !== 'recovery_required') throw new OwnershipRequestError('This change does not require recovery.', 409);
          status = 'executing';
        }
        const { rows: [change] } = await client.query<OwnershipChange>(`
          UPDATE resource_ownership_changes SET status = $3, completed_at =
            CASE WHEN $3 = 'cancelled' THEN clock_timestamp() ELSE NULL END
          WHERE organization_id = $1 AND id = $2 RETURNING ${ownershipColumns}`, [org, id, status]);
        if (command !== 'cancel') await enqueue(client, boss, change, command === 'confirm' ? 'execute' : 'reconcile');
        return forReader(client, change);
      });
    },
  };
}

