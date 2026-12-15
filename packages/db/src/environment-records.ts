import type { Pool, PoolClient } from 'pg';
import { installConflict, type InstallConflict, type InstallConflictKind } from '../../core/src/install-identity';
import { isUuid } from '../../core/src/applications';
import type { StateBucketSource } from '../../core/src/state-location';
import {
  environmentRecordsKey, noRecordsBucketMessage, type EnvironmentRecordsSource,
} from '../../core/src/project-records';
import { activeStateMoveSql } from './state-location';
import { getInstallIdentity, liveDatabaseFingerprint, type InstallIdentity } from './install-identity';

/*
 * The records copy of each environment (docs/adr/0016-records-copy-in-project.md): what the
 * worker's records writer reads from the database, and where it keeps how the last write went
 * (`environment_records_copies`, migration 060). The writer itself is
 * apps/worker/src/records-copy-writer.ts; the bytes are built in packages/core/src/project-records.ts.
 */

type Queryable = Pool | PoolClient;

/** Why the copy of an environment cannot be written now. Stored with the plain sentence the page shows. */
export type RecordsCopyProblemCode =
  /** Soldeck knows no records bucket in the project yet (no change has needed one). */
  | 'no_bucket'
  /** Fake cloud mode keeps no records bucket at all. Only shown (from `no_bucket`), never stored. */
  | 'fake_cloud'
  /** This database is a copy of another install's, or another install was seen working on it. */
  | 'install_conflict'
  /** The environment's state marker names another install. */
  | 'other_install_marker'
  /** The marker or an existing records object cannot be read as Soldeck's. */
  | 'unreadable'
  /** An existing records object was written by another install. */
  | 'other_install_records'
  /** Its resources were removed (teardown), and the copy with them. */
  | 'torn_down'
  /** Cloud Storage refused or failed (403, 404, 5xx, network). Retried. */
  | 'storage'
  /**
   * The copy in the bucket is this install's, but this database did not write that version (or
   * has no record of writing it): it is newer than this database, as after a restore. Never
   * overwritten until the user decides (`acceptBucketCopyAsReplaced`).
   */
  | 'copy_newer_than_database'
  /**
   * The marker or the copy names this install id with another database's instance id, written
   * since this database became this install: another running copy of this install. Nothing is
   * written until the other copy stops (`markOtherInstancesStopped`).
   */
  | 'another_running_copy';

export const RECORDS_COPY_BLOCKING_PROBLEMS: readonly RecordsCopyProblemCode[] = ['copy_newer_than_database', 'another_running_copy'];

export interface RecordsCopyProblem {
  code: RecordsCopyProblemCode;
  message: string;
  at: string;
  /** `copy_newer_than_database`: the generation, time written and writing database of the copy in the bucket. */
  bucketGeneration?: string;
  bucketWrittenAt?: string | null;
  bucketInstanceId?: string | null;
  /** `another_running_copy`: the other database's instance id, which object showed it, and when that object was written. */
  otherInstanceId?: string;
  object?: 'install.json' | 'records.json';
  seenAt?: string | null;
}

/** One environment the writer looks at, with what it needs to decide. */
export interface RecordsCopyCandidate {
  organizationId: string;
  environmentId: string;
  environmentName: string;
  cloudTargetId: string;
  projectId: string;
  /** The project's recorded records (state) bucket, or null before it has one. */
  bucket: string | null;
  bucketSource: StateBucketSource | null;
  /** A teardown is destroying or auditing it, or a state move runs for its project: wait. */
  busy: boolean;
  /** Its last teardown removed its resources and nothing was applied since. */
  tornDown: boolean;
  conflict: InstallConflict | null;
  status: {
    bucket: string | null;
    generation: string | null;
    contentHash: string | null;
    failures: number;
    retryAfter: Date | null;
    problemCode: RecordsCopyProblemCode | null;
    pendingHash: string | null;
    acceptedGeneration: string | null;
    markerGeneration: string | null;
    heartbeatAt: Date | null;
  } | null;
}

/**
 * Every environment of a connected project that the signed-in account can reach (`hiddenCloudTargetIds`
 * are left out), with its records-copy status. Reads the database only.
 */
export async function recordsCopyCandidates(
  db: Queryable, options: { hiddenCloudTargetIds?: readonly string[]; environmentIds?: readonly string[] } = {},
): Promise<RecordsCopyCandidate[]> {
  const hidden = [...(options.hiddenCloudTargetIds ?? [])].filter(isUuid);
  const only = options.environmentIds ? [...options.environmentIds].filter(isUuid) : null;
  const { rows } = await db.query<{
    organizationId: string; environmentId: string; environmentName: string; cloudTargetId: string; projectId: string;
    bucket: string | null; bucketSource: StateBucketSource | null; busy: boolean; tornDown: boolean;
    conflictKind: InstallConflictKind | null; conflictInstallId: string | null;
    statusBucket: string | null; statusGeneration: string | null; statusHash: string | null; statusFailures: number | null;
    statusRetryAfter: Date | null; statusProblemCode: RecordsCopyProblemCode | null; hasStatus: boolean;
    statusPendingHash: string | null; statusAcceptedGeneration: string | null; statusMarkerGeneration: string | null;
    statusHeartbeatAt: Date | null;
  }>(`
    SELECT e.organization_id::text AS "organizationId", e.id::text AS "environmentId", e.name AS "environmentName",
      t.id::text AS "cloudTargetId", t.project_id AS "projectId",
      t.state_bucket AS bucket, t.state_bucket_source AS "bucketSource",
      (EXISTS (SELECT 1 FROM environment_teardowns td
                WHERE td.organization_id = e.organization_id AND td.environment_id = e.id
                  AND td.status IN ('destroying', 'auditing', 'recovery_required'))
        OR EXISTS (${activeStateMoveSql('e.organization_id', '= e.id')})) AS busy,
      EXISTS (SELECT 1 FROM environment_teardowns td
               WHERE td.organization_id = e.organization_id AND td.environment_id = e.id AND td.status = 'destroyed'
                 AND td.completed_at >= COALESCE((
                   SELECT max(sc.completed_at) FROM structural_changes sc
                    WHERE sc.organization_id = e.organization_id AND sc.environment_id = e.id
                      AND sc.action = 'plan_apply' AND sc.status = 'succeeded'), '-infinity'::timestamptz)) AS "tornDown",
      c.kind AS "conflictKind", c.other_install_id AS "conflictInstallId",
      r.bucket AS "statusBucket", r.generation AS "statusGeneration", r.content_hash AS "statusHash",
      r.failures AS "statusFailures", r.retry_after AS "statusRetryAfter", r.problem->>'code' AS "statusProblemCode",
      r.environment_id IS NOT NULL AS "hasStatus", r.pending_hash AS "statusPendingHash",
      r.accepted_generation AS "statusAcceptedGeneration", r.marker_generation AS "statusMarkerGeneration",
      r.heartbeat_at AS "statusHeartbeatAt"
    FROM environments e
    JOIN cloud_targets t ON (t.organization_id, t.id) = (e.organization_id, e.cloud_target_id)
    LEFT JOIN LATERAL soldeck_environment_install_conflict(e.organization_id, e.id) c ON true
    LEFT JOIN environment_records_copies r ON (r.organization_id, r.environment_id) = (e.organization_id, e.id)
    WHERE t.disconnected_at IS NULL AND t.google_deleted_at IS NULL
      AND NOT (t.id = ANY($1::uuid[]))
      AND ($2::uuid[] IS NULL OR e.id = ANY($2::uuid[]))
    ORDER BY e.organization_id, e.id`, [hidden, only]);
  return rows.map(row => ({
    organizationId: row.organizationId,
    environmentId: row.environmentId,
    environmentName: row.environmentName,
    cloudTargetId: row.cloudTargetId,
    projectId: row.projectId,
    bucket: row.bucket,
    bucketSource: row.bucketSource,
    busy: row.busy,
    tornDown: row.tornDown,
    conflict: row.conflictKind && row.conflictInstallId ? installConflict(row.conflictKind, row.conflictInstallId) : null,
    status: row.hasStatus ? {
      bucket: row.statusBucket,
      generation: row.statusGeneration,
      contentHash: row.statusHash,
      failures: row.statusFailures ?? 0,
      retryAfter: row.statusRetryAfter,
      problemCode: row.statusProblemCode,
      pendingHash: row.statusPendingHash,
      acceptedGeneration: row.statusAcceptedGeneration,
      markerGeneration: row.statusMarkerGeneration,
      heartbeatAt: row.statusHeartbeatAt,
    } : null,
  }));
}

/**
 * What the records copy of one environment is built from, straight from the database. Raw JSON
 * columns stay raw here: `buildEnvironmentRecords` allow-lists them. Secret values are not in the
 * database at all (they are written to Secret Manager), and nothing here reads users, sessions,
 * GitHub App credentials, protected authorizations or history. Null when the environment or its
 * project's records bucket is gone.
 */
export async function collectEnvironmentRecordsSource(
  db: Queryable, environment: { organizationId: string; environmentId: string },
  meta: { installId: string; instanceId: string; schemaVersion: number; writtenAt: Date },
): Promise<EnvironmentRecordsSource | null> {
  const { rows: [head] } = await db.query<{
    applicationId: string; applicationName: string; environmentId: string; environmentName: string;
    protectionTier: 'standard' | 'protected'; reviewChanges: boolean; imageKeepCount: number; imageKeepDays: number;
    imageCleanupDryRun: boolean; cloudTargetId: string; projectId: string; defaultRegion: string;
    stateBucket: string | null; stateBucketSource: StateBucketSource | null;
    lastApplyId: string | null; lastApplyAt: Date | null;
  }>(`
    SELECT a.id::text AS "applicationId", a.name AS "applicationName", e.id::text AS "environmentId", e.name AS "environmentName",
      e.protection_tier AS "protectionTier", e.review_changes AS "reviewChanges", e.image_keep_count AS "imageKeepCount",
      e.image_keep_days AS "imageKeepDays", e.image_cleanup_dry_run AS "imageCleanupDryRun",
      t.id::text AS "cloudTargetId", t.project_id AS "projectId", t.default_region AS "defaultRegion",
      t.state_bucket AS "stateBucket", t.state_bucket_source AS "stateBucketSource",
      last_apply.id AS "lastApplyId", last_apply.completed_at AS "lastApplyAt"
    FROM environments e
    LEFT JOIN LATERAL (
      SELECT sc.id::text AS id, sc.completed_at FROM structural_changes sc
       WHERE sc.organization_id = e.organization_id AND sc.environment_id = e.id
         AND sc.action = 'plan_apply' AND sc.status = 'succeeded' AND sc.completed_at IS NOT NULL
       ORDER BY sc.completed_at DESC, sc.id DESC LIMIT 1
    ) last_apply ON true
    JOIN applications a ON (a.organization_id, a.id) = (e.organization_id, e.application_id)
    JOIN cloud_targets t ON (t.organization_id, t.id) = (e.organization_id, e.cloud_target_id)
    WHERE e.organization_id = $1 AND e.id = $2`, [environment.organizationId, environment.environmentId]);
  if (!head || !head.stateBucket || !head.stateBucketSource) return null;
  const { rows: resources } = await db.query<EnvironmentRecordsSource['resources'][number]>(`
    SELECT mr.id::text AS id, mr.resource_type AS "resourceType", mr.name, mr.compute_driver AS "computeDriver",
      mr.status, mr.spec, mr.applied_spec AS "appliedSpec", mr.adoption, ds.config AS "deploymentSource",
      COALESCE(tc.auto_promote_paused, false) AS "trafficPaused", tc.paused_reason AS "trafficPausedReason"
    FROM managed_resources mr
    LEFT JOIN deployment_sources ds
      ON (ds.organization_id, ds.environment_id, ds.managed_resource_id) = (mr.organization_id, mr.environment_id, mr.id)
    -- A paused promotion (service_traffic_controls) is kept per project, region and Cloud Run name.
    LEFT JOIN service_traffic_controls tc
      ON mr.resource_type = 'service' AND tc.organization_id = mr.organization_id AND tc.project_id = $3
     AND tc.region = COALESCE(mr.adoption->'identity'->>'region', $4) AND tc.native_name = mr.name
     AND tc.auto_promote_paused
    WHERE mr.organization_id = $1 AND mr.environment_id = $2 AND mr.released_at IS NULL
    ORDER BY mr.resource_type, mr.name, mr.id`, [environment.organizationId, environment.environmentId, head.projectId, head.defaultRegion]);
  // The identity of every external database a spec names: another database maps it to its own row.
  const named = [...new Set(resources.flatMap(resource => [resource.spec, resource.appliedSpec].flatMap(spec => {
    const ids = (spec as { externalDatabaseIds?: unknown } | null)?.externalDatabaseIds;
    return Array.isArray(ids) ? ids.filter(isUuid).map(id => id.toLowerCase()) : [];
  })))];
  const { rows: externalDatabases } = named.length ? await db.query<NonNullable<EnvironmentRecordsSource['externalDatabases']>[number]>(`
    SELECT er.id::text AS id, ct.project_id AS "projectId", er.region, er.native_name AS "instanceName"
    FROM external_resources er
    JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (er.organization_id, er.cloud_target_id)
    WHERE er.organization_id = $1 AND er.id = ANY($2::uuid[]) AND er.resource_type = 'database'
    ORDER BY er.id`, [environment.organizationId, named]) : { rows: [] };
  return {
    installId: meta.installId,
    instanceId: meta.instanceId,
    schemaVersion: meta.schemaVersion,
    writtenAt: meta.writtenAt,
    organizationId: environment.organizationId,
    application: { id: head.applicationId, name: head.applicationName },
    environment: {
      id: head.environmentId, name: head.environmentName, protectionTier: head.protectionTier,
      reviewChanges: head.reviewChanges, imageKeepCount: head.imageKeepCount, imageKeepDays: head.imageKeepDays,
      imageCleanupDryRun: head.imageCleanupDryRun,
      lastApply: head.lastApplyId && head.lastApplyAt ? { changeId: head.lastApplyId, completedAt: head.lastApplyAt } : null,
    },
    cloudTarget: {
      id: head.cloudTargetId, projectId: head.projectId, defaultRegion: head.defaultRegion,
      stateBucket: head.stateBucket, stateBucketSource: head.stateBucketSource,
    },
    resources,
    externalDatabases,
  };
}

type EnvironmentKey = { organizationId: string; environmentId: string };

/**
 * The copy was written (or found already up to date): forget any problem. `writtenAt` is when the
 * object's content was written; it is kept as it was when the object was found unchanged.
 */
export async function recordRecordsCopySaved(db: Queryable, environment: EnvironmentKey, saved: {
  bucket: string; generation: string; contentHash: string; writtenAt: Date | null; stateGeneration?: string | null;
}): Promise<void> {
  await db.query(`
    INSERT INTO environment_records_copies AS r
      (organization_id, environment_id, bucket, generation, content_hash, written_at, state_generation, problem, failures,
       retry_after, pending_hash, accepted_generation, updated_at)
    SELECT e.organization_id, e.id, $3, $4, $5, $6, $7, NULL, 0, NULL, NULL, NULL, clock_timestamp()
      FROM environments e WHERE e.organization_id = $1 AND e.id = $2
    ON CONFLICT (organization_id, environment_id) DO UPDATE SET bucket = EXCLUDED.bucket, generation = EXCLUDED.generation,
      content_hash = EXCLUDED.content_hash, written_at = COALESCE(EXCLUDED.written_at, r.written_at),
      state_generation = CASE WHEN $8::boolean THEN EXCLUDED.state_generation ELSE r.state_generation END,
      problem = NULL, failures = 0, retry_after = NULL, pending_hash = NULL, accepted_generation = NULL,
      updated_at = clock_timestamp()`,
  [environment.organizationId, environment.environmentId, saved.bucket, saved.generation, saved.contentHash, saved.writtenAt,
    saved.stateGeneration ?? null, saved.stateGeneration !== undefined]);
}

/**
 * Called just before an upload: if its answer is lost (a timeout after Cloud Storage stored it),
 * the next pass still knows the object holds this database's records.
 */
export async function recordRecordsCopyPending(db: Queryable, environment: EnvironmentKey, contentHash: string): Promise<void> {
  await db.query(`
    INSERT INTO environment_records_copies AS r (organization_id, environment_id, pending_hash, updated_at)
    SELECT e.organization_id, e.id, $3, clock_timestamp() FROM environments e WHERE e.organization_id = $1 AND e.id = $2
    ON CONFLICT (organization_id, environment_id) DO UPDATE SET pending_hash = EXCLUDED.pending_hash, updated_at = clock_timestamp()`,
  [environment.organizationId, environment.environmentId, contentHash]);
}

/** The heartbeat (`lastSeenAt`) was written into the environment's install marker at `at`. */
export async function recordRecordsCopyHeartbeat(db: Queryable, environment: EnvironmentKey, heartbeat: { markerGeneration: string; at: Date }): Promise<void> {
  await db.query(`
    INSERT INTO environment_records_copies AS r (organization_id, environment_id, marker_generation, heartbeat_at, updated_at)
    SELECT e.organization_id, e.id, $3, $4, clock_timestamp() FROM environments e WHERE e.organization_id = $1 AND e.id = $2
    ON CONFLICT (organization_id, environment_id) DO UPDATE SET marker_generation = EXCLUDED.marker_generation,
      heartbeat_at = EXCLUDED.heartbeat_at, updated_at = clock_timestamp()`,
  [environment.organizationId, environment.environmentId, heartbeat.markerGeneration, heartbeat.at]);
}

/**
 * The copy cannot be written now. `retryAfter`: the writer does not try this environment again
 * before then (unless nothing is set: its next pass). `failed`: a storage failure, counted in
 * `failures`. `forget`: the object is known to be gone or not this install's, so the next write
 * must not assume the last hash and generation. `details`: kept in the problem next to the
 * sentence (see `RecordsCopyProblem`).
 */
export async function recordRecordsCopyProblem(db: Queryable, environment: EnvironmentKey, problem: {
  code: RecordsCopyProblemCode; message: string; at: Date; retryAfter?: Date | null; failed?: boolean; forget?: boolean;
  details?: Omit<RecordsCopyProblem, 'code' | 'message' | 'at'>;
}): Promise<void> {
  const failed = problem.failed === true;
  await db.query(`
    INSERT INTO environment_records_copies AS r
      (organization_id, environment_id, problem, failures, retry_after, updated_at)
    SELECT e.organization_id, e.id, $3::jsonb, CASE WHEN $4::boolean THEN 1 ELSE 0 END, $5, clock_timestamp()
      FROM environments e WHERE e.organization_id = $1 AND e.id = $2
    ON CONFLICT (organization_id, environment_id) DO UPDATE SET problem = EXCLUDED.problem,
      failures = CASE WHEN $4::boolean THEN r.failures + 1 ELSE 0 END, retry_after = EXCLUDED.retry_after,
      generation = CASE WHEN $6::boolean THEN NULL ELSE r.generation END,
      content_hash = CASE WHEN $6::boolean THEN NULL ELSE r.content_hash END,
      pending_hash = CASE WHEN $6::boolean THEN NULL ELSE r.pending_hash END,
      accepted_generation = CASE WHEN $6::boolean THEN NULL ELSE r.accepted_generation END,
      updated_at = clock_timestamp()`,
  [environment.organizationId, environment.environmentId,
    JSON.stringify({ ...problem.details, code: problem.code, message: problem.message, at: problem.at.toISOString() }),
    failed, problem.retryAfter ?? null, problem.forget === true]);
}

/**
 * The user's decision on `copy_newer_than_database`: this database's records replace the copy in
 * the bucket. Allows exactly the generation the problem names (a copy written again since is
 * refused again). Clears the problem so the next pass writes. False when the environment has no
 * such problem for that generation.
 */
export async function acceptBucketCopyAsReplaced(db: Queryable, environment: EnvironmentKey, bucketGeneration: string): Promise<boolean> {
  if (!/^[1-9][0-9]*$/.test(bucketGeneration)) return false;
  const { rowCount } = await db.query(`
    UPDATE environment_records_copies SET accepted_generation = $3, problem = NULL, retry_after = NULL, failures = 0,
      updated_at = clock_timestamp()
    WHERE organization_id = $1 AND environment_id = $2
      AND problem->>'code' = 'copy_newer_than_database' AND problem->>'bucketGeneration' = $3`,
  [environment.organizationId, environment.environmentId, bucketGeneration]);
  return Boolean(rowCount);
}

/**
 * Called by the rebuild for each environment it made from a records copy: this database's records
 * came from that object (`generation`, `contentHash` of what was read), so the writer may replace
 * it. `writtenAt` stays empty: this database has not written a copy yet.
 */
export async function recordRecordsCopyAdopted(db: Queryable, environment: EnvironmentKey, adopted: {
  bucket: string; generation: string; contentHash: string;
}): Promise<void> {
  await db.query(`
    INSERT INTO environment_records_copies AS r
      (organization_id, environment_id, bucket, generation, content_hash, accepted_generation, updated_at)
    SELECT e.organization_id, e.id, $3, $4, $5, $4, clock_timestamp()
      FROM environments e WHERE e.organization_id = $1 AND e.id = $2
    ON CONFLICT (organization_id, environment_id) DO UPDATE SET bucket = EXCLUDED.bucket, generation = EXCLUDED.generation,
      content_hash = EXCLUDED.content_hash, accepted_generation = EXCLUDED.accepted_generation, problem = NULL,
      retry_after = NULL, failures = 0, updated_at = clock_timestamp()`,
  [environment.organizationId, environment.environmentId, adopted.bucket, adopted.generation, adopted.contentHash]);
}

/** Environments whose records copy has one of `codes` as its problem (default: the ones that block changes). */
export async function environmentsWithRecordsCopyProblem(
  db: Queryable, codes: readonly RecordsCopyProblemCode[] = RECORDS_COPY_BLOCKING_PROBLEMS,
): Promise<{ organizationId: string; environmentId: string; problem: RecordsCopyProblem }[]> {
  const { rows } = await db.query<{ organizationId: string; environmentId: string; problem: RecordsCopyProblem }>(`
    SELECT organization_id::text AS "organizationId", environment_id::text AS "environmentId", problem
    FROM environment_records_copies WHERE problem->>'code' = ANY($1::text[])
    ORDER BY organization_id, environment_id`, [[...codes]]);
  return rows;
}

/* ------------------------------------------------------------------------------------------------
 * This database's instance id
 * --------------------------------------------------------------------------------------------- */

export interface InstallInstance {
  instanceId: string;
  /** The user said every other running copy of this install is stopped at this time. */
  othersStoppedAt: Date | null;
}

/**
 * This database's instance id (migration 060). Made anew when the database's physical fingerprint
 * changed (a restore or a copy, as the install id: install-identity.ts): a restored database is
 * another database, and what the old one wrote is no longer "written by this database", so the
 * write records of every copy are forgotten with it. Never changed by a take-over.
 */
export async function ensureInstallInstance(
  pool: Pool, readFingerprint: (db: Queryable) => Promise<string | null> = liveDatabaseFingerprint,
): Promise<InstallInstance & { rotated: boolean }> {
  const live = await readFingerprint(pool);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('INSERT INTO soldeck_install_instance (singleton) VALUES (true) ON CONFLICT DO NOTHING');
    const { rows: [stored] } = await client.query<{ instanceId: string; dbFingerprint: string | null; othersStoppedAt: Date | null }>(`
      SELECT instance_id::text AS "instanceId", db_fingerprint AS "dbFingerprint", others_stopped_at AS "othersStoppedAt"
      FROM soldeck_install_instance WHERE singleton FOR UPDATE`);
    let result = { instanceId: stored.instanceId, othersStoppedAt: stored.othersStoppedAt, rotated: false };
    if (live && stored.dbFingerprint === null) {
      await client.query('UPDATE soldeck_install_instance SET db_fingerprint = $1, updated_at = clock_timestamp() WHERE singleton', [live]);
    } else if (live && stored.dbFingerprint !== live) {
      const { rows: [row] } = await client.query<{ instanceId: string }>(`
        UPDATE soldeck_install_instance SET instance_id = gen_random_uuid(), db_fingerprint = $1, others_stopped_at = NULL,
          updated_at = clock_timestamp() WHERE singleton RETURNING instance_id::text AS "instanceId"`, [live]);
      await client.query(`UPDATE environment_records_copies SET generation = NULL, content_hash = NULL, pending_hash = NULL,
          accepted_generation = NULL, marker_generation = NULL, heartbeat_at = NULL, updated_at = clock_timestamp()`);
      result = { instanceId: row.instanceId, othersStoppedAt: null, rotated: true };
    }
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function getInstallInstance(db: Queryable): Promise<InstallInstance> {
  const { rows: [row] } = await db.query<InstallInstance>(`SELECT instance_id::text AS "instanceId", others_stopped_at AS "othersStoppedAt"
    FROM soldeck_install_instance WHERE singleton`);
  if (!row) throw new Error('This database has no instance id yet. Start Soldeck once so it applies its migrations.');
  return row;
}

/**
 * What the marker and copy checks need about this database (apps/worker/src/install-marker.ts
 * `InstanceScope`): its instance id, and since when an object another database of this install
 * wrote counts as left by the original this database replaced rather than by a running copy: the
 * later of its last take-over and the user's "the other copy is stopped". Null when neither
 * happened: then every other database of this install is a running copy.
 */
export function instanceScopeOf(identity: InstallIdentity, instance: InstallInstance): { instanceId: string; replaceOthersBefore: Date | null } {
  const entries = identity.previousInstallIds as (InstallIdentity['previousInstallIds'][number] & { replacedBy?: string })[];
  const times = entries
    .filter(entry => entry.reason === 'take_over' && (!entry.replacedBy || entry.replacedBy === identity.installId))
    .map(entry => Date.parse(entry.until)).filter(time => !Number.isNaN(time));
  if (instance.othersStoppedAt) times.push(instance.othersStoppedAt.getTime());
  return { instanceId: instance.instanceId, replaceOthersBefore: times.length ? new Date(Math.max(...times)) : null };
}

/** `instanceScopeOf` read from the database (for the runner's marker check before and after an apply). */
export async function installInstanceScope(db: Queryable): Promise<{ instanceId: string; replaceOthersBefore: Date | null }> {
  return instanceScopeOf(await getInstallIdentity(db), await getInstallInstance(db));
}

/**
 * The user's answer to `another_running_copy`: every other copy of this install is stopped now.
 * Markers and copies they wrote before now may be replaced; one written later is again another
 * running copy. Clears those problems so the next pass looks again.
 */
export async function markOtherInstancesStopped(db: Queryable, at?: Date): Promise<void> {
  await db.query(`UPDATE soldeck_install_instance SET others_stopped_at = COALESCE($1::timestamptz, clock_timestamp()),
    updated_at = clock_timestamp() WHERE singleton`, [at ?? null]);
  await db.query(`UPDATE environment_records_copies SET problem = NULL, retry_after = NULL, updated_at = clock_timestamp()
    WHERE problem->>'code' = 'another_running_copy'`);
}

/** What the environment page shows on its "Records copy" line. */
export interface RecordsCopyStatus {
  /** `saved`: written and up to date as far as this install knows; `not_yet`: the writer has not looked yet. */
  state: 'saved' | 'problem' | 'not_yet';
  /** Where the copy is: `gs://<bucket>/soldeck/<org>/<env>/records.json`, once there is a bucket. */
  location: string | null;
  writtenAt: string | null;
  problem: RecordsCopyProblem | null;
  /** Storage failures in a row (retried). */
  failures: number;
}

/**
 * `fake`: the install runs in fake cloud mode, which keeps no records bucket. A "no records bucket"
 * problem is worded here from what Soldeck knows now, not from the sentence stored when it was found:
 * once the project has a records bucket it is "not saved yet" until the writer's next pass.
 */
export async function readRecordsCopyStatus(db: Queryable, organizationId: string, environmentId: string,
  options: { fake?: boolean } = {}): Promise<RecordsCopyStatus | null> {
  if (!isUuid(environmentId)) return null;
  const { rows: [row] } = await db.query<{
    projectBucket: string | null; bucket: string | null; writtenAt: Date | null; problem: RecordsCopyProblem | null;
    failures: number | null; hasStatus: boolean;
  }>(`
    SELECT t.state_bucket AS "projectBucket", r.bucket, r.written_at AS "writtenAt", r.problem, r.failures,
      r.environment_id IS NOT NULL AS "hasStatus"
    FROM environments e
    JOIN cloud_targets t ON (t.organization_id, t.id) = (e.organization_id, e.cloud_target_id)
    LEFT JOIN environment_records_copies r ON (r.organization_id, r.environment_id) = (e.organization_id, e.id)
    WHERE e.organization_id = $1 AND e.id = $2`, [organizationId, environmentId]);
  if (!row) return null;
  const bucket = row.bucket ?? row.projectBucket;
  const key = environmentRecordsKey({ organizationId: organizationId.toLowerCase(), environmentId: environmentId.toLowerCase() });
  let problem = row.problem;
  if (problem?.code === 'no_bucket') {
    // Fake cloud mode never has a records bucket: not "not yet" but never.
    problem = row.projectBucket ? null
      : { ...problem, code: options.fake ? 'fake_cloud' : 'no_bucket', message: noRecordsBucketMessage(options) };
  }
  return {
    state: !row.hasStatus ? 'not_yet' : problem ? 'problem' : row.writtenAt ? 'saved' : 'not_yet',
    location: bucket ? `gs://${bucket}/${key}` : null,
    writtenAt: row.writtenAt ? row.writtenAt.toISOString() : null,
    problem,
    failures: row.failures ?? 0,
  };
}
