import type { PgBoss } from 'pg-boss';
import type { Pool, PoolClient } from 'pg';
import type { ActorContext } from '../../core/src/actor';
import { isUuid } from '../../core/src/applications';
import { environmentStatePrefix } from '../../core/src/audit-teardown';
import { shortInstallId } from '../../core/src/install-identity';
import { environmentRecordsKey, type EnvironmentRecords } from '../../core/src/project-records';
import {
  firstChangeReviewNote, REBUILD_AUDIT_ACTIONS, REBUILD_COPY_CHANGED_REFUSAL, REBUILD_EXPLANATION, REBUILD_LABEL,
  REBUILD_ORGANIZATION_REFUSAL, rebuildRefusal, rebuiltName, unrequestedDeletes,
  type RebuildContext, type RebuildResult, type RecordsCopyListing, type RecordsCopyLiveness, type RecordsCopyStateCheck,
} from '../../core/src/records-rebuild';
import { environmentRecordsContentHash } from '../../core/src/project-records';
import { recordRecordsCopyAdopted } from './environment-records';
import type { StateBucketSource } from '../../core/src/state-location';
import { recordInstallConflict } from './install-identity';
import { hiddenTargetsOf, refuseHidden } from './project-reach';

/*
 * "Rebuild this environment here" (see packages/core/src/records-rebuild.ts): the database side.
 *
 * The web app queues two kinds of job, because only the worker can read Cloud Storage:
 * - `records-copy-list`: list the records copies in the project's records buckets;
 * - `environment-rebuild`: read one copy again (the generation the user saw) and rebuild it.
 * Each job's answer is its pg-boss output; nothing new is stored in Soldeck's own tables except
 * the rebuilt rows and the Activity entries. No migration.
 *
 * A rebuild is one transaction: the application (reused when this database has the same id), the
 * environment with its original id and the writing install as its origin, every resource row
 * with its original id, spec and applied spec, and the deployment sources. All or nothing.
 */

/** pg-boss, for the worker (which has no direct dependency on it). */
export type RecordsBoss = PgBoss;

export const RECORDS_COPY_LIST_QUEUE = 'records-copy-list';
export const ENVIRONMENT_REBUILD_QUEUE = 'environment-rebuild';
/** How long a job's answer is kept for the page to read. */
const JOB_KEEP_SECONDS = 60 * 60;

type Queryable = Pool | PoolClient;

export class RecordsRebuildRequestError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 = 409, readonly code = 'records_rebuild_refused') {
    super(message);
    this.name = 'RecordsRebuildRequestError';
  }
}

/** Refused by the rules (one plain sentence); recorded in Activity as refused. */
export class RebuildRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RebuildRefusedError';
  }
}

export interface RecordsCopyListJob {
  organizationId: string;
  cloudTargetId: string;
  actor: string;
}

export interface EnvironmentRebuildJob extends RecordsCopyListJob {
  bucket: string;
  key: string;
  generation: string;
  /** The user confirmed that the state changed after the copy was written (`REBUILD_STATE_CHANGED_CONFIRMATION`). */
  confirmStateChanged?: boolean;
}

export type RecordsJobOutput<T> = { status: 'succeeded'; result: T } | { status: 'refused' | 'failed'; message: string };

export type RecordsJobState<T> =
  | { status: 'running' }
  | RecordsJobOutput<T>;

export async function ensureRecordsRebuildQueues(boss: PgBoss): Promise<void> {
  await boss.createQueue(RECORDS_COPY_LIST_QUEUE);
  await boss.createQueue(ENVIRONMENT_REBUILD_QUEUE);
}

/* ------------------------------------------------------------------------------------------------
 * Audit
 * --------------------------------------------------------------------------------------------- */

export async function appendRebuildAudit(db: Queryable, entry: {
  organizationId: string; cloudTargetId: string; environmentId?: string | null; applicationId?: string | null; actor: string;
  step: keyof typeof REBUILD_AUDIT_ACTIONS; outcome: string; details: Record<string, unknown>;
}): Promise<void> {
  await db.query(`INSERT INTO audit_log (organization_id, cloud_target_id, application_id, environment_id, actor, action, outcome, details)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
  [entry.organizationId, entry.cloudTargetId, entry.applicationId ?? null, entry.environmentId ?? null, entry.actor,
    REBUILD_AUDIT_ACTIONS[entry.step], entry.outcome, JSON.stringify({ label: REBUILD_LABEL, ...entry.details })]);
}

/* ------------------------------------------------------------------------------------------------
 * The web app's side: queue a job, read its answer
 * --------------------------------------------------------------------------------------------- */

const RECORDS_KEY = /^soldeck\/[a-z0-9_-]+\/[0-9a-f-]{36}\/records\.json$/;
const BUCKET = /^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/;

function parseRebuildBody(body: unknown): { bucket: string; key: string; generation: string; confirmStateChanged: boolean } {
  const value = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const bucket = typeof value.bucket === 'string' ? value.bucket.trim() : '';
  const key = typeof value.key === 'string' ? value.key.trim() : '';
  const generation = typeof value.generation === 'string' ? value.generation.trim() : '';
  if (!BUCKET.test(bucket) || !RECORDS_KEY.test(key) || !/^[0-9]{1,20}$/.test(generation)) {
    throw new RecordsRebuildRequestError('Choose a records copy from the list.', 400, 'invalid_request');
  }
  return { bucket, key, generation, confirmStateChanged: value.confirmStateChanged === true };
}

/** The project the request names, or the same 404 as for a project that does not exist (docs/adr/0006). */
async function visibleTarget(db: Queryable, actor: ActorContext, cloudTargetId: string) {
  const missing = () => new RecordsRebuildRequestError('Project not found.', 404, 'not_found');
  if (!isUuid(cloudTargetId)) throw missing();
  await refuseHidden(db, actor, cloudTargetId, missing);
  if (hiddenTargetsOf(actor).includes(cloudTargetId.toLowerCase())) throw missing();
  const { rows: [target] } = await db.query<{ id: string; projectId: string; disconnected: boolean }>(`SELECT id,
      project_id AS "projectId", disconnected_at IS NOT NULL AS disconnected
    FROM cloud_targets WHERE organization_id = $1 AND id = $2`, [actor.organizationId, cloudTargetId]);
  if (!target) throw missing();
  return target;
}

/** What the web app offers: read the list, rebuild one copy, and read a job's answer. */
export function recordsRebuild(pool: Pool, boss: PgBoss, actor: ActorContext) {
  async function send(queue: string, data: RecordsCopyListJob | EnvironmentRebuildJob): Promise<string> {
    // The web app may start before the worker has created the queues.
    await ensureRecordsRebuildQueues(boss);
    const id = await boss.send(queue, data, { retryLimit: 0, expireInSeconds: 15 * 60, deleteAfterSeconds: JOB_KEEP_SECONDS });
    if (!id) throw new Error('The request could not be queued.');
    return id;
  }

  return {
    /** "Read records bucket": queues the read; the page asks for the answer with `readJob`. */
    async requestList(cloudTargetId: string): Promise<{ jobId: string }> {
      const target = await visibleTarget(pool, actor, cloudTargetId);
      if (target.disconnected) throw new RecordsRebuildRequestError('Reconnect this project before reading its records bucket.');
      return { jobId: await send(RECORDS_COPY_LIST_QUEUE, { organizationId: actor.organizationId, cloudTargetId: target.id, actor: actor.actor }) };
    },

    /** "Rebuild this environment here": records the request in Activity and queues it. */
    async requestRebuild(cloudTargetId: string, body: unknown): Promise<{ jobId: string }> {
      const choice = parseRebuildBody(body);
      const target = await visibleTarget(pool, actor, cloudTargetId);
      if (target.disconnected) throw new RecordsRebuildRequestError('Reconnect this project before rebuilding an environment in it.');
      const environmentId = choice.key.split('/')[2];
      const jobId = await send(ENVIRONMENT_REBUILD_QUEUE, {
        organizationId: actor.organizationId, cloudTargetId: target.id, actor: actor.actor, ...choice,
      });
      await appendRebuildAudit(pool, {
        organizationId: actor.organizationId, cloudTargetId: target.id, actor: actor.actor, step: 'requested', outcome: 'requested',
        details: { bucket: choice.bucket, key: choice.key, generation: choice.generation, recordsEnvironmentId: environmentId, jobId,
          ...(choice.confirmStateChanged ? { confirmedStateChanged: true } : {}) },
      });
      return { jobId };
    },

    /** The answer of a job this project queued; `running` until the worker finishes. */
    async readJob<T = RecordsCopyListing | RebuildResult>(cloudTargetId: string, kind: 'list' | 'rebuild', jobId: string): Promise<RecordsJobState<T>> {
      const target = await visibleTarget(pool, actor, cloudTargetId);
      const missing = () => new RecordsRebuildRequestError('That request was not found. Start it again.', 404, 'not_found');
      if (!isUuid(jobId)) throw missing();
      const job = await boss.getJobById<RecordsCopyListJob>(kind === 'list' ? RECORDS_COPY_LIST_QUEUE : ENVIRONMENT_REBUILD_QUEUE, jobId);
      if (!job || job.data?.cloudTargetId?.toLowerCase() !== target.id.toLowerCase() || job.data.organizationId !== actor.organizationId) {
        throw missing();
      }
      if (job.state === 'completed') {
        const output = job.output as RecordsJobOutput<T> | null;
        if (output && typeof output === 'object' && 'status' in output) return output;
        return { status: 'failed', message: 'The worker finished without an answer. Try again.' };
      }
      if (job.state === 'failed' || job.state === 'cancelled') {
        return { status: 'failed', message: 'The worker could not finish this request. Try again.' };
      }
      return { status: 'running' };
    },
  };
}

/* ------------------------------------------------------------------------------------------------
 * The worker's side
 * --------------------------------------------------------------------------------------------- */

export interface RecordsTarget {
  organizationId: string;
  id: string;
  projectId: string;
  defaultRegion: string;
  disconnected: boolean;
  stateBucket: string | null;
  stateBucketSource: StateBucketSource | null;
}

export async function findRecordsTarget(db: Queryable, organizationId: string, cloudTargetId: string, lock = ''): Promise<RecordsTarget | null> {
  if (!isUuid(cloudTargetId)) return null;
  const { rows: [row] } = await db.query<RecordsTarget>(`SELECT organization_id AS "organizationId", id, project_id AS "projectId",
      default_region AS "defaultRegion", disconnected_at IS NOT NULL AS disconnected,
      state_bucket AS "stateBucket", state_bucket_source AS "stateBucketSource"
    FROM cloud_targets WHERE organization_id = $1 AND id = $2 ${lock}`, [organizationId, cloudTargetId]);
  return row ?? null;
}

/** Which of these environment ids this database has, in any organisation (lowercased). */
export async function existingEnvironmentIds(db: Queryable, ids: readonly string[]): Promise<Set<string>> {
  const valid = [...new Set(ids.filter(isUuid).map(id => id.toLowerCase()))];
  if (!valid.length) return new Set();
  const { rows } = await db.query<{ id: string }>('SELECT id::text AS id FROM environments WHERE id = ANY($1::uuid[])', [valid]);
  return new Set(rows.map(row => row.id));
}

/**
 * What a sync saw of resources in this project labelled with this environment and this install
 * (another install's resources stay in the External list, labels included): whether there are any,
 * and the newest time Google created one (Secret Manager `createTime`, Cloud Storage `timeCreated`).
 * Only the creation time can say that install ran recently; a label says only that the resource exists.
 */
export async function labelledResources(
  db: Queryable, organizationId: string, cloudTargetId: string, environmentId: string, installId: string,
): Promise<{ seen: boolean; createdAt: string | null }> {
  const { rows } = await db.query<{ created: string | null }>(`SELECT COALESCE(metadata->>'createTime', metadata->>'timeCreated') AS created
    FROM external_resources
    WHERE organization_id = $1 AND cloud_target_id = $2
      AND lower(metadata #>> '{labels,soldeck-env}') = $3 AND lower(metadata #>> '{labels,soldeck-install}') = $4`,
  [organizationId, cloudTargetId, environmentId.toLowerCase(), installId.toLowerCase()]);
  const times = rows.map(row => (row.created ? Date.parse(row.created) : Number.NaN)).filter(Number.isFinite);
  return { seen: rows.length > 0, createdAt: times.length ? new Date(Math.max(...times)).toISOString() : null };
}

/** What `rebuildRefusal` needs, from this database. */
export async function rebuildContext(
  db: Queryable, organizationId: string, target: RecordsTarget, records: EnvironmentRecords, foundBucket: string,
): Promise<RebuildContext> {
  const environmentExists = (await existingEnvironmentIds(db, [records.environment.id])).size > 0;
  const { rows: applications } = await db.query<{ organizationId: string }>(
    'SELECT organization_id::text AS "organizationId" FROM applications WHERE id = $1::uuid', [records.application.id]);
  const sameOrganization = applications.find(row => row.organizationId.toLowerCase() === organizationId.toLowerCase());
  return {
    organizationId,
    project: { projectId: target.projectId, defaultRegion: target.defaultRegion, disconnected: target.disconnected, stateBucket: target.stateBucket },
    environmentExists,
    applicationOrganizationId: sameOrganization?.organizationId ?? applications[0]?.organizationId ?? null,
    foundBucket,
  };
}

export interface RebuildInput {
  organizationId: string;
  cloudTargetId: string;
  actor: string;
  records: EnvironmentRecords;
  source: { bucket: string; key: string; generation: string };
  live: RecordsCopyLiveness;
  /** This install's `SOLDECK_STATE_BUCKET`, when set: a copy found there records the project's location as `legacy`. */
  legacyBucket?: string | null;
  /** What the state next to the copy said (recorded in Activity). */
  state?: RecordsCopyStateCheck;
}

async function nameTaken(client: PoolClient, sql: string, params: unknown[]): Promise<boolean> {
  return Boolean((await client.query(sql, params)).rowCount);
}

/**
 * Rebuilds one environment from its records copy, in one transaction. Throws `RebuildRefusedError`
 * (recorded in Activity as refused) when a rule says no. Changes nothing in Google Cloud.
 */
export async function rebuildEnvironmentFromRecords(pool: Pool, input: RebuildInput): Promise<RebuildResult> {
  const { records, organizationId } = input;
  const environmentId = records.environment.id;
  const audit = { organizationId, cloudTargetId: input.cloudTargetId, actor: input.actor };
  const baseDetails = {
    bucket: input.source.bucket, key: input.source.key, generation: input.source.generation,
    recordsEnvironmentId: environmentId, recordsApplicationId: records.application.id,
    environmentName: records.environment.name, writtenBy: records.installId, writtenAt: records.writtenAt,
    formatVersion: records.formatVersion, schemaVersion: records.schemaVersion,
  };
  const refuse = async (message: string): Promise<never> => {
    await appendRebuildAudit(pool, { ...audit, step: 'refused', outcome: 'refused', details: { ...baseDetails, reason: message } });
    throw new RebuildRefusedError(message);
  };
  if (input.source.key !== environmentRecordsKey({ organizationId: records.organizationId, environmentId })) {
    return refuse(REBUILD_COPY_CHANGED_REFUSAL);
  }
  const client = await pool.connect();
  let result: RebuildResult;
  try {
    await client.query('BEGIN');
    // A change holding the project row must not keep this waiting for long.
    await client.query("SET LOCAL lock_timeout = '10s'");
    // Same lock as creating an environment in the project: names are checked and taken one at a time.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      [`soldeck:project-environments:${organizationId}:${input.cloudTargetId}`]);
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`soldeck:environment-rebuild:${environmentId}`]);
    const target = await findRecordsTarget(client, organizationId, input.cloudTargetId, 'FOR SHARE');
    if (!target) throw new RebuildRefusedError('Project not found.');
    const refusal = rebuildRefusal(records, await rebuildContext(client, organizationId, target, records, input.source.bucket));
    if (refusal) throw new RebuildRefusedError(refusal);
    // The state prefix the environment will use here is the one the records were written under.
    // (It always is once the organisations match; checked again because a different prefix would point at other state.)
    if (environmentStatePrefix({ organizationId, environmentId }) !== records.environment.state.prefix) {
      throw new RebuildRefusedError(REBUILD_ORGANIZATION_REFUSAL);
    }
    const notes: string[] = [];

    // The application: reused when this database has it, created with its original id otherwise.
    const { rows: [existingApplication] } = await client.query<{ name: string }>(
      'SELECT name FROM applications WHERE organization_id = $1 AND id = $2 FOR SHARE', [organizationId, records.application.id]);
    let applicationName = existingApplication?.name ?? records.application.name;
    if (!existingApplication) {
      if (await nameTaken(client, 'SELECT 1 FROM applications WHERE organization_id = $1 AND name = $2', [organizationId, applicationName])) {
        applicationName = rebuiltName(records.application.name, records.installId);
        notes.push(`An application named "${records.application.name}" already exists here, so it was rebuilt as "${applicationName}". You can rename it.`);
      }
      await client.query('INSERT INTO applications (organization_id, id, name) VALUES ($1, $2, $3)',
        [organizationId, records.application.id, applicationName]);
    }

    // The environment, with its original id and the writing install as its origin.
    let environmentName = records.environment.name;
    const envNameTaken = () => nameTaken(client, `SELECT 1 FROM environments WHERE organization_id = $1
      AND (cloud_target_id = $2 OR application_id = $3) AND name = $4`,
    [organizationId, target.id, records.application.id, environmentName]);
    if (await envNameTaken()) {
      environmentName = rebuiltName(records.environment.name, records.installId);
      if (await envNameTaken()) throw new RebuildRefusedError(`An environment named "${environmentName}" already exists here. Rename it, then rebuild.`);
      notes.push(`An environment named "${records.environment.name}" already exists here, so it was rebuilt as "${environmentName}". You can rename it.`);
    }
    const { settings } = records.environment;
    await client.query(`INSERT INTO environments (organization_id, id, application_id, cloud_target_id, name, protection_tier,
        install_id, review_changes, image_keep_count, image_keep_days, image_cleanup_dry_run)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [organizationId, environmentId, records.application.id, target.id, environmentName, records.environment.protectionTier,
      records.installId, settings.reviewChanges, settings.imageKeepCount, settings.imageKeepDays, settings.imageCleanupDryRun]);

    // Databases added from Google Cloud: the specs name them by the writing database's row ids. Each
    // is mapped by its identity (project, region, instance name) to this database's row; one this
    // database has not found in Google Cloud yet is left out, with a note (choose it again later).
    const externalIdMap = new Map<string, string>();
    const externalMissing: string[] = [];
    for (const database of records.externalDatabases ?? []) {
      const { rows: [row] } = await client.query<{ id: string }>(`SELECT er.id::text AS id FROM external_resources er
        JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (er.organization_id, er.cloud_target_id)
        WHERE er.organization_id = $1 AND ct.project_id = $2 AND er.resource_type = 'database' AND er.native_name = $3
          AND er.region = $4 ORDER BY er.id LIMIT 1`, [organizationId, database.projectId, database.instanceName, database.region]);
      if (row) externalIdMap.set(database.id.toLowerCase(), row.id);
      else externalMissing.push(`${database.instanceName} (${database.projectId}, ${database.region})`);
    }
    const mapExternal = (spec: Record<string, unknown> | null) => {
      if (!spec || !Array.isArray(spec.externalDatabaseIds)) return spec;
      const ids = (spec.externalDatabaseIds as unknown[]).flatMap(id => {
        const mapped = typeof id === 'string' ? externalIdMap.get(id.toLowerCase()) : undefined;
        return mapped ? [mapped] : [];
      });
      return { ...spec, externalDatabaseIds: ids };
    };
    const namesUnknownExternal = records.resources.some(resource => [resource.spec, resource.appliedSpec].some(spec =>
      Array.isArray(spec?.externalDatabaseIds) && (spec.externalDatabaseIds as unknown[]).some(id =>
        typeof id !== 'string' || !externalIdMap.has(id.toLowerCase()))));
    if (externalMissing.length || namesUnknownExternal) {
      notes.push(`Some services or jobs connect to databases added from Google Cloud that this install has not found${
        externalMissing.length ? ` (${externalMissing.join(', ')})` : ''}. ` +
        'They were left out of those services and jobs. Sync the project, then choose those databases again on them.');
    }

    // Every resource, with its original id, spec and applied spec.
    let deploymentSourceCount = 0;
    let githubDropped = 0;
    for (const resource of records.resources) {
      await client.query(`INSERT INTO managed_resources (organization_id, environment_id, id, resource_type, name, compute_driver,
          spec, applied_spec, status, adoption)
        VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10::jsonb)`,
      [organizationId, environmentId, resource.id, resource.type, resource.name, resource.computeDriver,
        JSON.stringify(mapExternal(resource.spec)), resource.appliedSpec ? JSON.stringify(mapExternal(resource.appliedSpec)) : null,
        resource.status, resource.adoption ? JSON.stringify(resource.adoption) : null]);
    }
    // A service whose automatic promotion was paused stays paused: its traffic does not move at its next change.
    const paused = records.resources.filter(resource => resource.type === 'service' && resource.trafficPaused);
    for (const resource of paused) {
      await client.query(`INSERT INTO service_traffic_controls
          (organization_id, project_id, region, native_name, auto_promote_paused, promotion_generation, paused_reason, paused_at)
        VALUES ($1, $2, $3, $4, true, 1, $5, clock_timestamp())
        ON CONFLICT (organization_id, project_id, region, native_name) DO UPDATE SET auto_promote_paused = true,
          promotion_generation = service_traffic_controls.promotion_generation + 1,
          paused_reason = COALESCE(EXCLUDED.paused_reason, service_traffic_controls.paused_reason),
          paused_at = COALESCE(service_traffic_controls.paused_at, EXCLUDED.paused_at), updated_at = clock_timestamp()`,
      [organizationId, resource.adoption?.identity.projectId ?? target.projectId, resource.adoption?.identity.region ?? target.defaultRegion,
        resource.adoption?.identity.nativeName ?? resource.name, resource.trafficPausedReason ?? 'rebuilt_paused']);
    }
    if (paused.length) {
      notes.push(`Automatic promotion stays paused for ${paused.map(resource => resource.name).join(', ')}, as it was: ` +
        'its traffic stays where it is when its settings change.');
    }
    for (const resource of records.resources) {
      const source = resource.deploymentSource;
      if (!source) continue;
      let config: Record<string, unknown> = { ...source };
      let installationId: string | null = null;
      let repositoryId: string | null = null;
      if (source.sourceType === 'git_cloud_build' && source.githubInstallationId && source.githubRepositoryId) {
        const known = await nameTaken(client, 'SELECT 1 FROM github_app_installations WHERE organization_id = $1 AND id = $2 FOR KEY SHARE',
          [organizationId, source.githubInstallationId]);
        if (known) {
          installationId = source.githubInstallationId;
          repositoryId = source.githubRepositoryId;
        } else {
          const { githubInstallationId: _installation, githubRepositoryId: _repository, ...rest } = config;
          config = rest;
          githubDropped += 1;
        }
      }
      if (typeof config.preDeployMigrationJobId === 'string' &&
          !records.resources.some(other => other.id === config.preDeployMigrationJobId && other.type === 'job')) {
        const { preDeployMigrationJobId: _job, ...rest } = config;
        config = rest;
      }
      // Never authorized for automatic deploys here: a protected environment asks again.
      await client.query(`INSERT INTO deployment_sources (organization_id, environment_id, managed_resource_id, config,
          protected_authorization, github_installation_id, github_repository_id)
        VALUES ($1, $2, $3, $4::jsonb, NULL, $5, $6)`,
      [organizationId, environmentId, resource.id, JSON.stringify(config), installationId, repositoryId]);
      deploymentSourceCount += 1;
    }
    if (githubDropped) {
      notes.push(`${githubDropped === 1 ? 'One deployment source uses' : `${githubDropped} deployment sources use`} a GitHub App installation this install has not connected. ` +
        'Connect the GitHub App in Settings, then choose the repository again on that service.');
    }

    // The project's records bucket: a project with none recorded yet takes the one the state is in.
    if (!target.stateBucket) {
      const source: StateBucketSource = input.legacyBucket && input.legacyBucket === input.source.bucket ? 'legacy' : 'project';
      await client.query(`UPDATE cloud_targets SET state_bucket = $3, state_bucket_source = $4, state_bucket_error = NULL,
          state_bucket_ensured_at = CASE WHEN $4 = 'project' THEN clock_timestamp() ELSE state_bucket_ensured_at END
        WHERE organization_id = $1 AND id = $2 AND state_bucket IS NULL`, [organizationId, target.id, input.source.bucket, source]);
      notes.push(`This project's records bucket is now recorded as gs://${input.source.bucket}, where this environment's state is.`);
    }

    // Recent signs that the other install runs: the take-over must ask for its id, as for a copied
    // database. Kept with Google's time of the sign, not the time of the rebuild, so the window ends
    // when it would have ended anyway.
    if (input.live.looksLive) {
      await recordInstallConflict(client, {
        organizationId, environmentId, kind: input.live.seenBy === 'resource_created' ? 'resource_label' : 'state_marker',
        otherInstallId: records.installId,
        evidence: { source: 'records_copy', seenBy: input.live.seenBy, bucket: input.source.bucket },
        seenRunningAt: input.live.lastSeenAt,
      });
    }

    // This database's records came from that object: its records writer may replace it from now on.
    await recordRecordsCopyAdopted(client, { organizationId, environmentId }, {
      bucket: input.source.bucket, generation: input.source.generation, contentHash: environmentRecordsContentHash(records),
    });

    result = {
      environmentId, environmentName, applicationId: records.application.id, applicationName,
      applicationReused: Boolean(existingApplication), resourceCount: records.resources.length, deploymentSourceCount,
      originInstallId: records.installId, notes, looksLive: input.live.looksLive,
    };
    await appendRebuildAudit(client, {
      ...audit, applicationId: records.application.id, environmentId, step: 'rebuilt', outcome: 'succeeded',
      details: {
        ...baseDetails, environmentName, applicationName, applicationReused: result.applicationReused,
        resourceCount: result.resourceCount, deploymentSourceCount, originInstallId: records.installId,
        originInstallShortId: shortInstallId(records.installId), looksLive: input.live.looksLive, notes,
        ...(input.state ? { state: { generation: input.state.generation, copyGeneration: input.state.copyGeneration,
          changedSinceCopy: input.state.changedSinceCopy } } : {}),
        explanation: REBUILD_EXPLANATION,
      },
    });
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error instanceof RebuildRefusedError) return refuse(error.message);
    const pg = error as { code?: unknown };
    if (pg?.code === '23505') {
      return refuse('Part of this environment is already in this install (a resource or service with the same id or name), so nothing was rebuilt.');
    }
    if (pg?.code === '55P03') return refuse('A change in this project is running. Rebuild again when it has finished.');
    throw error;
  } finally {
    client.release();
  }
  return result;
}

/* ------------------------------------------------------------------------------------------------
 * The first change after a rebuild
 * --------------------------------------------------------------------------------------------- */

/**
 * Whether the next change of this environment is its first since it was rebuilt from a records
 * copy (`rebuilt`), or since this database's records replaced a newer copy in the bucket
 * (`replaced`, install-identity.ts): no change succeeded since. Such a change waits for review
 * whatever the environment's settings say (managed-resources.ts), and its preview names every
 * delete it was not asked for (`firstChangeReviewNote`).
 */
export async function firstChangeAfterRecords(
  db: Queryable, organizationId: string, environmentId: string,
): Promise<'rebuilt' | 'replaced' | null> {
  const { rows: [row] } = await db.query<{ action: string }>(`SELECT a.action FROM audit_log a
    WHERE a.organization_id = $1 AND a.environment_id = $2
      AND ((a.action = $3 AND a.outcome = 'succeeded') OR a.action = 'records_copy_replaced')
      AND NOT EXISTS (SELECT 1 FROM structural_changes c WHERE c.organization_id = a.organization_id
        AND c.environment_id = a.environment_id AND c.status = 'succeeded' AND c.completed_at > a.occurred_at)
    ORDER BY a.occurred_at DESC, a.id DESC LIMIT 1`,
  [organizationId, environmentId, REBUILD_AUDIT_ACTIONS.rebuilt]);
  if (!row) return null;
  return row.action === 'records_copy_replaced' ? 'replaced' : 'rebuilt';
}

/** The note for the preview of such a change, or null when it is not one. */
export async function firstChangeAfterRecordsNote(
  db: Queryable, change: { organizationId: string; environmentId: string; resourceId: string; action: string }, planOutput: string,
): Promise<string | null> {
  const reason = await firstChangeAfterRecords(db, change.organizationId, change.environmentId);
  if (!reason) return null;
  let asked: string | null = null;
  if (change.action === 'destroy') {
    const { rows: [resource] } = await db.query<{ name: string }>(
      'SELECT name FROM managed_resources WHERE organization_id = $1 AND id = $2', [change.organizationId, change.resourceId]);
    asked = resource?.name ?? null;
  }
  return firstChangeReviewNote(reason, unrequestedDeletes(planOutput, asked));
}
