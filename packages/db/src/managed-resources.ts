import {
  hasPhysicalCollision, isWebhookServiceName, physicalJobLockKey, webhookServiceNameWarning,
} from './physical-ownership';
import { createHash, randomUUID } from 'node:crypto';
import {
  BlueprintError, blueprintCost, blueprintHasPublicService, expandBlueprint, getBlueprintDefinition,
  parseBlueprintLaunchRequest, parseBlueprintPreviewRequest, type BlueprintLaunchResponse,
  type BlueprintPreviewResponse,
} from '../../core/src/blueprints';
import { checkBlueprintResources, isBlueprintMember, lockBlueprintResources } from './blueprints';
import { classifySystemResource, systemResourceWarning } from '../../core/src/system-resources';
import { requireOverrides, splitConfirmOverrides, type OverridableWarning } from '../../core/src/overrides';
import { costConfirmationWarning } from '../../core/src/cost-confirmation';
import { readInstallSettings } from './install-settings';
import { bucketLockKey, findBucket, hasActiveBucketOperation } from './buckets';
import { bucketCountsForAudit, bucketDeleteWarning, countBuckets, moreFilesThanAsked, type AuditedBucketFiles, type CountedBucket } from './bucket-deletion-contents';
import { BucketError, type BucketsPort } from '../../core/src/buckets';
import { findEveryJob } from './job-queue-store';
import { hiddenTargetsOf } from './project-reach';
import { systemResourceConfig } from './state-location';
import type { ChangeQueueScope } from './change-queue';
import { activeOwnershipStatuses } from './ownership-reservations';
import { adoptionSummaryForReader } from './resource-adoption';
import { assertEnvironmentNotInConflict } from './install-identity';
import { resolveExternalDatabaseIdentities } from './external-database-bindings';
import { isDeepStrictEqual } from 'node:util';
import type { FirstDeployEnd, FirstImageDeployIntent } from './deployments';
import { githubConnectionAccount, requireGitHubConnection } from './github-app-installations';
import { AuthorizationError, type ActorContext } from '../../core/src/actor';
import {
  DeploymentConflict, InvalidDeploymentConfig, isGitHubId, parseApprovedImageDigest, parseCommitSha,
  parseDeploymentSource, type DeploymentSourceConfig,
} from '../../core/src/deployments';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import { isUuid } from '../../core/src/applications';
import { databaseNameMatchesSql } from './database-targets';
import type { DatabaseSpec } from '../../core/src/managed-extras';
import {
  DatabaseDeleteRequestError, type DatabaseDeletionBackup, type DatabaseDeletionChoice,
} from '../../core/src/database-deletion';
import {
  EnvironmentLockedError, InvalidConfirmationError, InvalidManagedResource, type ChangeApproval,
  StructuralRecoveryConflictError, ManagedResourceNotFound, parseServiceSpec, serviceInvokers, authorizePublicAccess,
  exposureServiceFields, serviceExposure, withoutPlainEnv, withEnvNamesOnly, DEFAULT_SERVICE_EXPOSURE,
  type ServiceExposure, type ManagedResource, type ManagedResourceType, type StructuralChange,
  type StructuralRecoveryAccepted,
} from '../../core/src/managed-resources';
import {
  assertUnlocked, parseRecoveryRequest, notWaiting, lockWaitingChange, assertNoBoundSecretEnvClash,
  assertInvokersAreServices, assertNoSecretCleanup,
} from './internal/structural-change-checks';
import {
  STRUCTURAL_CHANGE_QUEUE, type TargetEnvironment, firstImageColumn, changeColumns, transaction, findEnvironment,
  findChange, changeConfirmedOverrides, appendAudit, enqueue, activeJobStates, reconcileStuckChanges,
  recoveryAuditDetails, forgetCallers,
} from './internal/structural-change-records';

/** `firstImage` of a new service (see `upsertService`), or undefined when the request has none. */
function parseFirstImageRequest(value: unknown): { image: string; confirmationText: unknown; promote: boolean } | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidManagedResource('Send the first image as { image, confirmationText, promote }.');
  }
  const { image, confirmationText, promote = false } = value as Record<string, unknown>;
  if (typeof promote !== 'boolean') throw new InvalidManagedResource('Choose whether the new revision gets traffic.');
  try {
    return { image: parseApprovedImageDigest(image), confirmationText, promote };
  } catch {
    throw new InvalidManagedResource('Enter an Artifact Registry image digest with a sha256 digest.');
  }
}

const resourceColumns = `id, organization_id AS "organizationId", environment_id AS "environmentId",
  resource_type AS "resourceType", name, compute_driver AS "computeDriver", spec, status,
  console_url AS "consoleUrl", created_at::text AS "createdAt", updated_at::text AS "updatedAt"`;
type StoredResource = ManagedResource & { appliedSpec: ManagedResource['spec'] | null };

export interface UpsertResourceOptions {
  /** Only a linked database-admin cutover rollout may bypass its own admin reservation. */
  bypassAdminMutationId?: string;
  /** Hold the planned structural change before apply until explicitly released by cutover approval. */
  holdAfterPlan?: boolean;
  /** Marks a linked post-SQL retry rollout as already approved with the database password switch-over. */
  preApprovedBy?: string;
  /** Extra details recorded on the `structural_plan_requested` audit entry (for example a database backup choice). */
  auditDetails?: object;
  /** Accepted "Are you sure?" warnings of the request (packages/core/src/overrides.ts). */
  confirmOverrides?: ReadonlySet<string>;
  /** The first image of a new service, read after the spec was checked (`upsertService`). */
  firstImage?: () => FirstImageDeployIntent | undefined;
  /**
   * Runs once every check that can refuse the request has passed, just before the resource is
   * recorded, and answers the spec to record. The only place a request may write to Google Cloud
   * (a Secret's new value): a refused request then leaves nothing in Google that Soldeck does not know.
   */
  writeAfterChecks?: (environment: TargetEnvironment, spec: object) => Promise<object>;
}

/**
 * `bucketsPort` counts a bucket's files again when the deletion of a bucket is approved
 * (`confirmChange`): a bucket that holds more files than when its deletion was asked asks again.
 */
export interface ManagedResourcesOptions {
  bucketsPort?: Pick<BucketsPort, 'listObjectVersions'>;
}

export function managedResources(pool: Pool, boss: PgBoss, scope: string | ActorContext, options: ManagedResourcesOptions = {}) {
  const organizationId = typeof scope === 'string' ? scope : scope.organizationId;
  const actorName = typeof scope === 'string' ? 'local operator' : scope.actor;
  /** Requests (a signed-in actor) answer `waiting_for_change`; internal callers (the workers) wait as before. */
  const requestQueue = (environmentId: string): ChangeQueueScope | undefined =>
    typeof scope === 'string' ? undefined : { organizationId, environmentId, hiddenCloudTargetIds: hiddenTargetsOf(scope) };
  async function withUnlockedEnvironment<T>(environmentId: string,
    run: (client: PoolClient, environment: TargetEnvironment) => Promise<T>,
    bypassAdminMutationId: string | undefined, confirmed: ReadonlySet<string> = new Set()) {
    // Reject an in-flight change before waiting for the Environment row lock.
    await findEnvironment(pool, scope, environmentId);
    await reconcileStuckChanges(pool, organizationId, environmentId);
    await assertUnlocked(pool, organizationId, environmentId, bypassAdminMutationId, true, confirmed);
    return transaction(pool, async client => {
      const environment = await findEnvironment(client, scope, environmentId, 'FOR UPDATE OF e');
      // Inside the transaction that inserts the change, so an accepted copied-database warning is recorded on it.
      await assertUnlocked(client, organizationId, environmentId, bypassAdminMutationId, true, confirmed);
      return run(client, environment);
    }, requestQueue(environmentId));
  }

  async function insertChange(client: PoolClient, environment: TargetEnvironment,
    resource: ManagedResource, action: StructuralChange['action'],
    heldForAdminMutationId?: string, preApprovedBy?: string) {
    const { rows: [change] } = await client.query<StructuralChange>(`INSERT INTO structural_changes
        (organization_id, environment_id, resource_id, action, status, held_for_admin_mutation_id, confirmed_at)
        VALUES ($1, $2, $3, $4, 'planning', $5, CASE WHEN $6::text IS NOT NULL THEN clock_timestamp() ELSE NULL END)
        RETURNING ${changeColumns}`, [organizationId, environment.id, resource.id, action, heldForAdminMutationId ?? null, preApprovedBy ?? null]);
    return change;
  }

  async function queueChange(client: PoolClient, environment: TargetEnvironment,
    resource: ManagedResource, action: StructuralChange['action'],
    heldForAdminMutationId?: string, preApprovedBy?: string, auditDetails?: object, firstImage?: FirstImageDeployIntent) {
    const change = await insertChange(client, environment, resource, action, heldForAdminMutationId, preApprovedBy);
    // The first deploy of a new service rides on its set-up change, and only the newest change of a
    // service that is not set up carries it: once the service is set up (also by a setup that failed
    // after it reached Google Cloud), a later change is an ordinary settings change and deploys nothing.
    let end: FirstDeployEnd = 'superseded';
    if (firstImage) {
      // A new request with its own image replaces one carried over from an earlier failed setup.
      await client.query(`UPDATE structural_changes SET github_deploy = $3 WHERE organization_id = $1 AND id = $2`,
        [organizationId, change.id, firstImage]);
      end = 'replaced';
    } else if (action === 'plan_apply' && resource.resourceType === 'service') {
      // Trying a failed setup again keeps its first deploy.
      const inherited = await client.query(`UPDATE structural_changes current SET github_deploy = previous.github_deploy - 'requestId'
        FROM (SELECT github_deploy, status, action FROM structural_changes
          WHERE organization_id = $1 AND resource_id = $2 AND id <> $3 ORDER BY created_at DESC, id DESC LIMIT 1) previous
        WHERE current.organization_id = $1 AND current.id = $3 AND previous.status = 'failed'
          AND previous.action = 'plan_apply' AND previous.github_deploy IS NOT NULL
          AND NOT (previous.github_deploy ? 'firstDeploymentId') AND NOT (previous.github_deploy ? 'ended')
          AND EXISTS (SELECT 1 FROM managed_resources r WHERE r.organization_id = $1 AND r.id = $2 AND r.applied_spec IS NULL)`,
      [organizationId, resource.id, change.id]);
      if (inherited.rowCount) end = 'handed_on';
    }
    // Earlier changes of the resource never deploy what they kept.
    await client.query(`UPDATE structural_changes SET github_deploy = github_deploy || jsonb_build_object('ended', $4::text)
      WHERE organization_id = $1 AND resource_id = $2 AND id <> $3 AND github_deploy IS NOT NULL
        AND NOT (github_deploy ? 'firstDeploymentId') AND NOT (github_deploy ? 'ended')`,
    [organizationId, resource.id, change.id, end]);
    const { rows: [carried] } = await client.query<{ firstImage: { image: string; promote: boolean } | null }>(
      `SELECT ${firstImageColumn} FROM structural_changes WHERE organization_id = $1 AND id = $2`, [organizationId, change.id]);
    await enqueue(client, boss, change, 'plan');
    await appendAudit(client, environment, change, actorName, 'structural_plan_requested', 'queued',
      action === 'destroy' ? { action, ...auditDetails } : {
        // Names of plain variables only: their values are configuration, not activity.
        spec: withEnvNamesOnly(resource.spec as Record<string, unknown>),
        ...auditDetails,
        // Applying this change also deploys this image (the preview says so too).
        ...(carried?.firstImage ? { firstImage: { image: carried.firstImage.image, promote: carried.firstImage.promote } } : {}),
        ...(heldForAdminMutationId ? { heldForAdminMutationId } : {}),
        ...(preApprovedBy ? { preApprovedBy } : {}),
      });
    return { resource, change };
  }

  /**
   * For the approval of a bucket's deletion: its files counted in Google Cloud now, and the
   * `not_empty` warning to ask again when it holds more than the request counted (recorded in the
   * request's audit entry, `bucketFiles`). Null when nothing needs asking, for any other change, and
   * where no Cloud Storage port is given (a worker).
   */
  async function bucketFilesSinceAsked(change: StructuralChange) {
    if (!options.bucketsPort || change.action !== 'destroy' || change.awaitingSetup) return null;
    let bucket;
    try {
      bucket = await findBucket(pool, organizationId, 'managed', change.resourceId,
        typeof scope === 'string' ? [] : hiddenTargetsOf(scope));
    } catch (error) {
      if (error instanceof BucketError && error.code === 'not_found') return null;
      throw error;
    }
    const { rows: [asked] } = await pool.query<{ bucketFiles: AuditedBucketFiles | null }>(`SELECT details->'bucketFiles' AS "bucketFiles"
      FROM audit_log WHERE organization_id = $1 AND action = 'structural_plan_requested' AND details->>'changeId' = $2
      ORDER BY id DESC LIMIT 1`, [organizationId, change.id]);
    const [counted] = await countBuckets(options.bucketsPort, bucket.projectId, [bucket.bucketName]);
    const warning = bucketDeleteWarning(counted!);
    if (!warning || !moreFilesThanAsked(asked?.bucketFiles ?? null, counted!)) return null;
    return {
      warning: { ...warning, message: `${warning.message} That is more than when you asked to delete it.` },
      counted: bucketCountsForAudit([counted!])[0]!,
    };
  }

  function assertConnected(environment: TargetEnvironment) {
    if (environment.disconnected) throw new InvalidManagedResource('Connect the project before changing Managed Resources.');
  }

  function requestChange(environmentId: string, action: StructuralChange['action'],
    prepare: (client: PoolClient, environment: TargetEnvironment) => Promise<ManagedResource>,
    onQueued?: (client: PoolClient, change: StructuralChange) => Promise<void>,
    options?: UpsertResourceOptions) {
    return withUnlockedEnvironment(environmentId, async (client, environment) => {
      assertConnected(environment);
      const heldForMutation = options?.holdAfterPlan ? options.bypassAdminMutationId : undefined;
      const resource = await prepare(client, environment);
      const result = await queueChange(
        client,
        environment,
        resource,
        action,
        heldForMutation,
        options?.holdAfterPlan ? undefined : options?.preApprovedBy,
        options?.auditDetails,
        options?.firstImage?.(),
      );
      await onQueued?.(client, result.change);
      return result;
    }, options?.bypassAdminMutationId, options?.confirmOverrides);
  }

  function permanentDeleteWarning(resource: Pick<ManagedResource, 'resourceType' | 'name'>): OverridableWarning {
    const kind = resource.resourceType === 'secret' ? 'secret' : resource.resourceType === 'job' ? 'job' : resource.resourceType;
    return {
      code: 'permanent_delete',
      message: resource.resourceType === 'secret'
        ? `This deletes the secret ${resource.name} and every version of it from Google Cloud. It cannot be undone.`
        : `This deletes the ${kind} ${resource.name} from Google Cloud. It cannot be undone.`,
    };
  }

  async function findRemovableResource(client: PoolClient, environmentId: string, resourceId: string,
    accepts: (resource: ManagedResource) => boolean) {
    if (!isUuid(resourceId)) throw new ManagedResourceNotFound('Managed Resource not found.');
    const { rows: [resource] } = await client.query<StoredResource>(`SELECT ${resourceColumns}, adoption, applied_spec AS "appliedSpec"
      FROM managed_resources WHERE organization_id = $1 AND environment_id = $2 AND id = $3
        AND released_at IS NULL AND (status <> 'healthy' OR applied_spec IS NOT NULL)`, [organizationId, environmentId, resourceId]);
    if (!resource || !accepts(resource)) throw new ManagedResourceNotFound('Managed Resource not found.');
    if (resource.adoption) throw new EnvironmentLockedError('Release the adopted Service first. It then shows as Existing in GCP, where you can delete it from Google Cloud.');
    return resource;
  }

  async function upsertResource(environmentId: string, resourceType: ManagedResourceType, name: string,
    computeDriver: ManagedResource['computeDriver'],
    /** `confirm` asks the request's "Are you sure?" for a warning only the spec builder can see, and records it. */
    prepareSpec: (environment: TargetEnvironment, existing: StoredResource | undefined,
      confirm: (warnings: readonly (OverridableWarning | null)[]) => void) => object | Promise<object>,
    onQueued?: (client: PoolClient, change: StructuralChange) => Promise<void>,
    options?: UpsertResourceOptions) {
    const auditDetails: { acceptedOverrides?: string[] } = { ...options?.auditDetails };
    const confirm = (warnings: readonly (OverridableWarning | null)[]) => {
      const accepted = requireOverrides(options?.confirmOverrides, warnings).map(warning => warning.code);
      if (accepted.length) auditDetails.acceptedOverrides = [...new Set([...(auditDetails.acceptedOverrides ?? []), ...accepted])];
    };
    return requestChange(environmentId, 'plan_apply', async (client, environment) => {
      const warnings: (OverridableWarning | null)[] = [];
      if (resourceType === 'bucket') {
        const system = classifySystemResource(
          { projectId: environment.projectId, kind: 'bucket', name },
          await systemResourceConfig(client, { hiddenCloudTargetIds: hiddenTargetsOf(scope) }),
        );
        if (system) warnings.push(systemResourceWarning(system, 'manage this bucket as a Managed Bucket', environment.name));
        const { rows: [lock] } = await client.query<{ acquired: boolean }>(
          'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired', [bucketLockKey(name)]);
        if (!lock.acquired || await hasActiveBucketOperation(client, name)) {
          throw new EnvironmentLockedError('This bucket has an active deletion.');
        }
      }
      if (resourceType === 'service') {
        // Deploying under the webhook receiver's name would replace it, in the project that hosts it.
        if (await isWebhookServiceName(client, environment.projectId, name)) warnings.push(webhookServiceNameWarning(name));
      }
      const accepted = requireOverrides(options?.confirmOverrides, warnings).map(warning => warning.code);
      if (accepted.length) auditDetails.acceptedOverrides = accepted;
      const keys = [organizationId, environmentId, resourceType, name];
      const { rows: [existing] } = await client.query<StoredResource>(`SELECT ${resourceColumns}, adoption, applied_spec AS "appliedSpec"
        FROM managed_resources WHERE organization_id = $1 AND environment_id = $2 AND resource_type = $3
          AND name = $4 AND (adoption IS NOT NULL OR status <> 'healthy' OR applied_spec IS NOT NULL)`, keys);
      if (existing?.adoption) throw new EnvironmentLockedError('This Service name belongs to an adopted Service.');
      if (resourceType === 'service') {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`github-deploy/${environment.projectId}/${environment.region}/${name}`]);
        const reservation = await client.query(`SELECT 1 FROM resource_ownership_changes
          WHERE project_id = $1 AND region = $2 AND native_name = $3 AND status IN ${activeOwnershipStatuses}
            AND (status <> 'awaiting_confirmation' OR expires_at > clock_timestamp())
          UNION ALL SELECT 1 FROM managed_resources WHERE released_at IS NULL AND adoption IS NOT NULL
            AND adoption #>> '{identity,projectId}' = $1 AND adoption #>> '{identity,region}' = $2
            AND adoption #>> '{identity,nativeName}' = $3 LIMIT 1`,
        [environment.projectId, environment.region, name]);
        if (reservation.rowCount) throw new EnvironmentLockedError('This Service is adopted or has an active ownership change.');
      }
      const spec = await prepareSpec(environment, existing, confirm);
      // A request (not the worker's own follow-up of an approved change) that costs a lot is asked,
      // in every environment and also when its changes do not wait for review.
      if (typeof scope !== 'string') {
        const { costConfirmationUsd } = await readInstallSettings(client);
        confirm([costConfirmationWarning([{
          before: existing?.appliedSpec ? { resourceType, spec: existing.appliedSpec } : null,
          after: { resourceType, spec },
        }], environment.region, costConfirmationUsd)]);
      }
      const { boundWorkloads } = spec as { boundWorkloads?: string[] };
      if (boundWorkloads?.length) {
        const adopted = await client.query(`SELECT 1 FROM managed_resources
          WHERE organization_id = $1 AND environment_id = $2 AND adoption IS NOT NULL AND released_at IS NULL
            AND name = ANY($3::text[]) LIMIT 1`, [organizationId, environmentId, boundWorkloads]);
        if (adopted.rowCount) throw new EnvironmentLockedError('Dependencies cannot be attached to adopted Services.');
      }
      if (resourceType === 'secret' || resourceType === 'service' || resourceType === 'job') {
        // Shared physical-secret exclusion across all organizations and environments in this GCP project.
        const referencedSecrets = new Set<string>();
        if (resourceType === 'secret') {
          referencedSecrets.add(name);
        } else {
          // Plain environment variables (`env`) hold names and values, never a Secret's id: a variable
          // named like a Secret must not take that Secret's lock or wait for its cleanup.
          const specObj = withoutPlainEnv(spec as Record<string, unknown>);
          for (const key of ['secrets', 'secretEnv'] as const) {
            const list = specObj[key];
            if (!Array.isArray(list)) continue;
            for (const item of list) {
              if (typeof item === 'string' && item.trim()) referencedSecrets.add(item.trim());
              else if (item && typeof item === 'object') {
                const entry = item as Record<string, unknown>;
                for (const field of ['secretId', 'name', 'secret', 'secretName'] as const) {
                  const v = entry[field];
                  if (typeof v === 'string' && v.trim()) referencedSecrets.add(v.trim());
                }
              }
            }
          }
          const { rows: activeCleanups } = await client.query<{ destination_secret_id: string }>(
            `SELECT DISTINCT destination_secret_id
             FROM database_admin_mutations
             WHERE project_id = $1
               AND destination_secret_id IS NOT NULL
               AND status = 'failed'
               AND cleanup_state IN ('pending', 'failed')
               AND reservation_released_at IS NULL
               AND (recovery_evidence->'destinationCandidateCleanup'->>'eligible') = 'true'`,
            [environment.projectId],
          );
          const serializedSpec = JSON.stringify(specObj);
          for (const row of activeCleanups) {
            if (serializedSpec.includes(`"${row.destination_secret_id}"`)) {
              referencedSecrets.add(row.destination_secret_id);
            }
          }
        }
        await assertNoSecretCleanup(client, environment.projectId, referencedSecrets, options?.bypassAdminMutationId);
      }
      if (resourceType === 'service' || resourceType === 'job') {
        await resolveExternalDatabaseIdentities(client, organizationId, environmentId,
          (spec as { externalDatabaseIds?: string[] }).externalDatabaseIds ?? []);
      }
      if (resourceType === 'database') {
        const names = [name, ...((spec as DatabaseSpec).readReplicas ?? []).map(replica => replica.name)].sort();
        for (const instanceName of names) {
          const { rows: [lock] } = await client.query<{ acquired: boolean }>(
            'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired',
            ['database-admin/' + environment.projectId + '/' + instanceName],
          );
          if (!lock.acquired) throw new EnvironmentLockedError('This Cloud SQL instance name is reserved by another change.');
        }
        const reserved = await client.query(`
          SELECT 1 FROM database_admin_mutations WHERE project_id=$1 AND instance_name=ANY($2::text[])
            AND reservation_released_at IS NULL
          UNION ALL SELECT 1 FROM operations
            WHERE operation_type='db_clone' AND status IN ('awaiting_confirmation','queued','running')
              AND parameters->>'targetProjectId'=$1 AND parameters->>'targetInstanceName'=ANY($2::text[])
          UNION ALL SELECT 1 FROM operations
            WHERE operation_type='db_promote_replica' AND status IN ('awaiting_confirmation','queued','running')
              AND parameters->>'projectId'=$1 AND resource_name=ANY($2::text[])
          LIMIT 1`, [environment.projectId, names]);
        if (reserved.rowCount) throw new EnvironmentLockedError('This Cloud SQL instance name has an active database operation or administration mutation.');
        const collision = await client.query(`
          SELECT 1 FROM managed_resources mr
          JOIN environments e ON (e.organization_id,e.id)=(mr.organization_id,mr.environment_id)
          JOIN cloud_targets ct ON (ct.organization_id,ct.id)=(e.organization_id,e.cloud_target_id)
          WHERE ct.project_id=$1 AND mr.resource_type='database' AND mr.status <> 'destroyed'
            AND (mr.organization_id,mr.environment_id,mr.name) <> ($3::uuid,$4::uuid,$5::text)
            AND ${databaseNameMatchesSql('$2')}
          UNION ALL
          SELECT 1 FROM external_resources er
          JOIN cloud_targets ct ON (ct.organization_id,ct.id)=(er.organization_id,er.cloud_target_id)
          WHERE ct.project_id=$1 AND ct.disconnected_at IS NULL
            AND er.resource_type='database' AND er.native_name=ANY($2::text[])
          LIMIT 1`,
          [environment.projectId, names, organizationId, environmentId, name]);
        if (collision.rowCount) throw new InvalidManagedResource('Cloud SQL instance names must be unique within the project.');
      }
      if (resourceType !== 'database') {
        if (resourceType === 'job') {
          const { rows: [lock] } = await client.query<{ acquired: boolean }>(
            'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired',
            [physicalJobLockKey(environment.projectId, environment.region, name)]);
          if (!lock.acquired) throw new EnvironmentLockedError('This Job has an active mutation.');
        }
        if (await hasPhysicalCollision(client, environment, resourceType, name, true, existing?.appliedSpec == null)) {
          throw new InvalidManagedResource(`The name "${name}" is already in use for a ${resourceType}.`);
        }
      }
      const recorded = options?.writeAfterChecks ? await options.writeAfterChecks(environment, spec) : spec;
      const { rows: [resource] } = await client.query<ManagedResource>(`INSERT INTO managed_resources
        (organization_id, environment_id, resource_type, name, compute_driver, spec, status)
        VALUES ($1, $2, $3, $4, $5, $6, 'pending')
        ON CONFLICT (organization_id, environment_id, resource_type, name)
        DO UPDATE SET spec = EXCLUDED.spec, status = 'pending', deletion_choice = NULL, updated_at = clock_timestamp()
        RETURNING ${resourceColumns}`, [...keys, computeDriver, recorded]);
      return resource;
    }, onQueued, { ...options, auditDetails });
  }

  async function releasePreparedCutoverChange(changeId: string, adminMutationId: string, approvedBy: string) {
    const pending = await findChange(pool, scope, changeId);
    if (pending.status !== 'awaiting_confirmation') {
      throw new InvalidConfirmationError('Prepared cutover change is no longer awaiting release.');
    }
    return transaction(pool, async client => {
      const environment = await findEnvironment(client, scope, pending.environmentId, 'FOR UPDATE OF e');
      const { rows: [change] } = await client.query<StructuralChange>(`UPDATE structural_changes
        SET status = 'applying', confirmed_at = clock_timestamp(), confirmation_token = NULL
        WHERE organization_id = $1 AND id = $2
          AND status = 'awaiting_confirmation'
          AND confirmation_token IS NOT NULL
          AND held_for_admin_mutation_id = $3
        RETURNING ${changeColumns}`, [organizationId, changeId, adminMutationId]);
      if (!change) {
        throw new InvalidConfirmationError('Prepared cutover change cannot be released for this mutation.');
      }
      await enqueue(client, boss, change, 'apply');
      await appendAudit(client, environment, change, approvedBy || actorName, 'structural_change_confirmed', 'queued', {
        diffSummary: change.diffSummary, planOutput: change.planOutput, approvedBy, adminMutationId,
      });
      return change;
    });
  }

  function assertBlueprintActor() {
    if (typeof scope === 'string') throw new AuthorizationError('Authentication is required.', 401);
  }

  return {
    async previewBlueprint(environmentId: string, input: unknown): Promise<BlueprintPreviewResponse> {
      const { blueprintId, params, requestId = randomUUID() } = parseBlueprintPreviewRequest(input);
      const blueprint = getBlueprintDefinition(blueprintId)!;
      // Named for the launch that will carry this requestId, so the preview shows the exact names.
      const resources = expandBlueprint(blueprintId, params, requestId);
      const environment = await findEnvironment(pool, scope, environmentId);
      const blockers: BlueprintPreviewResponse['blockers'] = [];
      try {
        assertBlueprintActor();
      } catch (error) {
        if (!(error instanceof AuthorizationError)) throw error;
        blockers.push({ error: error.message, code: 'launch_forbidden' });
      }
      if (environment.disconnected) {
        blockers.push({ error: 'Connect the project before launching a Blueprint.', code: 'target_disconnected' });
      }
      try {
        // A preview only: the copied-database warning is asked when the Blueprint is launched.
        await assertUnlocked(pool, organizationId, environmentId, undefined, false, null);
      } catch (error) {
        if (!(error instanceof EnvironmentLockedError)) throw error;
        blockers.push({ error: error.message, code: 'environment_locked' });
      }
      // Warnings (a service under the webhook receiver's name) are asked when the Blueprint is launched.
      for (const { message, code } of (await checkBlueprintResources(pool, environment, resources)).blockers) {
        blockers.push({ error: message, code });
      }
      return { blueprint, requestId, resources, canLaunch: blockers.length === 0, blockers, cost: blueprintCost(resources, environment.region) };
    },

    async launchBlueprint(environmentId: string, input: unknown): Promise<BlueprintLaunchResponse> {
      if (typeof scope === 'string') throw new AuthorizationError('Authentication is required.', 401);
      const { body, confirmed } = splitConfirmOverrides(input);
      const { blueprintId, params, requestId, confirmPublicAccess } = parseBlueprintLaunchRequest(body);
      const blueprint = getBlueprintDefinition(blueprintId)!;
      const expanded = expandBlueprint(blueprintId, params, requestId);
      // A new Public service needs the explicit confirmation, as for a Deploy.
      authorizePublicAccess({ wasPublic: false, isPublic: blueprintHasPublicService(expanded), confirmPublicAccess });
      const paramsHash = createHash('sha256').update(JSON.stringify({ blueprintId, version: blueprint.version, params })).digest('hex');
      return transaction(pool, async client => {
        const environment = await findEnvironment(client, scope, environmentId, 'FOR UPDATE OF e FOR SHARE OF ct');
        assertBlueprintActor();
        const { rows: [previous] } = await client.query<{ launchId: string; paramsHash: string; changeId: string }>(`
          SELECT id AS "launchId", params_hash AS "paramsHash", structural_change_id AS "changeId"
          FROM blueprint_launches WHERE organization_id = $1 AND environment_id = $2 AND request_id = $3`,
        [organizationId, environmentId, requestId]);
        if (previous) {
          if (previous.paramsHash !== paramsHash) {
            throw new BlueprintError('request_conflict', 'This requestId already belongs to a different Blueprint request.', 409);
          }
          const { rows: resources } = await client.query<ManagedResource>(`
            SELECT ${resourceColumns} FROM managed_resources
            WHERE organization_id = $1 AND environment_id = $2 AND id IN (
              SELECT managed_resource_id FROM blueprint_launch_resources WHERE organization_id = $1 AND environment_id = $2 AND launch_id = $3
            ) ORDER BY (SELECT ordinal FROM blueprint_launch_resources
              WHERE organization_id = $1 AND environment_id = $2 AND launch_id = $3 AND managed_resource_id = managed_resources.id)`,
          [organizationId, environmentId, previous.launchId]);
          return { launchId: previous.launchId, change: await findChange(client, scope, previous.changeId), resources, replayed: true };
        }
        if (environment.disconnected) {
          throw new BlueprintError('target_disconnected', 'Connect the project before launching a Blueprint.', 409);
        }
        await assertUnlocked(client, organizationId, environmentId, undefined, false, confirmed);
        await lockBlueprintResources(client, environment, expanded);
        const { blockers: [blocker], warnings } = await checkBlueprintResources(client, environment, expanded);
        if (blocker) throw blocker;
        const { costConfirmationUsd } = await readInstallSettings(client);
        const acceptedOverrides = requireOverrides(confirmed, [...warnings, costConfirmationWarning(
          expanded.map(({ resourceType, spec }) => ({ before: null, after: { resourceType, spec } })), environment.region, costConfirmationUsd,
        )]).map(warning => warning.code);

        const resources: ManagedResource[] = [];
        for (const { resourceType, spec } of expanded) {
          const driver = 'computeDriver' in spec ? spec.computeDriver : null;
          const { rows: [resource] } = await client.query<ManagedResource>(`INSERT INTO managed_resources
            (organization_id, environment_id, resource_type, name, compute_driver, spec, status)
            VALUES ($1, $2, $3, $4, $5, $6, 'pending') RETURNING ${resourceColumns}`,
          [organizationId, environmentId, resourceType, spec.name, driver, spec]);
          resources.push(resource);
        }
        const change = await insertChange(client, environment, resources[0], 'plan_apply');
        const { rows: [{ id: launchId }] } = await client.query<{ id: string }>(`
          INSERT INTO blueprint_launches
            (organization_id, environment_id, blueprint_id, blueprint_version, request_id, params_hash, structural_change_id, actor)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [organizationId, environmentId, blueprintId, blueprint.version, requestId, paramsHash, change.id, actorName]);
        for (const [ordinal, resource] of resources.entries()) {
          await client.query(`INSERT INTO blueprint_launch_resources
            (organization_id, environment_id, launch_id, managed_resource_id, resource_key, ordinal)
            VALUES ($1, $2, $3, $4, $5, $6)`, [organizationId, environmentId, launchId, resource.id, expanded[ordinal].key, ordinal]);
        }
        await enqueue(client, boss, change, 'plan');
        await appendAudit(client, environment, change, actorName, 'blueprint_launch', 'queued', {
          launchId, blueprintId, blueprintVersion: blueprint.version, requestId, resourceIds: resources.map(resource => resource.id),
          ...(acceptedOverrides.length ? { acceptedOverrides } : {}),
        });
        return { launchId, change, resources, replayed: false };
      }, requestQueue(environmentId));
    },
    upsertResource,
    releasePreparedCutoverChange,

    async createServiceFromGitHub(environmentId: string, raw: unknown,
      resolveBranch: (installationId: string, repositoryId: string, repository: string, branch: string,
        strategy: DeploymentSourceConfig['buildStrategy'] | 'auto') => Promise<{ commitSha: string; buildStrategy: DeploymentSourceConfig['buildStrategy'] }>) {
      const { body: input, confirmed } = splitConfirmOverrides(raw);
      const body = input as Record<string, unknown> | null;
      const { requestId, name, repository, branch, installationId, repositoryId, buildStrategy, automaticDeploy, pushDetection, confirmationText, env } = body ?? {};
      if (typeof requestId !== 'string' || !isUuid(requestId) || !isGitHubId(installationId) || !isGitHubId(repositoryId) ||
          typeof automaticDeploy !== 'boolean') {
        throw new InvalidDeploymentConfig('Choose a connected GitHub repository and specify automatic deployment. A valid request ID is required.');
      }
      const id = requestId.toLowerCase();
      const selection = parseDeploymentSource({ sourceType: 'git_cloud_build', repo: repository, branch,
        buildStrategy: buildStrategy === 'auto' ? 'dockerfile' : buildStrategy, automaticDeploy, pushDetection,
        githubInstallationId: installationId, githubRepositoryId: repositoryId });
      const requestedStrategy = buildStrategy === 'auto' ? buildStrategy : selection.buildStrategy;
      // Who can reach the new service. Omitted means the Deploy flow's default, authenticated (all
      // ingress, IAM-checked callers). Public also grants allUsers the invoker role, which needs the
      // explicit `confirmPublicAccess: true` (a new service is never already Public).
      const exposure = body?.exposure === undefined ? DEFAULT_SERVICE_EXPOSURE : body.exposure;
      if (exposure !== 'internal' && exposure !== 'authenticated' && exposure !== 'public') {
        throw new InvalidDeploymentConfig('Choose who can reach the service: internal, authenticated or public.');
      }
      // Plain environment variables, with the same rules as Edit configuration (`parseServiceSpec`).
      const spec = parseServiceSpec({ name, port: 8080, cpuPreset: '1', memoryPreset: '512Mi',
        minInstances: 0, maxInstances: 3, ...exposureServiceFields(exposure as ServiceExposure), ...(env === undefined ? {} : { env }) });
      // A repeated request must ask for the same variables. Only a digest is kept with the request.
      const envDigest = spec.env?.length ? createHash('sha256').update(JSON.stringify(spec.env)).digest('hex') : null;
      authorizePublicAccess({ wasPublic: false, isPublic: spec.allowUnauthenticated === true,
        confirmPublicAccess: body?.confirmPublicAccess });

      function confirmProtection(environment: TargetEnvironment) {
        if (environment.protectionTier !== 'protected') return null;
        if (confirmationText !== environment.name) {
          throw new InvalidConfirmationError('Enter the exact protected Environment name to authorize the Git source.');
        }
        return environment.name;
      }

      async function previousRequest(db: Pool | PoolClient) {
        const { rows: [previous] } = await db.query<{ resourceId: string; name: string; config: unknown; requestedStrategy: string;
          ingress: string | null; allowUnauthenticated: boolean; envDigest: string | null }>(`
          SELECT resource_id AS "resourceId", github_deploy->>'name' AS name, github_deploy->'config' AS config,
            github_deploy->>'envDigest' AS "envDigest",
            github_deploy->>'requestedStrategy' AS "requestedStrategy", github_deploy->>'ingress' AS ingress,
            COALESCE((github_deploy->>'allowUnauthenticated')::boolean, false) AS "allowUnauthenticated"
          FROM structural_changes WHERE organization_id = $1 AND environment_id = $2
            AND github_deploy IS NOT NULL AND github_deploy->>'requestId' = $3`, [organizationId, environmentId, id]);
        if (!previous) return undefined;
        const saved = parseDeploymentSource(previous.config);
        // An omitted detection mode replays the original default, including pre-polling requests.
        const replay = selection.automaticDeploy && !selection.pushDetection && saved.pushDetection === 'poll'
          ? { ...selection, pushDetection: 'poll' as const } : selection;
        if (previous.name !== spec.name || (previous.requestedStrategy ?? saved.buildStrategy) !== requestedStrategy ||
            (previous.ingress !== null && previous.ingress !== spec.ingress) ||
            previous.allowUnauthenticated !== (spec.allowUnauthenticated === true) || (previous.envDigest ?? null) !== envDigest ||
            !isDeepStrictEqual({ ...saved, buildStrategy: selection.buildStrategy }, replay)) {
          throw new DeploymentConflict('This request ID was already used for a different GitHub deployment.');
        }
        return { resourceId: previous.resourceId };
      }

      const initial = await findEnvironment(pool, scope, environmentId);
      confirmProtection(initial);
      // Before anything is answered and before GitHub is asked anything: the signed-in Google
      // account needs its own connection to the installation. One another account connected is
      // answered like one that does not exist, also when the request repeats an earlier one.
      await requireGitHubConnection(pool, organizationId, installationId, githubConnectionAccount(scope));
      const existing = await previousRequest(pool);
      if (existing) return existing;
      assertConnected(initial);
      const resolved = await resolveBranch(installationId, repositoryId, selection.repo, selection.branch, requestedStrategy);
      const commitSha = parseCommitSha(resolved.commitSha);
      const config = parseDeploymentSource({ ...selection,
        ...(selection.automaticDeploy && !selection.pushDetection ? { pushDetection: 'poll' } : {}),
        buildStrategy: requestedStrategy === 'auto' ? resolved.buildStrategy : requestedStrategy });

      await reconcileStuckChanges(pool, organizationId, environmentId);
      return transaction(pool, async client => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`github-deploy-request/${organizationId}/${environmentId}/${id}`]);
        const previous = await previousRequest(client);
        if (previous) return previous;
        const environment = await findEnvironment(client, scope, environmentId, 'FOR UPDATE OF e');
        const protectedName = confirmProtection(environment);
        assertConnected(environment);
        await assertUnlocked(client, organizationId, environment.id, undefined, true, confirmed);
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`github-deploy/${environment.projectId}/${environment.region}/${spec.name}`]);
        const accepted = requireOverrides(confirmed, [
          await isWebhookServiceName(client, environment.projectId, spec.name) && webhookServiceNameWarning(spec.name),
        ]).map(warning => warning.code);
        const collision = await client.query(`
          SELECT 1 FROM managed_resources mr
          JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
          JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
          WHERE ct.project_id = $1 AND ct.default_region = $2 AND mr.resource_type = 'service' AND mr.name = $3
          UNION ALL
          SELECT 1 FROM external_resources er
          JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (er.organization_id, er.cloud_target_id)
          WHERE ct.project_id = $1 AND ct.disconnected_at IS NULL AND er.resource_type = 'service'
            AND er.region = $2 AND er.native_name = $3
          LIMIT 1`, [environment.projectId, environment.region, spec.name]);
        if (collision.rowCount) throw new DeploymentConflict('A Cloud Run Service with this name already exists in the target project and region.');
        await assertNoBoundSecretEnvClash(client, organizationId, environment.id, spec);

        const { rows: [resource] } = await client.query<ManagedResource>(`INSERT INTO managed_resources
          (organization_id, environment_id, resource_type, name, compute_driver, spec, status)
          VALUES ($1, $2, 'service', $3, $4, $5, 'pending')
          ON CONFLICT (organization_id, environment_id, resource_type, name) DO NOTHING
          RETURNING ${resourceColumns}`, [organizationId, environment.id, spec.name, spec.computeDriver, spec]);
        if (!resource) throw new DeploymentConflict('A Managed Service with this name already exists.');
        const { change } = await queueChange(client, environment, resource, 'plan_apply', undefined, undefined,
          accepted.length ? { acceptedOverrides: accepted } : undefined);
        await client.query(`UPDATE structural_changes SET github_deploy = $3 WHERE organization_id = $1 AND id = $2`,
          [organizationId, change.id, { requestId: id, name: spec.name, ingress: spec.ingress,
            ...(spec.allowUnauthenticated === true ? { allowUnauthenticated: true } : {}), ...(envDigest ? { envDigest } : {}),
            config, requestedStrategy, commitSha, actor: actorName, protectedName }]);
        return { resourceId: resource.id };
      }, requestQueue(environmentId));
    },

    /**
     * Creates or updates a Managed Service. A new service may carry `firstImage: { image,
     * confirmationText, promote }`: the image is then deployed by the worker as soon as the service
     * is set up, in the same transaction that records the setup (`queueProvisionedFirstDeployment`).
     * Nothing waits on the browser, so closing the Deploy page never leaves the service on Google's
     * placeholder. The image is checked here with the same rules as "Deploy image" on a service.
     */
    upsertService(environmentId: string, input: unknown, confirmOverrides?: ReadonlySet<string>) {
      const spec = parseServiceSpec(input);
      const confirmPublicAccess = (input as { confirmPublicAccess?: unknown }).confirmPublicAccess;
      const firstImage = parseFirstImageRequest((input as { firstImage?: unknown }).firstImage);
      const isPublic = spec.allowUnauthenticated === true;
      let intent: FirstImageDeployIntent | undefined;
      return upsertResource(environmentId, 'service', spec.name, spec.computeDriver, async (environment, existing) => {
        // Keeping an already-Public service Public (any later edit) needs no new confirmation.
        authorizePublicAccess({ wasPublic: serviceExposure(existing?.spec) === 'public', isPublic, confirmPublicAccess });
        if (firstImage) {
          if (existing?.appliedSpec != null) {
            throw new InvalidManagedResource(`${spec.name} already exists. Deploy the image to it from Deploy instead.`);
          }
          const protectedName = environment.protectionTier === 'protected' ? environment.name : null;
          if (firstImage.confirmationText !== (protectedName ?? firstImage.image)) {
            throw new InvalidConfirmationError(protectedName
              ? 'Enter the exact protected Environment name to confirm the deploy.'
              : 'Enter the exact image digest reference to confirm the deploy.');
          }
          if (protectedName && firstImage.promote) {
            throw new InvalidManagedResource(
              `${protectedName} is a protected Environment: a new service's first image starts without traffic. Move traffic from the service's Deployments tab afterwards.`);
          }
          intent = { kind: 'image', image: firstImage.image, promote: firstImage.promote, actor: actorName, protectedName };
        }
        await assertNoBoundSecretEnvClash(pool, organizationId, environment.id, spec);
        await assertInvokersAreServices(pool, organizationId, environment.id, spec.invokers ?? [], serviceInvokers(existing?.spec));
        return spec;
      }, undefined, { confirmOverrides, firstImage: () => intent });
    },

    removeService(environmentId: string, serviceId: string, confirmOverrides?: ReadonlySet<string>) {
      return withUnlockedEnvironment(environmentId, async (client, environment) => {
        const { appliedSpec, ...resource } = await findRemovableResource(client, environmentId, serviceId,
          candidate => candidate.resourceType === 'service');
        if (appliedSpec !== null) {
          assertConnected(environment);
          // Nothing is deleted from Google Cloud by a bare request: the flag must be explicit.
          const accepted = requireOverrides(confirmOverrides, [permanentDeleteWarning(resource)]).map(warning => warning.code);
          return queueChange(client, environment, resource, 'destroy', undefined, undefined, { acceptedOverrides: accepted });
        }
        if (resource.status !== 'failed') throw new EnvironmentLockedError('This Managed Service is still being provisioned.');
        await client.query(`DELETE FROM managed_resources
          WHERE organization_id = $1 AND environment_id = $2 AND id = $3`, [organizationId, environmentId, serviceId]);
        await forgetCallers(client, organizationId, environmentId, [resource.name]);
        await client.query(`INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id,
          actor, action, outcome, details)
          VALUES ($1, $2, $3, $4, $5, 'managed_service_deleted', 'succeeded', $6)`,
        [organizationId, environment.applicationId, environmentId, environment.cloudTargetId,
          actorName, { resourceId: serviceId, name: resource.name }]);
        return { deleted: true as const };
      }, undefined, confirmOverrides);
    },

    /**
     * Stages the removal of one Managed Resource. A database is only removed with a confirmed backup
     * choice (`databaseBackup`), which is stored on its row for the worker and recorded in the audit
     * entry; the worker refuses to delete a Cloud SQL instance whose row carries no choice.
     * `bucketWarnings` are asked for a bucket (its files, counted by the caller in Google Cloud) and
     * recorded in the audit entry once accepted.
     */
    removeResource(environmentId: string, resourceId: string, accepts: (resource: ManagedResource) => boolean,
      databaseBackupFor?: (resource: ManagedResource) => DatabaseDeletionBackup, confirmOverrides?: ReadonlySet<string>,
      bucketWarnings: readonly (OverridableWarning | null)[] = [], bucketCounted?: CountedBucket) {
      const auditDetails: { databaseBackup?: DatabaseDeletionBackup; acceptedOverrides?: string[]; bucketFiles?: AuditedBucketFiles } = {};
      return requestChange(environmentId, 'destroy', async client => {
        const { appliedSpec, ...resource } = await findRemovableResource(client, environmentId, resourceId, accepts);
        if (resource.resourceType === 'database' && appliedSpec?.deletionProtection === true) {
          throw new InvalidManagedResource('Apply database settings with deletion protection disabled before removing the database.');
        }
        if (resource.resourceType === 'database') {
          const backup = databaseBackupFor?.(resource);
          if (!backup) {
            throw new DatabaseDeleteRequestError('backup_choice_required',
              'Choose what happens to the data: keep a final backup (and for how many days), or delete without a final backup.');
          }
          // Deleting without a final backup is the user's choice, asked once more as a warning.
          const accepted = requireOverrides(confirmOverrides, [backup.mode === 'none' && {
            code: 'skip_safety_step',
            message: `${resource.name} is deleted without a final backup. Its data and all of its backups are gone for good.`,
          }]).map(warning => warning.code);
          if (accepted.length) auditDetails.acceptedOverrides = accepted;
          const choice: DatabaseDeletionChoice = { backup, confirmedBy: actorName, confirmedAt: new Date().toISOString() };
          await client.query(`UPDATE managed_resources SET deletion_choice = $4
            WHERE organization_id = $1 AND environment_id = $2 AND id = $3`,
          [organizationId, environmentId, resource.id, choice]);
          auditDetails.databaseBackup = backup;
        } else if (resource.resourceType === 'bucket') {
          const accepted = requireOverrides(confirmOverrides, bucketWarnings).map(warning => warning.code);
          if (accepted.length) auditDetails.acceptedOverrides = accepted;
          // What was counted when the deletion was asked: its approval counts again (`confirmChange`).
          if (bucketCounted) auditDetails.bucketFiles = bucketCountsForAudit([bucketCounted])[0];
        } else {
          // A bucket and a database are confirmed by their typed name. Everything else needs the explicit flag.
          auditDetails.acceptedOverrides = requireOverrides(confirmOverrides, [permanentDeleteWarning(resource)])
            .map(warning => warning.code);
        }
        return resource;
      }, undefined, { auditDetails, confirmOverrides });
    },

    async listForEnvironment(environmentId: string) {
      await findEnvironment(pool, scope, environmentId);
      const { rows } = await pool.query<Omit<ManagedResource, 'adoption'> & { adoption: ManagedResource['adoption'] | null }>(
        `SELECT ${resourceColumns}, adoption,
        CASE WHEN resource_type='database' THEN applied_spec END AS "appliedSpec",
        CASE WHEN applied_spec IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object(
          'boundWorkloads', applied_spec->'boundWorkloads',
          'externalDatabaseIds', applied_spec->'externalDatabaseIds',
          'hasValue', applied_spec->'hasValue',
          'version', applied_spec->'version',
          'schedule', applied_spec->'schedule',
          'readReplicas', CASE WHEN resource_type='database' THEN applied_spec->'readReplicas' END
        )) END AS "appliedTopology" FROM managed_resources
        WHERE organization_id = $1 AND environment_id = $2 AND released_at IS NULL AND (status <> 'healthy' OR applied_spec IS NOT NULL)
        ORDER BY resource_type, name, id`, [organizationId, environmentId]);
      // A stored summary can name a dependency in a project this account cannot reach.
      const hidden = typeof scope === 'string' ? [] : hiddenTargetsOf(scope);
      for (const row of rows) row.adoption = await adoptionSummaryForReader(pool, organizationId, hidden, row.adoption);
      return rows.map(({ adoption, ...resource }): ManagedResource => adoption ? {
        ...resource,
        adoption,
        releasedAt: null,
        capabilities: {
          canEdit: false, canDeploy: false, canDestroy: false, canAttachDependencies: false, canRelease: true,
        },
      } : resource);
    },

    // Reads write nothing: a change whose job died is recorded by the worker's sweep
    // (`reconcileStuckChangesEverywhere`) and by the next request that changes its environment.
    async listChangesForEnvironment(environmentId: string) {
      await findEnvironment(pool, scope, environmentId);
      const { rows } = await pool.query<StructuralChange>(`SELECT ${changeColumns} FROM structural_changes
        WHERE organization_id = $1 AND environment_id = $2 ORDER BY created_at DESC, id`, [organizationId, environmentId]);
      return rows;
    },

    getChange(changeId: string) {
      return findChange(pool, scope, changeId);
    },

    async reconcileChange(changeId: string, input: unknown): Promise<StructuralRecoveryAccepted> {
      if (typeof scope === 'string') throw new AuthorizationError('Authentication required.', 401);
      const request = parseRecoveryRequest(input);
      const pending = await findChange(pool, scope, changeId);
      await reconcileStuckChanges(pool, organizationId, pending.environmentId);
      return transaction(pool, async client => {
        const change = await findChange(client, scope, changeId, 'FOR UPDATE');
        if (change.status !== 'recovery_required') {
          throw new StructuralRecoveryConflictError('This structural change is not awaiting recovery.');
        }
        const environment = await findEnvironment(client, scope, change.environmentId, 'FOR SHARE OF e, ct');
        if (environment.protectionTier === 'protected' && request.confirmationText !== environment.name) {
          throw new InvalidConfirmationError('Enter the exact Environment name to confirm recovery.');
        }
        const reconcileJobs = await findEveryJob(boss, STRUCTURAL_CHANGE_QUEUE, { organizationId, changeId, phase: 'reconcile' }, client);
        if (reconcileJobs.some(job => activeJobStates.has(job.state))) {
          throw new StructuralRecoveryConflictError('Recovery is already queued for this structural change.');
        }
        const recovery = { request, actor: scope.actor };
        await appendAudit(client, environment, change, recovery.actor, 'structural_change_recovery_requested',
          'queued', recoveryAuditDetails(recovery));
        await enqueue(client, boss, change, recovery);
        return { change, recoveryAction: request.action };
      }, requestQueue(pending.environmentId));
    },

    /**
     * Approves the step of a waiting change that the page showed: `records_bucket` (create Soldeck's
     * records bucket, then preview) or `change` (apply the preview). The request carries the token
     * that came with that step; a repeated or stale request (a second tab, a page that still shows an
     * earlier step) is refused and changes nothing.
     */
    async confirmChange(changeId: string, approval: ChangeApproval, confirmOverrides: ReadonlySet<string> = new Set()) {
      const pending = await findChange(pool, scope, changeId);
      if (pending.status !== 'awaiting_confirmation') throw notWaiting(pending);
      // Counted in Google Cloud before the transaction: listing files may take a while.
      const moreFiles = await bucketFilesSinceAsked(pending);
      return transaction(pool, async client => {
        const environment = await findEnvironment(client, scope, pending.environmentId, 'FOR UPDATE OF e');
        const waiting = await lockWaitingChange(client, organizationId, changeId, approval);
        // A change planned before this database was found to be a copy asks first; one requested
        // after the warning was accepted already carries it.
        const recorded = await changeConfirmedOverrides(client, organizationId, changeId);
        const copied = await assertEnvironmentNotInConflict(client, organizationId, environment.id,
          new Set([...confirmOverrides, ...recorded]));
        if (copied.length && !recorded.includes('copied_database')) {
          await client.query(`UPDATE structural_changes SET confirmed_overrides = array_append(confirmed_overrides, 'copied_database')
            WHERE organization_id = $1 AND id = $2`, [organizationId, changeId]);
        }
        // A Protected Environment asks for its name; a Standard one that reviews its changes asks for a click.
        if (environment.protectionTier === 'protected' && approval.confirmationText !== environment.name) {
          throw new InvalidConfirmationError('Enter the exact Environment name to confirm this change.');
        }
        // A bucket that holds more files than when its deletion was asked asks again, with the new count.
        // Only this approval's answer counts: the one given when the deletion was asked named fewer files.
        const recountAccepted = !waiting.awaitingSetup && moreFiles
          ? requireOverrides(confirmOverrides, [moreFiles.warning]).map(warning => warning.code) : [];
        if (waiting.awaitingSetup) {
          const { rows: [setup] } = await client.query<StructuralChange>(`UPDATE structural_changes
            SET status = 'planning', setup_approved_at = clock_timestamp(), confirmation_token = NULL,
                diff_summary = NULL, plan_output = NULL
            WHERE organization_id = $1 AND id = $2
            RETURNING ${changeColumns}`, [organizationId, changeId]);
          // Approving the setup approves the records bucket only. The change is previewed next and waits again.
          await enqueue(client, boss, setup, 'plan');
          await appendAudit(client, environment, setup, actorName, 'structural_setup_approved', 'queued', {
            planOutput: waiting.planOutput,
          });
          return setup;
        }
        const { rows: [change] } = await client.query<StructuralChange>(`UPDATE structural_changes
          SET status = 'applying', confirmed_at = clock_timestamp(), confirmation_token = NULL
          WHERE organization_id = $1 AND id = $2
          RETURNING ${changeColumns}`, [organizationId, changeId]);
        await enqueue(client, boss, change, 'apply');
        await appendAudit(client, environment, change, actorName, 'structural_change_confirmed', 'queued', {
          diffSummary: change.diffSummary, planOutput: change.planOutput,
          ...(moreFiles ? { bucketFiles: moreFiles.counted } : {}),
          ...(recountAccepted.length ? { acceptedOverrides: recountAccepted } : {}),
        });
        return change;
      }, requestQueue(pending.environmentId));
    },

    /**
     * Discards a change that waits for approval: the preview is dropped, nothing reaches Google
     * Cloud, and the Environment is free again. The resource goes back to what Soldeck last applied;
     * a resource that was never applied (this change would have created it) is removed from Soldeck.
     * The page sends the token of the step it shows, as for approving.
     */
    async discardChange(changeId: string, approval: ChangeApproval) {
      const pending = await findChange(pool, scope, changeId);
      if (pending.status !== 'awaiting_confirmation') throw notWaiting(pending);
      return transaction(pool, async client => {
        const environment = await findEnvironment(client, scope, pending.environmentId, 'FOR UPDATE OF e');
        const waiting = await lockWaitingChange(client, organizationId, changeId, approval);
        const keys = [organizationId, environment.id];
        const { rows: changed } = await client.query<StoredResource & { applied: boolean }>(`SELECT ${resourceColumns},
            applied_spec AS "appliedSpec", applied_spec IS NOT NULL AS applied
          FROM managed_resources WHERE organization_id = $1 AND environment_id = $2
            AND (id = $3 OR ${isBlueprintMember('$4')}) FOR UPDATE`, [...keys, waiting.resourceId, changeId]);
        const { rows: [{ earlier }] } = await client.query<{ earlier: boolean }>(`SELECT EXISTS (SELECT 1 FROM structural_changes
          WHERE organization_id = $1 AND environment_id = $2 AND resource_id = $3 AND id <> $4) AS earlier`,
        [...keys, waiting.resourceId, changeId]);
        const { rows: [{ failedBefore }] } = await client.query<{ failedBefore: boolean }>(`SELECT COALESCE((SELECT status = 'failed'
          FROM structural_changes WHERE organization_id = $1 AND environment_id = $2 AND resource_id = $3 AND id <> $4
          ORDER BY created_at DESC, id DESC LIMIT 1), false) AS "failedBefore"`, [...keys, waiting.resourceId, changeId]);
        // Record the decision first: removing a never-applied resource below also removes its change row.
        // A first image it carried is dropped with it (`firstImage.outcome` says `discarded`).
        const { rows: [discarded] } = await client.query<StructuralChange>(`UPDATE structural_changes
          SET status = 'discarded', confirmation_token = NULL, completed_at = clock_timestamp(),
            github_deploy = CASE WHEN github_deploy IS NULL OR github_deploy ? 'firstDeploymentId' OR github_deploy ? 'ended'
              THEN github_deploy ELSE github_deploy || jsonb_build_object('ended', 'discarded') END
          WHERE organization_id = $1 AND id = $2 RETURNING ${changeColumns}`, [organizationId, changeId]);
        const removed: StoredResource[] = [];
        for (const resource of changed) {
          if (!resource.applied && (resource.id !== waiting.resourceId || !earlier)) {
            // This change would have created it, and nothing else of it exists: Soldeck forgets it.
            removed.push(resource);
            continue;
          }
          // Back to what Soldeck last applied; a resource never applied keeps its spec and its earlier failure.
          // A secret's value is the exception: Google already holds the version that was written, whatever
          // happens to the change, so its value fields stay. Workloads keep the applied version until the
          // secret's next change.
          await client.query(`UPDATE managed_resources SET spec = CASE
                WHEN resource_type = 'secret' AND applied_spec IS NOT NULL AND spec->'hasValue' = 'true'::jsonb
                  THEN applied_spec || jsonb_strip_nulls(jsonb_build_object('hasValue', spec->'hasValue', 'version', spec->'version'))
                ELSE COALESCE(applied_spec, spec) END,
              status = CASE WHEN applied_spec IS NULL OR $4::boolean THEN 'failed' ELSE 'healthy' END,
              deletion_choice = NULL, updated_at = clock_timestamp()
            WHERE organization_id = $1 AND environment_id = $2 AND id = $3`, [...keys, resource.id, failedBefore]);
        }
        // A database password change waiting on this change's app update stops at its recovery step.
        await client.query(`UPDATE database_admin_mutations SET reconcile_after = clock_timestamp()
          WHERE organization_id = $1 AND (rollout_change_id = $2 OR cutover_plan_change_id = $2)`, [organizationId, changeId]);
        const removedFromSoldeck = removed.map(resource => resource.name);
        await appendAudit(client, environment, discarded, actorName, 'structural_change_discarded', 'discarded', {
          action: waiting.action, step: waiting.awaitingSetup ? 'records_bucket' : 'change',
          diffSummary: waiting.diffSummary, planOutput: waiting.planOutput,
          ...(removed.length ? { removedFromSoldeck } : {}),
        });
        if (removed.length) {
          await client.query(`DELETE FROM managed_resources WHERE organization_id = $1 AND environment_id = $2
            AND id = ANY($3::uuid[])`, [...keys, removed.map(resource => resource.id)]);
          await forgetCallers(client, organizationId, waiting.environmentId,
            removed.filter(resource => resource.resourceType === 'service').map(resource => resource.name));
        }
        return { ...discarded, ...(removed.length ? { removedFromSoldeck } : {}) };
      }, requestQueue(pending.environmentId));
    },
  };
}

export { PREVIEWED_AGAIN_NOTE } from '../../core/src/managed-resources';

export { FIRST_GITHUB_DEPLOY_SETUP_NOTE, STRUCTURAL_CHANGE_QUEUE, STRUCTURAL_CHANGE_QUEUE_OPTIONS, confirmedDatabaseDeletions, ensureStructuralQueue, reconcileStuckChangesEverywhere } from './internal/structural-change-records';

export { runStructuralWorker } from './internal/structural-worker';
