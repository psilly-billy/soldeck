/**
 * Deleting a resource Soldeck did not create (round 18).
 *
 * The user's rule: "we need to be able to delete them even if created outside Soldeck, but of
 * course we need to have permission". So nothing here refuses because of where a resource came
 * from. The request is asked "Are you sure?" once, with every warning that applies, wants the
 * typed resource name (and, for a database, the final-backup choice), and then becomes an
 * `external_resource_delete` Operation that the operations worker runs as the signed-in account.
 * Buckets go to the bucket deletion (`admitExternalBucketDelete`), which can empty them first.
 *
 * Hard refusals kept (data integrity): another operation or an ownership change already running
 * on the same resource, and a disconnected project.
 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import type { ActorContext } from '../../core/src/actor';
import { isUuid } from '../../core/src/applications';
import { BucketError, softDeleteRetentionSeconds, type BucketObservation, type BucketsPort } from '../../core/src/buckets';
import { DatabaseDeleteRequestError, describeDeletionBackup, type DatabaseDeletionBackup } from '../../core/src/database-deletion';
import {
  DIRECT_DELETE_RESOURCE_TYPES, EXTERNAL_RESOURCE_DELETE_OPERATION, EXTERNAL_RESOURCE_DELETE_PERMISSION,
  ExternalResourceDeleteError, ExternalResourceNotFound, GoogleResourceDeletionError, notCreatedBySoldeckWarning,
  parseExternalResourceDeleteRequest,
  type DirectDeleteResourceType, type ExternalResource, type ExternalResourceDeletePreview, type ExternalResourceDeleteRequest,
  type ExternalResourceDeleteResult, type GoogleResourceDeletionPort,
} from '../../core/src/external-resources';
import type { OperationRecord } from '../../core/src/operations';
import { requireOverrides, splitConfirmOverrides, type OverridableWarning, type OverrideCode } from '../../core/src/overrides';
import { startedByDetails, startedByOperator } from '../../core/src/started-by';
import { systemResourceWarning } from '../../core/src/system-resources';
import { NON_EMPTY_BUCKET_WARNING, UNLISTED_BUCKET_WARNING, admitExternalBucketDelete } from './bucket-operations';
import { bucketProjectEnvironments, buckets, observeBucket, protectedAliasesWarning } from './buckets';
import { externalResources } from './external-resources';
import { activeExternalResourceDeleteStatusesSql } from './migrations/052-external-resource-delete';
import { lockOperationLease } from './operation-provider-steps';
import { hasPhysicalOwner, managedScheduleNames } from './physical-ownership';

type Enqueue = (client: PoolClient, boss: PgBoss, organizationId: string, operationId: string, startAfter?: Date) => Promise<void>;
export type ExternalResourceDeleteOperation = OperationRecord & { operationType: typeof EXTERNAL_RESOURCE_DELETE_OPERATION };

export function isExternalResourceDeleteOperation(operation: OperationRecord): operation is ExternalResourceDeleteOperation {
  return operation.operationType === EXTERNAL_RESOURCE_DELETE_OPERATION;
}

const NOUN: Record<ExternalResource['resourceType'], string> = {
  service: 'service', job: 'job', database: 'database', secret: 'secret', bucket: 'bucket', schedule: 'schedule',
};

const isDirect = (type: string): type is DirectDeleteResourceType =>
  (DIRECT_DELETE_RESOURCE_TYPES as readonly string[]).includes(type);

async function transaction<T>(pool: Pool, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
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

async function audit(client: PoolClient, organizationId: string, cloudTargetId: string, actor: string,
  outcome: 'requested' | 'succeeded' | 'failed', details: object) {
  await client.query(`INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
    VALUES ($1, $2, $3, $4, $5, $6)`, [organizationId, cloudTargetId, actor, EXTERNAL_RESOURCE_DELETE_OPERATION, outcome, details]);
}

function joinNames(names: readonly string[]) {
  return names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** The primary a discovered Cloud SQL instance replicates (`project:instance` or `instance`), or null. */
function replicaOf(resource: Pick<ExternalResource, 'resourceType' | 'metadata'>): string | null {
  const master = resource.resourceType === 'database' ? resource.metadata?.masterInstanceName : null;
  return typeof master === 'string' && master ? master.split(':').pop()! : null;
}

/** Something else is already changing this resource: a hard refusal (one change at a time). */
async function deleteBlocker(db: Pool | PoolClient, organizationId: string, resource: ExternalResource) {
  const { rowCount: busy } = await db.query(`SELECT 1 FROM operations
    WHERE organization_id = $1 AND resource_id = $2 AND status IN ${activeExternalResourceDeleteStatusesSql} LIMIT 1`,
  [organizationId, resource.id]);
  if (busy) {
    return { code: 'resource_busy', message: `Another operation is already running on ${resource.nativeName}. Wait for it to finish.` };
  }
  if (resource.resourceType === 'service') {
    const { rowCount: changing } = await db.query(`SELECT 1 FROM resource_ownership_changes
      WHERE project_id = $1 AND region = $2 AND native_name = $3
        AND status IN ('planning', 'awaiting_confirmation', 'executing', 'recovery_required') LIMIT 1`,
    [resource.projectId, resource.region, resource.nativeName]);
    if (changing) {
      return { code: 'resource_busy', message: `${resource.nativeName} is being added to Soldeck or released from it. Wait for that to finish.` };
    }
  }
  return null;
}

/**
 * Every warning a plain delete of this resource asks about (buckets excluded: see `bucketWarnings`).
 * `backup` adds `skip_safety_step` when a database is deleted without a final backup.
 */
async function deleteWarnings(db: Pool | PoolClient, organizationId: string, resource: ExternalResource,
  backup: DatabaseDeletionBackup | null): Promise<OverridableWarning[]> {
  const noun = NOUN[resource.resourceType];
  const warnings: (OverridableWarning | null)[] = [
    notCreatedBySoldeckWarning(resource.foreignInstall),
    resource.system ? systemResourceWarning(resource.system, `delete this ${noun}`, resource.cloudTargetDisplayName) : null,
  ];
  const inUse: string[] = [];
  if (resource.resourceType === 'database') {
    const { rows } = await db.query<{ name: string }>(`SELECT DISTINCT mr.name FROM managed_resources mr
      WHERE mr.organization_id = $1 AND mr.released_at IS NULL
        AND (coalesce(mr.spec->'externalDatabaseIds', '[]'::jsonb) ? $2 OR coalesce(mr.applied_spec->'externalDatabaseIds', '[]'::jsonb) ? $2)
      ORDER BY mr.name`, [organizationId, resource.id]);
    if (rows.length) {
      const names = rows.map(row => row.name);
      inUse.push(`${joinNames(names)} ${names.length === 1 ? 'uses' : 'use'} this database. Deleting it breaks ${names.length === 1 ? 'it' : 'them'}.`);
    }
  }
  if (await hasPhysicalOwner(db, {
    resourceType: resource.resourceType, projectId: resource.projectId, region: resource.region, name: resource.nativeName,
  })) {
    inUse.push(`An Environment in Soldeck also manages this ${noun}. Deleting it here leaves that Environment out of date until its next change.`);
  }
  // Listed before a Job with the matching name was created in Soldeck: it is that Job's schedule now.
  if (resource.resourceType === 'schedule' && (await managedScheduleNames(db, resource.projectId)).has(resource.nativeName)) {
    inUse.push('A job in Soldeck runs on this schedule. Deleting it here stops that job running at its set times until its next change.');
  }
  if (inUse.length) warnings.push({ code: 'in_use', message: inUse.join(' ') });
  warnings.push(protectedAliasesWarning(await bucketProjectEnvironments(db, resource.projectId), organizationId));
  if (resource.resourceType === 'database' && backup?.mode === 'none' && !replicaOf(resource)) {
    warnings.push({
      code: 'skip_safety_step',
      message: `${resource.nativeName} is deleted without a final backup. Its data and all of its backups are gone for good.`,
    });
  }
  return warnings.filter((warning): warning is OverridableWarning => Boolean(warning));
}

function summary(resource: ExternalResource) {
  return {
    id: resource.id, resourceType: resource.resourceType, nativeName: resource.nativeName, region: resource.region,
    projectId: resource.projectId, cloudTargetId: resource.cloudTargetId, cloudTargetDisplayName: resource.cloudTargetDisplayName,
  };
}

function nameRequired(resource: ExternalResource) {
  return new ExternalResourceDeleteError('name_confirmation_required',
    `Enter "${resource.nativeName}" exactly to delete this ${NOUN[resource.resourceType]}.`, 400);
}

/** The bucket's own warnings (Soldeck's records, another install, an Environment that manages it, Protected Environments). */
async function bucketWarnings(pool: Pool, actor: ActorContext, port: BucketsPort, resource: ExternalResource,
  objects: BucketObservation['objects'] | null, deleteObjects: boolean) {
  const detail = await buckets(pool, actor, port).detail('external', resource.id);
  const byCode = new Map<OverrideCode, OverridableWarning>();
  for (const warning of [
    notCreatedBySoldeckWarning(resource.foreignInstall),
    ...detail.capability.warnings,
    deleteObjects && objects?.hasObjects !== false
      ? { code: 'not_empty', message: objects?.hasObjects ? NON_EMPTY_BUCKET_WARNING : UNLISTED_BUCKET_WARNING } satisfies OverridableWarning
      : null,
  ]) {
    if (!warning) continue;
    const seen = byCode.get(warning.code);
    // One entry per code: the dialog confirms by code, so every sentence of that code is shown together.
    byCode.set(warning.code, seen && seen.message !== warning.message
      ? { code: warning.code, message: `${seen.message} ${warning.message}` } : seen ?? warning);
  }
  return { detail, warnings: [...byCode.values()] };
}

export function externalResourceDeletion(pool: Pool, boss: PgBoss, actor: ActorContext, bucketsPort: BucketsPort, enqueue: Enqueue) {
  const { organizationId } = actor;

  async function find(id: string) {
    if (!isUuid(id)) throw new ExternalResourceNotFound('External Resource not found.');
    return externalResources(pool, boss, actor).getById(id);
  }

  return {
    /** What deleting will ask and what is known about the resource. Read-only. */
    async preview(id: string): Promise<ExternalResourceDeletePreview> {
      const resource = await find(id);
      const base = { resource: summary(resource), permission: EXTERNAL_RESOURCE_DELETE_PERMISSION[resource.resourceType] };
      if (resource.resourceType === 'bucket') {
        let observation: BucketObservation | null = null;
        try {
          observation = await observeBucket(bucketsPort, resource.projectId, resource.nativeName);
        } catch (error) {
          if (!(error instanceof BucketError)) throw error;
        }
        const { detail, warnings } = await bucketWarnings(pool, actor, bucketsPort, resource, null, false);
        return {
          ...base, warnings,
          blocker: detail.capability.canDelete ? null
            : { code: detail.capability.code ?? 'resource_busy', message: detail.capability.reason ?? 'This bucket cannot be deleted right now.' },
          bucket: {
            objects: observation?.objects ?? null, retentionLocked: observation?.retentionPolicy?.isLocked === true,
            softDeleteRetentionSeconds: observation ? softDeleteRetentionSeconds(observation.softDeletePolicy) : null,
          },
        };
      }
      return {
        ...base,
        warnings: await deleteWarnings(pool, organizationId, resource, null),
        blocker: await deleteBlocker(pool, organizationId, resource),
        ...(resource.resourceType === 'database' ? {
          database: { deletionProtection: resource.metadata?.deletionProtection === true, replicaOf: replicaOf(resource) },
        } : {}),
      };
    },

    /** Admits the deletion and returns the id of its Operation. */
    async request(id: string, raw: unknown): Promise<string> {
      const { body, confirmed } = splitConfirmOverrides(raw);
      const input = parseExternalResourceDeleteRequest(body);
      const resource = await find(id);
      if (input.nameConfirmation !== null && input.nameConfirmation !== resource.nativeName) throw nameRequired(resource);
      return resource.resourceType === 'bucket'
        ? requestBucket(resource, input, confirmed)
        : requestDirect(resource, input, confirmed);
    },
  };

  async function requestBucket(resource: ExternalResource, input: ExternalResourceDeleteRequest, confirmed: ReadonlySet<OverrideCode>) {
    let observation: BucketObservation | null = null;
    let unavailable: BucketError | null = null;
    try {
      observation = await observeBucket(bucketsPort, resource.projectId, resource.nativeName);
    } catch (error) {
      if (!(error instanceof BucketError)) throw error;
      unavailable = error;
    }
    const { detail, warnings } = await bucketWarnings(pool, actor, bucketsPort, resource, observation?.objects ?? null, input.deleteObjects);
    if (input.nameConfirmation === null) {
      requireOverrides(confirmed, warnings);
      throw nameRequired(resource);
    }
    if (!detail.capability.canDelete) {
      throw new ExternalResourceDeleteError(detail.capability.code ?? 'resource_busy',
        detail.capability.reason ?? 'This bucket cannot be deleted right now.');
    }
    if (!observation) throw unavailable!;
    // A bucket with objects is never emptied implicitly: the request must say so.
    if (!input.deleteObjects && observation.objects.hasObjects !== false) {
      throw new ExternalResourceDeleteError('bucket_not_empty', observation.objects.hasObjects
        ? 'This bucket has objects in it. To delete the bucket, also choose to delete everything in it.'
        : 'Soldeck could not check whether this bucket is empty. To delete the bucket, also choose to delete everything in it.');
    }
    requireOverrides(confirmed, warnings);
    return admitExternalBucketDelete(pool, boss, actor, bucketsPort, resource.id, {
      requestId: randomUUID(), bucketNameConfirmation: input.nameConfirmation,
      expectedIdentity: observation.identity, expectedMetageneration: observation.metageneration,
      externalWriteConfirmed: true, emptyBeforeDelete: input.deleteObjects, protectedEnvironmentConfirmations: [],
      confirmOverrides: [...confirmed],
    }, enqueue);
  }

  async function requestDirect(resource: ExternalResource, input: ExternalResourceDeleteRequest, confirmed: ReadonlySet<OverrideCode>) {
    if (!isDirect(resource.resourceType)) throw new ExternalResourceNotFound('External Resource not found.');
    const resourceType = resource.resourceType;
    const replica = replicaOf(resource);
    return transaction(pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`external-resource-delete/${organizationId}/${resource.id}`]);
      // The row and its project, as they are now (the project may have been disconnected since the read).
      const { rowCount: present } = await client.query(`SELECT 1 FROM external_resources er
        JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (er.organization_id, er.cloud_target_id)
        WHERE er.organization_id = $1 AND er.id = $2 AND er.native_name = $3 AND ct.disconnected_at IS NULL
        FOR UPDATE OF er`, [organizationId, resource.id, resource.nativeName]);
      if (!present) throw new ExternalResourceNotFound('External Resource not found.');
      const blocker = await deleteBlocker(client, organizationId, resource);
      if (blocker) throw new ExternalResourceDeleteError(blocker.code, blocker.message);

      const accepted = requireOverrides(confirmed, await deleteWarnings(client, organizationId, resource, input.backup));
      if (input.nameConfirmation === null) throw nameRequired(resource);
      if (resourceType === 'database' && !replica && !input.backup) {
        throw new DatabaseDeleteRequestError('backup_choice_required',
          'Choose what happens to the data: keep a final backup (and for how many days), or delete without a final backup.');
      }
      const backup = resourceType === 'database' && !replica ? input.backup : null;
      const confirmedOverrides = accepted.map(warning => warning.code);
      const operationId = randomUUID();
      const parameters = {
        projectId: resource.projectId, resourceType, region: resource.region, nameConfirmation: resource.nativeName,
        ...(backup ? { backup } : {}), ...(replica ? { replicaOf: replica } : {}),
        authorization: { actor: actor.actor, confirmedOverrides },
      };
      const preview = backup
        ? `Delete ${resource.nativeName} from Google Cloud. ${describeDeletionBackup(resource.nativeName, backup)}`
        : `Delete ${resource.nativeName} from Google Cloud.`;
      await client.query(`INSERT INTO operations
        (organization_id, id, operation_type, ownership, resource_id, resource_name, cloud_target_id, status, preview_summary,
         parameters, confirmed_at, started_by_kind, started_by_details)
        VALUES ($1, $2, $3, 'external', $4, $5, $6, 'queued', $7, $8, clock_timestamp(), 'operator', $9)`,
      [organizationId, operationId, EXTERNAL_RESOURCE_DELETE_OPERATION, resource.id, resource.nativeName, resource.cloudTargetId,
        preview, parameters, startedByDetails(startedByOperator(actor))]);
      await audit(client, organizationId, resource.cloudTargetId, actor.actor, 'requested', {
        operationId, correlationId: operationId, resourceType, resourceName: resource.nativeName, region: resource.region,
        projectId: resource.projectId, ownership: 'external', confirmedWarnings: accepted, acceptedOverrides: confirmedOverrides,
        ...(backup ? { databaseBackup: backup } : {}),
      });
      await enqueue(client, boss, organizationId, operationId);
      return operationId;
    });
  }
}

/**
 * Worker side: deletes the resource in Google as the signed-in account, then removes the discovered
 * record so it leaves Soldeck's lists at once. Deleting is idempotent (a resource that is already
 * gone counts as deleted), so a run that lost its worker simply starts again.
 */
export async function runExternalResourceDeleteOperation(pool: Pool, port: GoogleResourceDeletionPort | undefined,
  operation: ExternalResourceDeleteOperation, leaseToken: string) {
  const { organizationId, id, cloudTargetId, resourceId, resourceName } = operation;
  const keys = [organizationId, id];
  const parameters = operation.parameters as {
    projectId?: string; resourceType?: string; region?: string; nameConfirmation?: string;
    backup?: DatabaseDeletionBackup; replicaOf?: string; authorization?: { actor?: string; confirmedOverrides?: string[] };
  };
  const heartbeat = setInterval(() => {
    void pool.query(`UPDATE operations SET worker_lease_expires_at = clock_timestamp() + interval '120 seconds'
      WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $3
        AND worker_lease_expires_at > clock_timestamp() AND status = 'running'`, [...keys, leaseToken]).catch(() => {});
  }, 30_000);
  heartbeat.unref();

  const fenced = <T>(run: (client: PoolClient) => Promise<T>) => transaction(pool, async client => {
    await lockOperationLease(client, organizationId, id, leaseToken);
    return run(client);
  });
  const details = {
    operationId: id, correlationId: id, resourceType: parameters.resourceType, resourceName, region: parameters.region,
    projectId: parameters.projectId, ownership: 'external', acceptedOverrides: parameters.authorization?.confirmedOverrides ?? [],
    ...(parameters.backup ? { databaseBackup: parameters.backup } : {}),
  };
  const fail = (message: string, logs: string[] = []) => fenced(async client => {
    await client.query(`UPDATE operations SET status = 'failed', completed_at = clock_timestamp(), error_message = $3, logs = $4,
        worker_lease_token = NULL, worker_lease_expires_at = NULL, reconcile_after = NULL, reconciliation = NULL
      WHERE organization_id = $1 AND id = $2`, [...keys, message, logs]);
    await audit(client, organizationId, cloudTargetId, 'operations worker', 'failed', { ...details, errorMessage: message });
  });

  try {
    const { projectId, resourceType, region } = parameters;
    if (!projectId || typeof region !== 'string' || !resourceType || !isDirect(resourceType) ||
        parameters.nameConfirmation !== resourceName || typeof parameters.authorization?.actor !== 'string') {
      await fail('The recorded deletion request is incomplete. Start the deletion again.');
      return;
    }
    const { rows: [target] } = await pool.query<{ connected: boolean }>(`SELECT disconnected_at IS NULL AS connected
      FROM cloud_targets WHERE organization_id = $1 AND id = $2 AND project_id = $3`, [organizationId, cloudTargetId, projectId]);
    if (!target?.connected) {
      await fail('The project was disconnected before the deletion ran. Connect it and delete again.');
      return;
    }
    if (!port) {
      await fail('Soldeck cannot reach Google Cloud from this worker. Nothing was deleted.');
      return;
    }

    let deletion;
    try {
      deletion = await port.deleteResourceInGoogleAsUser({ projectId, resourceType, nativeName: resourceName, region },
        { backup: parameters.backup, replicaOf: parameters.replicaOf ?? null });
    } catch (error) {
      // Google's own reason when it gave one. Anything else leaves the outcome unknown to Soldeck:
      // deleting again is safe, because a resource that is already gone counts as deleted.
      await fail(error instanceof GoogleResourceDeletionError ? error.message
        : `Soldeck could not finish deleting ${resourceName}. Check it in Google Cloud, then delete it again.`);
      return;
    }

    const finalBackup = parameters.backup?.mode === 'final_backup' && !deletion.alreadyGone
      ? { retentionDays: parameters.backup.retentionDays, keepExistingBackups: parameters.backup.keepExistingBackups } : null;
    const result: ExternalResourceDeleteResult = {
      deleted: { resourceType, name: resourceName, region, projectId }, alreadyGone: deletion.alreadyGone, finalBackup,
    };
    await fenced(async client => {
      // The discovered record goes with the resource, so the lists are right before the next sync.
      await client.query(`DELETE FROM external_resources
        WHERE organization_id = $1 AND cloud_target_id = $2 AND resource_type = $3 AND region = $4 AND native_name = $5`,
      [organizationId, cloudTargetId, resourceType, region, resourceName]);
      await client.query(`UPDATE operations SET status = 'succeeded', completed_at = clock_timestamp(), result = $3, logs = $4,
          error_message = NULL, worker_lease_token = NULL, worker_lease_expires_at = NULL, reconcile_after = NULL, reconciliation = NULL
        WHERE organization_id = $1 AND id = $2`, [...keys, result, deletion.logs]);
      await audit(client, organizationId, cloudTargetId, 'operations worker', 'succeeded', {
        ...details, externalResourceId: resourceId, deleted: result.deleted, alreadyGone: deletion.alreadyGone, finalBackup,
      });
    });
  } finally {
    clearInterval(heartbeat);
  }
}
