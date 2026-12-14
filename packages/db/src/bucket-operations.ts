import { randomUUID } from 'node:crypto';
import { startedByDetails, startedByOperator } from '../../core/src/started-by';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import { isUuid } from '../../core/src/applications';
import type { ActorContext } from '../../core/src/actor';
import {
  BucketError, RETENTION_LOCKED_DELETE_MESSAGE, parseExternalBucketDeleteRequest, parseManagedBucketDeleteRequest,
  type BucketDeleteProgress, type BucketObjectVersion, type BucketsPort,
  type ExternalBucketDeleteRequest,
} from '../../core/src/buckets';
import { notCreatedBySoldeckWarning } from '../../core/src/external-resources';
import type { OperationRecord } from '../../core/src/operations';
import {
  CONFIRMATION_REQUIRED_CODE, OVERRIDE_CODES, requireOverrides, splitConfirmOverrides, type OverridableWarning, type OverrideCode,
} from '../../core/src/overrides';
import type { SystemResourceConfig } from '../../core/src/system-resources';
import { hiddenTargetsOf, refuseHidden } from './project-reach';
import { systemResourceConfig } from './state-location';
import {
  MANAGED_BUCKET_ALIAS_WARNING, bucketLockKey, bucketProjectEnvironments, findBucket, foreignInstallBucketWarning,
  hasActiveBucketOperation, hasConflictingBucketChanges, hasManagedBucketAlias, isSoldeckStateObject, lockBucketProject,
  observeBucket, protectedAliasesWarning, soldeckStateWarning, systemBucketWarning, type BucketRecord,
} from './buckets';
import { HOLDS_SOLDECK_STATE_REFUSAL } from '../../core/src/system-resources';
import { bucketOperationTypesSql } from './migrations/036-bucket-operations';
import { lockOperationLease } from './operation-provider-steps';
import { queuedBehindChanges, waitBrieflyForLocks, type ChangeQueueScope } from './change-queue';

const SLICE_MS = 30_000;
const DEADLINE_MS = 24 * 60 * 60 * 1000;
const MAX_TRANSIENT_RETRIES = 8;

type Enqueue = (client: PoolClient, boss: PgBoss, organizationId: string, operationId: string, startAfter?: Date) => Promise<void>;
type BucketOperation = OperationRecord & { operationType: 'bucket_delete' | 'bucket_empty_and_delete' };

export function isBucketOperation(operation: OperationRecord): operation is BucketOperation {
  return operation.operationType === 'bucket_delete' || operation.operationType === 'bucket_empty_and_delete';
}

async function transaction<T>(client: PoolClient, run: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    const result = await run();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function audit(client: PoolClient, organizationId: string, targetId: string, actor: string,
  action: BucketOperation['operationType'], outcome: 'requested' | 'succeeded' | 'failed' | 'unknown', details: object) {
  await client.query(`INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
    VALUES ($1, $2, $3, $4, $5, $6)`, [organizationId, targetId, actor, action, outcome, details]);
}

async function lockProjectTargets(client: PoolClient, projectId: string) {
  await lockBucketProject(client, projectId);
  await client.query(`SELECT id FROM cloud_targets WHERE project_id = $1 ORDER BY organization_id, id FOR NO KEY UPDATE`, [projectId]);
}

/** One warning per code (the first message wins), so the user is asked once per kind. */
function uniqueWarnings(warnings: ReadonlyArray<OverridableWarning | null | undefined>) {
  const byCode = new Map<OverrideCode, OverridableWarning>();
  for (const warning of warnings) if (warning && !byCode.has(warning.code)) byCode.set(warning.code, warning);
  return [...byCode.values()];
}

/**
 * The project-wide part of a deletion's checks: a structural change or teardown running in the
 * project stays a hard refusal; an Environment that also manages this bucket (`in_use`) and
 * Protected Environments in the project (`protected_environment`) are warnings.
 */
async function projectChecks(client: PoolClient, organizationId: string, projectId: string,
  bucketName: string, input: ExternalBucketDeleteRequest) {
  const environments = await bucketProjectEnvironments(client, projectId, true);
  if (await hasConflictingBucketChanges(client, projectId)) {
    throw new BucketError('resource_busy', 'A structural change or teardown is active in the project.');
  }
  const warnings = [
    await hasManagedBucketAlias(client, projectId, bucketName)
      ? { code: 'in_use', message: MANAGED_BUCKET_ALIAS_WARNING } satisfies OverridableWarning : null,
    protectedAliasesWarning(environments, organizationId, input.protectedEnvironmentConfirmations),
  ];
  const protectedEnvironments = environments.filter(environment => environment.protectionTier === 'protected')
    .map(({ id, name }) => ({ id, name }));
  return { warnings, protectedEnvironments };
}

/** Text of the `not_empty` warning for emptying a bucket that has (or may have) objects. */
export const NON_EMPTY_BUCKET_WARNING = 'This bucket is not empty. Emptying it deletes every object in it, older versions included.';
export const UNLISTED_BUCKET_WARNING = 'Soldeck could not list what is in this bucket. Emptying it deletes everything in it.';

function validateMetadata(metadata: Awaited<ReturnType<BucketsPort['readBucket']>>, input: ExternalBucketDeleteRequest, running = false) {
  const { identity } = metadata;
  const expected = input.expectedIdentity;
  if (identity.projectId !== expected.projectId || identity.projectNumber !== expected.projectNumber ||
      identity.bucketName !== expected.bucketName || identity.timeCreated !== expected.timeCreated) {
    throw new BucketError('identity_changed', 'The bucket identity changed.', 412);
  }
  if (metadata.metageneration !== input.expectedMetageneration) {
    throw new BucketError('metageneration_changed', 'The bucket metadata changed.', 412);
  }
  // At request time nothing was deleted yet; while the deletion runs, a lock added meanwhile may have stopped it after some files.
  if (metadata.retentionPolicy?.isLocked) {
    throw new BucketError('retention_locked', running
      ? 'This bucket now has a locked retention policy, so Google Cloud will not delete the files still under retention. The deletion stopped here; files deleted before this point are gone. Delete the bucket in the Google Cloud console once every file is past its retention time.'
      : RETENTION_LOCKED_DELETE_MESSAGE);
  }
}

function validateTarget(bucket: BucketRecord, projectId: string, bucketName: string, targetId?: string) {
  if (bucket.disconnected) throw new BucketError('target_disconnected', 'Connect the project first.');
  if (bucket.projectId !== projectId || bucket.bucketName !== bucketName || (targetId && targetId !== bucket.targetId)) {
    throw new BucketError('identity_changed', 'The bucket identity changed.', 412);
  }
}

/**
 * Admits "Delete bucket" for a bucket Soldeck did not create. The typed bucket name stays required.
 * Soldeck's own buckets, Soldeck state found inside, another install's bucket, an Environment that
 * manages it, Protected Environments and emptying a non-empty bucket are warnings (round 17), asked
 * once together; the accepted codes are stored in `authorization.confirmedOverrides` so the worker
 * re-checks against them.
 */
export function admitExternalBucketDelete(pool: Pool, boss: PgBoss, actor: ActorContext, port: BucketsPort,
  id: string, raw: unknown, enqueue: Enqueue, configured?: SystemResourceConfig) {
  // While another change holds the project row the request answers `waiting_for_change` (change-queue.ts).
  const queue: ChangeQueueScope = { organizationId: actor.organizationId, hiddenCloudTargetIds: hiddenTargetsOf(actor) };
  return queuedBehindChanges(pool, queue, () => admitExternalBucketDeleteNow(pool, boss, actor, port, id, raw, enqueue, configured, queue));
}

async function admitExternalBucketDeleteNow(pool: Pool, boss: PgBoss, actor: ActorContext, port: BucketsPort,
  id: string, raw: unknown, enqueue: Enqueue, configured: SystemResourceConfig | undefined, queue: ChangeQueueScope) {
  const { body, confirmed } = splitConfirmOverrides(raw);
  const input = parseExternalBucketDeleteRequest(body);
  const missing = () => new BucketError('not_found', 'Bucket was not found.', 404);
  if (!isUuid(id)) throw missing();
  const { organizationId } = actor;
  const hidden = hiddenTargetsOf(actor);
  const client = await pool.connect();
  try {
    const systemConfig = configured ?? await systemResourceConfig(client, { hiddenCloudTargetIds: hidden });
    return await transaction(client, async () => {
      await waitBrieflyForLocks(client);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`bucket-request/${organizationId}/${input.requestId}`]);
      const { rows: [previous] } = await client.query<{ operationId: string; matches: boolean }>(`
        SELECT id AS "operationId",
          resource_id::text = $3 AND parameters - 'authorization' - 'projectId' = $4::jsonb AS matches
        FROM operations WHERE organization_id = $1 AND parameters->>'requestId' = $2
          AND operation_type IN ${bucketOperationTypesSql}
      `, [organizationId, input.requestId, id.toLowerCase(), JSON.stringify(input)]);
      if (previous) {
        if (!previous.matches) throw new BucketError('request_conflict', 'This request ID was already used with a different payload.');
        // The earlier request of a bucket the account cannot reach any more is not shown either.
        await refuseHidden(client, actor, id, missing);
        return previous.operationId;
      }

      const initial = await findBucket(client, organizationId, 'external', id, hidden);
      const { projectId, bucketName } = initial;
      queue.projectId = projectId;
      parseManagedBucketDeleteRequest({ bucketNameConfirmation: input.bucketNameConfirmation }, bucketName);
      const { rows: [lock] } = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired', [bucketLockKey(bucketName)]);
      if (!lock.acquired) throw new BucketError('resource_busy', 'A change is already active for this bucket.');
      await lockProjectTargets(client, projectId);
      const bucket = await findBucket(client, organizationId, 'external', id, hidden);
      validateTarget(bucket, input.expectedIdentity.projectId, input.expectedIdentity.bucketName, initial.targetId);
      const project = await projectChecks(client, organizationId, projectId, bucketName, input);
      if (await hasActiveBucketOperation(client, bucketName)) {
        throw new BucketError('resource_busy', 'A deletion is already active for this bucket.');
      }

      const observation = await observeBucket(port, projectId, bucketName);
      validateMetadata(observation, input);
      // Google refuses to delete a bucket with objects in it: deleting without emptying needs an empty bucket.
      if (!input.emptyBeforeDelete && observation.objects.hasObjects !== false) {
        throw new BucketError(observation.objects.hasObjects ? 'bucket_not_empty' : 'object_listing_unavailable',
          'Deleting without emptying requires a verified empty bucket.', observation.objects.hasObjects ? 409 : 502);
      }
      // The one caller (`external-resource-deletion.ts`) asks `not_created_by_soldeck` with every other
      // warning before it admits, and sets `externalWriteConfirmed` (required above); it is recorded here.
      const accepted = requireOverrides(new Set<string>([...confirmed, 'not_created_by_soldeck']), uniqueWarnings([
        notCreatedBySoldeckWarning(initial.foreignInstall),
        systemBucketWarning(initial, systemConfig),
        systemBucketWarning({ projectId, bucketName, labels: observation.labels }, systemConfig),
        // The worker checks Soldeck state again before it deletes anything.
        await soldeckStateWarning(port, { projectId, bucketName }),
        foreignInstallBucketWarning(initial),
        foreignInstallBucketWarning({ labels: observation.labels }),
        ...project.warnings,
        input.emptyBeforeDelete && observation.objects.hasObjects !== false
          ? { code: 'not_empty', message: observation.objects.hasObjects ? NON_EMPTY_BUCKET_WARNING : UNLISTED_BUCKET_WARNING } : null,
      ]));
      const operationId = randomUUID();
      const operationType = input.emptyBeforeDelete ? 'bucket_empty_and_delete' : 'bucket_delete';
      const authorization = {
        actor: actor.actor, targetId: bucket.targetId, protectedEnvironments: project.protectedEnvironments,
        confirmedOverrides: accepted.map(warning => warning.code),
      };
      await client.query(`INSERT INTO operations
        (organization_id, id, operation_type, ownership, resource_id, resource_name, cloud_target_id, status, parameters, confirmed_at,
         started_by_kind, started_by_details)
        VALUES ($1, $2, $3, 'external', $4, $5, $6, 'queued', $7, clock_timestamp(), 'operator', $8)`,
      [organizationId, operationId, operationType, id, bucketName, bucket.targetId, { ...input, projectId, authorization },
        startedByDetails(startedByOperator(actor))]);
      await audit(client, organizationId, bucket.targetId, actor.actor, operationType, 'requested', {
        operationId, correlationId: operationId, bucketName, identity: observation.identity, authorization,
        expectedMetageneration: input.expectedMetageneration, confirmedWarnings: accepted,
      });
      await enqueue(client, boss, organizationId, operationId);
      return operationId;
    });
  } finally {
    client.release();
  }
}

type Batch = { remaining: BucketObjectVersion[] };
type Progress = BucketDeleteProgress & { pageToken?: string; transientRetries?: number };

function isTransientBucketFailure(error: unknown) {
  return error instanceof BucketError ? error.code === 'provider_unavailable' || error.code === 'provider_timeout' :
    error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

const blockedObject = (item: BucketObjectVersion) => {
  if (item.eventBasedHold || item.temporaryHold) return new BucketError('object_hold', 'An object has an active hold.');
  if (Date.parse(item.retentionExpirationTime ?? '') > Date.now()) return new BucketError('retention_blocked', 'An object is still under retention.');
};

export async function runBucketOperation(pool: Pool, boss: PgBoss, port: BucketsPort | undefined,
  operation: BucketOperation, leaseToken: string, enqueue: Enqueue,
  configured?: SystemResourceConfig) {
  const systemConfig = configured ?? await systemResourceConfig(pool, { hiddenCloudTargetIds: null });
  const { organizationId, id, resourceId, resourceName: bucketName, cloudTargetId, operationType } = operation;
  const { authorization: rawAuthorization, projectId: storedProject, ...payload } = operation.parameters;
  const input = payload as unknown as ExternalBucketDeleteRequest;
  const authorization = rawAuthorization as { actor?: string; targetId?: string; confirmedOverrides?: unknown } | undefined;
  // Warnings the user accepted when the deletion was admitted. Anything else found now stops it.
  const accepted = new Set((Array.isArray(authorization?.confirmedOverrides) ? authorization.confirmedOverrides : [])
    .filter((code): code is OverrideCode => (OVERRIDE_CODES as readonly unknown[]).includes(code)));
  const requireAccepted = (warnings: ReadonlyArray<OverridableWarning | null | undefined>) => {
    const pending = uniqueWarnings(warnings).filter(warning => !accepted.has(warning.code));
    if (pending.length) {
      throw new BucketError(CONFIRMATION_REQUIRED_CODE, `${pending.map(warning => warning.message).join(' ')} `
        + 'This was not confirmed when the deletion was requested, so Soldeck stopped. Start the deletion again to confirm it.', 409);
    }
  };
  const projectId = input.expectedIdentity.projectId;
  const target = { projectId, bucketName };
  const signal = AbortSignal.timeout(SLICE_MS);
  const deadline = Date.parse(operation.createdAt) + DEADLINE_MS;
  const keys = [organizationId, id];
  const client = await pool.connect();
  const lockKey = bucketLockKey(bucketName);
  let locked = false;
  let discardClient = false;
  let finalIntent = false;
  let finalRequestDenied = false;
  // Set once this invocation has listed the Soldeck state prefixes and found nothing.
  let stateChecked = false;
  const progress: Progress = {
    phase: 'validating', deletedGenerationCount: 0, deletedBytes: '0', partialDeletion: false,
    errorCode: null, ...operation.result,
  };

  const fenced = <T>(run: () => Promise<T>) => transaction(client, async () => {
    await lockOperationLease(client, organizationId, id, leaseToken);
    return run();
  });

  async function saveStep(key: string, snapshot: object, state: 'submitted' | 'succeeded') {
    await client.query(`INSERT INTO operation_provider_steps
      (organization_id, operation_id, step_key, attempt_id, state, submission_started_at, terminal_snapshot)
      VALUES ($1, $2, $3, $4, $5, clock_timestamp(), $6)
      ON CONFLICT (organization_id, operation_id, step_key) DO UPDATE
        SET state = EXCLUDED.state, terminal_snapshot = EXCLUDED.terminal_snapshot, updated_at = clock_timestamp()`,
    [...keys, key, leaseToken, state, snapshot]);
  }

  async function validateLive(allowMissing = false) {
    // Defence in depth: an operation queued before system buckets were recognised (or by any other
    // path) touches one only when the user accepted that warning. Checked before every deletion.
    requireAccepted([systemBucketWarning({ projectId, bucketName, labels: null }, systemConfig)]);
    if (!port) throw new BucketError('provider_unavailable', 'Cloud Storage adapter is unavailable.', 503);
    await lockProjectTargets(client, projectId);
    // Discovery may remove this alias between slices. The target and approved identity remain the authority.
    const { rows: [connectedTarget] } = await client.query<{ connected: boolean }>(`
      SELECT disconnected_at IS NULL AS connected FROM cloud_targets
      WHERE organization_id = $1 AND id = $2 AND project_id = $3`, [organizationId, cloudTargetId, projectId]);
    if (!connectedTarget?.connected) throw new BucketError('target_disconnected', 'Connect the project first.');
    try {
      // The worker acts for no account: the bucket is checked whoever can reach its project now.
      const stored = await findBucket(client, organizationId, 'external', resourceId, null);
      validateTarget(stored, projectId, bucketName, cloudTargetId);
      requireAccepted([foreignInstallBucketWarning(stored)]);
    } catch (error) {
      if (!(error instanceof BucketError) || error.code !== 'not_found') throw error;
    }
    const project = await projectChecks(client, organizationId, projectId, bucketName, input);
    requireAccepted(project.warnings);
    if (typeof authorization?.actor !== 'string' || authorization.targetId !== cloudTargetId ||
        storedProject !== projectId || input.externalWriteConfirmed !== true || input.bucketNameConfirmation !== bucketName) {
      throw new BucketError('invalid_authorization', 'The recorded deletion request is incomplete. Start the deletion again.', 409);
    }
    try {
      const live = await port.readBucket(target, signal);
      requireAccepted([
        foreignInstallBucketWarning({ labels: live.labels }),
        systemBucketWarning({ projectId, bucketName, labels: live.labels }, systemConfig),
      ]);
      validateMetadata(live, input, true);
      // The content check for Soldeck state (any install's) before this invocation deletes any
      // object or the bucket. Never after the final delete was submitted.
      if (!stateChecked && !finalIntent) {
        requireAccepted([await soldeckStateWarning(port, target, signal)]);
        stateChecked = true;
      }
      return true;
    } catch (error) {
      if (allowMissing && error instanceof BucketError && error.code === 'bucket_missing') return false;
      throw error;
    }
  }

  async function finish(error?: BucketError) {
    await fenced(async () => {
      if (!error) {
        await lockProjectTargets(client, projectId);
        await saveStep('bucket-delete', {}, 'succeeded');
        await client.query(`INSERT INTO bucket_discovery_tombstones (project_id, bucket_name, deleted_at)
          VALUES ($1, $2, clock_timestamp()) ON CONFLICT (project_id, bucket_name)
          DO UPDATE SET deleted_at = EXCLUDED.deleted_at`, [projectId, bucketName]);
        await client.query(`DELETE FROM external_resources er USING cloud_targets ct
          WHERE (ct.organization_id, ct.id) = (er.organization_id, er.cloud_target_id)
            AND ct.project_id = $1 AND er.native_name = $2 AND er.resource_type = 'bucket'`, [projectId, bucketName]);
      }
      delete progress.pageToken;
      delete progress.transientRetries;
      Object.assign(progress, { phase: error ? progress.phase : 'verifying',
        partialDeletion: !!error && progress.partialDeletion, errorCode: error?.code ?? null });
      await client.query(`UPDATE operations SET status = $3, completed_at = clock_timestamp(),
        result = $4, error_message = $5, worker_lease_token = NULL, worker_lease_expires_at = NULL,
        reconcile_after = NULL, reconciliation = NULL WHERE organization_id = $1 AND id = $2`,
      [...keys, error ? 'failed' : 'succeeded', progress, error?.message ?? null]);
      await audit(client, organizationId, cloudTargetId, 'operations worker', operationType, error ? 'failed' : 'succeeded', {
        operationId: id, correlationId: id, bucketName, identity: input.expectedIdentity, authorization,
        expectedMetageneration: input.expectedMetageneration, ...progress,
      });
    });
  }

  async function defer(delayMs: number, unknown = false) {
    const startAfter = new Date(Date.now() + delayMs);
    await fenced(async () => {
      const reconciliation = unknown ? {
        state: 'submission_unknown', nextAttemptAt: startAfter.toISOString(),
        message: 'Cloud Storage deletion outcome is not yet verified.',
      } : null;
      await client.query(`UPDATE operations SET result = $3, reconcile_after = $4, reconciliation = $5,
        worker_lease_token = NULL, worker_lease_expires_at = NULL WHERE organization_id = $1 AND id = $2`,
      [...keys, progress, startAfter, reconciliation]);
      if (unknown && operation.reconciliation?.state !== 'submission_unknown') {
        await audit(client, organizationId, cloudTargetId, 'operations worker', operationType, 'unknown', {
          operationId: id, correlationId: id, bucketName, identity: input.expectedIdentity, authorization,
          expectedMetageneration: input.expectedMetageneration, ...progress,
        });
      }
      await enqueue(client, boss, organizationId, id, startAfter);
    });
  }

  try {
    requireAccepted([systemBucketWarning({ projectId, bucketName, labels: null }, systemConfig)]);
    const result = await client.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired', [lockKey]);
    locked = result.rows[0].acquired;
    if (!locked) return await defer(1_000, operation.reconciliation?.state === 'submission_unknown');

    const { rows } = await client.query<{ key: string; snapshot: Batch }>(`
      SELECT step_key AS key, terminal_snapshot AS snapshot FROM operation_provider_steps
      WHERE organization_id = $1 AND operation_id = $2 AND state = 'submitted'
        AND step_key IN ('bucket-delete', 'bucket-batch')`, keys);
    finalIntent = rows.some(row => row.key === 'bucket-delete');
    if (Date.now() >= deadline) {
      return await finish(new BucketError(finalIntent ? 'delete_outcome_unknown' : 'deadline_exceeded',
        finalIntent ? 'Cloud Storage deletion could not be verified before the deadline.' : 'The bucket deletion deadline expired.'));
    }
    if (!port) throw new BucketError('provider_unavailable', 'Cloud Storage adapter is unavailable.', 503);

    if (operationType === 'bucket_empty_and_delete' && !finalIntent) {
      progress.phase = 'emptying';
      let batch = rows.find(row => row.key === 'bucket-batch')?.snapshot;
      if (!batch) {
        const page = await fenced(async () => {
          await validateLive();
          return port.listObjectVersions(target, { maxResults: 100, pageToken: progress.pageToken, signal });
        });
        if (page.items.length > 100) throw new BucketError('provider_error', 'Object page exceeded its requested limit.', 502);
        if (!page.items.length && page.nextPageToken) {
          progress.pageToken = page.nextPageToken;
          return await defer(1_000);
        }
        if (page.items.length) {
          batch = { remaining: page.items };
          await fenced(() => saveStep('bucket-batch', batch!, 'submitted'));
        } else if (progress.pageToken) {
          delete progress.pageToken;
        }
      }
      if (batch) {
        const held = batch.remaining.map(blockedObject).find(Boolean);
        if (held) throw held;
        if (batch.remaining.some(item => isSoldeckStateObject(item.name))) {
          requireAccepted([{ code: 'state_bucket', message: HOLDS_SOLDECK_STATE_REFUSAL }]);
        }
        while (batch.remaining.length && !signal.aborted && Date.now() < deadline) {
          const selected = batch.remaining.slice(0, 5);
          const failure = await fenced(async () => {
            await validateLive();
            signal.throwIfAborted();
            if (Date.now() >= deadline) throw new BucketError('deadline_exceeded', 'The bucket deletion deadline expired.');
            const settled = await Promise.allSettled(selected.map(item => port.deleteObjectVersion(target, item, signal)));
            const unsuccessful = selected.filter((_, index) => settled[index].status === 'rejected');
            const completed = selected.filter((_, index) => settled[index].status === 'fulfilled');
            progress.deletedGenerationCount += completed.length;
            progress.deletedBytes = completed.reduce((sum, item) => sum + BigInt(item.size), BigInt(progress.deletedBytes)).toString();
            const failed = settled.filter(outcome => outcome.status === 'rejected');
            progress.partialDeletion ||= completed.length > 0 || failed.some(outcome => isTransientBucketFailure(outcome.reason));
            progress.errorCode = null;
            if (!unsuccessful.length) delete progress.transientRetries;
            batch.remaining = [...unsuccessful, ...batch.remaining.slice(selected.length)];
            await saveStep('bucket-batch', batch, batch.remaining.length ? 'submitted' : 'succeeded');
            await client.query('UPDATE operations SET result = $3 WHERE organization_id = $1 AND id = $2', [...keys, progress]);
            return failed.find(outcome => !isTransientBucketFailure(outcome.reason)) ?? failed[0];
          });
          if (failure) throw failure.reason;
        }
        delete progress.pageToken;
        return await defer(1_000);
      }
    }

    progress.phase = finalIntent ? 'verifying' : 'deleting_bucket';
    if (!finalIntent) {
      await fenced(async () => {
        await validateLive();
        await saveStep('bucket-delete', {}, 'submitted');
        await client.query('UPDATE operations SET result = $3 WHERE organization_id = $1 AND id = $2', [...keys, progress]);
      });
      finalIntent = true;
    }

    const verified = await fenced(async () => {
      if (!await validateLive(true)) return true;
      if (Date.now() >= deadline || signal.aborted) return false;
      try {
        await port.deleteBucket(target, input.expectedMetageneration, signal);
        return true;
      } catch (error) {
        if (!(error instanceof BucketError)) throw error;
        if (error.code === 'bucket_missing' || error.code === 'provider_unavailable' || error.code === 'provider_timeout') {
          progress.errorCode = error.code;
          return false;
        }
        if (error.code === 'provider_permission_denied') {
          finalRequestDenied = true;
          throw error;
        }
        if (operationType === 'bucket_empty_and_delete' && error.code === 'bucket_not_empty') {
          // A definitive nonempty response means this invocation did not delete the live bucket.
          await saveStep('bucket-delete', {}, 'succeeded');
          finalIntent = false;
          progress.phase = 'emptying';
          progress.errorCode = null;
          return false;
        }
        throw error;
      }
    });
    if (verified) await finish();
    else {
      if (finalIntent) progress.phase = 'verifying';
      await defer(finalIntent ? 5_000 : 1_000, finalIntent);
    }
  } catch (error) {
    const failure = error instanceof BucketError ? error :
      error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
        ? new BucketError('provider_timeout', 'Cloud Storage request timed out.', 504)
        : null;
    if (!failure) throw error;
    progress.errorCode = failure.code;
    const transient = isTransientBucketFailure(failure);
    if (finalIntent && (transient || (!finalRequestDenied && failure.code === 'provider_permission_denied'))) {
      progress.phase = 'verifying';
      await defer(5_000, true);
    } else if (transient && (progress.transientRetries ?? 0) < MAX_TRANSIENT_RETRIES) {
      progress.transientRetries = (progress.transientRetries ?? 0) + 1;
      await defer(Math.min(5_000 * progress.transientRetries, 60_000));
    } else await finish(failure);
  } finally {
    try {
      if (locked) await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockKey]);
    } catch {
      discardClient = true;
    } finally {
      client.release(discardClient);
    }
  }
}

