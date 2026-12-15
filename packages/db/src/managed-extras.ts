import type { ActorContext } from '../../core/src/actor';
import type { Pool } from 'pg';
import type { PgBoss } from 'pg-boss';
import { BucketError, parseManagedBucketDeleteRequest, RETENTION_LOCKED_DELETE_MESSAGE, type BucketsPort } from '../../core/src/buckets';
import { parseDatabaseDeleteRequest } from '../../core/src/database-deletion';
import { isUuid } from '../../core/src/applications';
import {
  keptSafetySettings, parseBucketSpec, parseDatabaseSpec, parseJobSpec, parseSecretInput, postgresMajorVersion, secretEnvClash, secretEnvVarName, secretNameProblem,
  type BucketSpec, type DatabaseSpec, type JobSpec, type ManagedExtraType, type SecretMetadata, type SecretValuePort,
} from '../../core/src/managed-extras';
import {
  assertEditRisksConfirmed, bucketEditRisks, jobEditRisks, parseConfirmedRisks, sameManagedSpec,
} from '../../core/src/managed-edits';
import { InvalidManagedResource, ManagedResourceNotFound, type ManagedResource } from '../../core/src/managed-resources';
import { managedResources } from './managed-resources';
import { secretValueWrites } from './managed-extras-secret-value';
import { findBucket } from './buckets';
import { bucketDeleteWarning, countBuckets, type CountedBucket } from './bucket-deletion-contents';
import type { OverridableWarning } from '../../core/src/overrides';
import { hiddenTargetsOf, isHiddenFrom } from './project-reach';

/**
 * The storage growth limit an edit stores. A request that names no limit keeps the database's own:
 * the default limit is for new databases only, so a database created when growth had no limit keeps
 * no limit (0) until someone sets one. A database that did not grow on its own and is now allowed to
 * gets the new-database default, as `parseDatabaseSpec` chose.
 */
function keptGrowthLimit(spec: DatabaseSpec, limitGiven: boolean, stored: unknown): number {
  const previous = stored && typeof stored === 'object' ? stored as Partial<DatabaseSpec> : undefined;
  if (limitGiven || !spec.diskAutoresize || !previous || previous.diskAutoresize === false) return spec.diskAutoresizeLimitGb ?? 0;
  const kept = typeof previous.diskAutoresizeLimitGb === 'number' ? previous.diskAutoresizeLimitGb : 0;
  if (kept > 0 && kept < spec.storageGb) {
    throw new InvalidManagedResource(`The storage growth limit of ${spec.name} is ${kept} GB, less than the new size of ${spec.storageGb} GB. `
      + 'Raise the limit too, or set it to 0 for no limit.');
  }
  return kept;
}

/**
 * `bucketsPort` reads a bucket in Google Cloud before its removal is admitted (the retention lock).
 * Removing a provisioned bucket without it is a programming error and fails loudly.
 */
export function managedExtras(pool: Pool, boss: PgBoss, scope: string | ActorContext, secretPort?: SecretValuePort,
  bucketsPort?: BucketsPort) {
  const organizationId = typeof scope === 'string' ? scope : scope.organizationId;
  const resources = managedResources(pool, boss, scope, { bucketsPort });
  const secretValues = secretValueWrites(pool, scope, secretPort);

  /**
   * An Environment of a project the account cannot reach is not found, like an id that names
   * nothing. Asked at the point where the Environment would be read, so both end the same way.
   */
  async function assertReachable(environmentId: string) {
    if (await isHiddenFrom(pool, scope, environmentId)) throw new ManagedResourceNotFound('Environment not found.');
  }

  /**
   * An edit that matches what is stored and applied changes nothing, so it creates no structural
   * change. Only a healthy resource counts: a failed one may be re-planned with the same spec.
   */
  async function unchangedEdit(environmentId: string, resourceType: 'bucket' | 'job', name: string,
    parse: (previous: Record<string, unknown>) => object) {
    if (!isUuid(environmentId)) return null;
    await assertReachable(environmentId);
    const { rows: [row] } = await pool.query<ManagedResource & { appliedSpec: Record<string, unknown> | null }>(
      `SELECT id, organization_id AS "organizationId", environment_id AS "environmentId",
        resource_type AS "resourceType", name, compute_driver AS "computeDriver", spec, status,
        console_url AS "consoleUrl", created_at::text AS "createdAt", updated_at::text AS "updatedAt",
        applied_spec AS "appliedSpec"
       FROM managed_resources WHERE organization_id = $1 AND environment_id = $2 AND resource_type = $3
        AND name = $4 AND released_at IS NULL AND adoption IS NULL`,
      [organizationId, environmentId, resourceType, name]);
    if (!row || row.status !== 'healthy' || !row.appliedSpec) return null;
    const next = parse(row.spec);
    if (!sameManagedSpec(next, row.spec) || !sameManagedSpec(next, row.appliedSpec)) return null;
    const { appliedSpec: _applied, ...resource } = row;
    return { resource, change: null, unchanged: true as const };
  }

  /**
   * A bucket with a locked retention policy is never removed: OpenTofu would delete the files past
   * their retention time and then fail on the rest. Asked here, on the server, so every way into
   * the removal (page menu, Resources row menu, Settings tab) meets it; the worker asks again when
   * it plans the deletion (`assertNoLockedBucketDeletion`). The typed name is checked first, so a
   * wrong name never reaches Google. A bucket Google no longer has holds nothing to protect; any
   * other failed read refuses, because a deletion that cannot be checked is not started.
   *
   * OpenTofu deletes a managed bucket with every file in it, so the files are counted in Google
   * Cloud here too: a bucket that holds any (or whose files could not be listed) returns the
   * `not_empty` warning naming the number, which the removal asks before anything is queued.
   */
  async function bucketDeleteChecks(environmentId: string, resourceId: string, confirmation: unknown)
    : Promise<{ warning: OverridableWarning | null; counted?: CountedBucket } | null> {
    let bucket;
    try {
      bucket = await findBucket(pool, organizationId, 'managed', resourceId, hiddenTargetsOf(scope));
    } catch (error) {
      // Not a bucket of this account: the removal below answers it as it answers any other id.
      if (error instanceof BucketError && error.code === 'not_found') return null;
      throw error;
    }
    // Also a bucket never recorded as applied: a change that failed (or lost it) may have made it in Google Cloud.
    // `findBucket` finds every bucket that may be there (the teardown's rule); one Google does not have asks nothing.
    if (bucket.environmentId !== environmentId || bucket.disconnected) return null;
    parseManagedBucketDeleteRequest(confirmation, bucket.bucketName);
    if (!bucketsPort) throw new Error('Removing a bucket needs the Cloud Storage port to check its retention policy.');
    let metadata;
    try {
      metadata = await bucketsPort.readBucket({ projectId: bucket.projectId, bucketName: bucket.bucketName });
    } catch (error) {
      if (error instanceof BucketError && error.code === 'bucket_missing') return null;
      if (error instanceof BucketError) {
        throw new BucketError(error.code, `Soldeck could not check the bucket's retention policy in Google Cloud, so nothing was deleted. ${error.message} Try again.`,
          error.status);
      }
      throw error;
    }
    if (metadata.retentionPolicy?.isLocked) throw new BucketError('retention_locked', RETENTION_LOCKED_DELETE_MESSAGE);
    const [counted] = await countBuckets(bucketsPort, bucket.projectId, [bucket.bucketName]);
    return { warning: bucketDeleteWarning(counted!), counted };
  }

  /** A plain variable must not take the name a bound Secret is injected under. */
  async function assertNoSecretEnvCollision(environmentId: string, spec: JobSpec) {
    if (!spec.env?.length) return;
    const { rows } = await pool.query<{ name: string }>(
      `SELECT name FROM managed_resources WHERE organization_id = $1 AND environment_id = $2
        AND resource_type = 'secret' AND released_at IS NULL AND spec->'boundWorkloads' ? $3`,
      [organizationId, environmentId, spec.name]);
    const injected = new Map(rows.map(row => [secretEnvVarName(row.name), row.name]));
    const clash = spec.env.find(variable => injected.has(variable.name));
    if (clash) {
      throw new InvalidManagedResource(secretEnvClash.variable(clash.name, injected.get(clash.name)!));
    }
  }

  /**
   * The reverse: a Secret may not be bound to a Service or Job that already has a plain variable
   * under the name the Secret is injected as. Only new bindings are checked, so a Secret whose
   * bindings do not change (a new value, say) is never refused for them.
   */
  async function assertNoPlainEnvCollision(environmentId: string, secretName: string, bound: readonly string[],
    previouslyBound: readonly string[]) {
    const added = bound.filter(workload => !previouslyBound.includes(workload));
    if (!added.length) return;
    const variable = secretEnvVarName(secretName);
    const { rows: [clash] } = await pool.query<{ resourceType: 'service' | 'job'; name: string }>(
      `SELECT resource_type AS "resourceType", name FROM managed_resources
        WHERE organization_id = $1 AND environment_id = $2 AND resource_type IN ('service', 'job')
          AND released_at IS NULL AND status <> 'destroyed' AND name = ANY($3::text[])
          AND jsonb_typeof(spec->'env') = 'array'
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(spec->'env') variable WHERE variable->>'name' = $4)
        ORDER BY resource_type DESC, name LIMIT 1`,
      [organizationId, environmentId, added, variable]);
    if (clash) {
      throw new InvalidManagedResource(secretEnvClash.binding(variable, clash.resourceType === 'service' ? 'Service' : 'Job', clash.name));
    }
  }

  return {
    async listForEnvironment(environmentId: string, resourceType: ManagedExtraType) {
      await assertReachable(environmentId);
      return (await resources.listForEnvironment(environmentId)).filter(resource => resource.resourceType === resourceType);
    },

    /**
     * Every Managed Resource of the Environment in one read, with the same checks as the list of one
     * kind: the workspace snapshot (`GET /api/environments/{id}/workspace`) uses it instead of five reads.
     */
    async listAllForEnvironment(environmentId: string) {
      await assertReachable(environmentId);
      return resources.listForEnvironment(environmentId);
    },

    async upsertDatabase(environmentId: string, input: unknown, confirmOverrides?: ReadonlySet<string>) {
      const parsed = parseDatabaseSpec(input);
      const limitGiven = typeof input === 'object' && input !== null && (input as { diskAutoresizeLimitGb?: unknown }).diskAutoresizeLimitGb !== undefined;
      await assertReachable(environmentId);
      return resources.upsertResource(environmentId, 'database', parsed.name, null, (environment, existing) => {
        const stored = existing?.spec ?? existing?.appliedSpec;
        // New-database defaults (growth limit, point-in-time recovery, deletion protection) never change a stored database.
        const spec = keptSafetySettings({ ...parsed, diskAutoresizeLimitGb: keptGrowthLimit(parsed, limitGiven, stored) }, input, stored);
        if (spec.preferredZone && !spec.preferredZone.startsWith(environment.region + '-')) {
          throw new InvalidManagedResource(`Choose a zone in ${environment.region}.`);
        }
        const previousSize = existing?.appliedSpec?.storageGb;
        if (typeof previousSize === 'number' && spec.storageGb < previousSize) {
          throw new InvalidManagedResource('Cloud SQL storage cannot be reduced.');
        }
        const appliedReplicas = (existing?.appliedSpec as Partial<DatabaseSpec> | undefined)?.readReplicas ?? [];
        if (existing?.appliedSpec?.deletionProtection === true &&
            appliedReplicas.some(previous => !spec.readReplicas?.some(replica => replica.name === previous.name))) {
          throw new InvalidManagedResource('Apply database settings with deletion protection disabled before removing a read replica.');
        }
        for (const replica of spec.readReplicas ?? []) {
          const applied = appliedReplicas.find(previous => previous.name === replica.name);
          if (!applied) continue;
          if (replica.storageGb < applied.storageGb) {
            throw new InvalidManagedResource('Cloud SQL read replica storage cannot be reduced.');
          }
          if ((replica.region ?? environment.region) !== (applied.region ?? environment.region)) {
            throw new InvalidManagedResource('An existing Cloud SQL read replica cannot change region.');
          }
        }
        const previousMajor = postgresMajorVersion(existing?.appliedSpec?.postgresVersion);
        const nextMajor = postgresMajorVersion(spec.postgresVersion);
        if (previousMajor !== null && nextMajor !== null && nextMajor < previousMajor) {
          throw new InvalidManagedResource('PostgreSQL major version cannot be downgraded.');
        }
        return spec;
      }, undefined, { confirmOverrides });
    },

    async upsertSecret(environmentId: string, input: unknown, confirmOverrides?: ReadonlySet<string>) {
      const initialValue = (input as { initialValue?: unknown } | null)?.initialValue;
      const { value, ...spec } = parseSecretInput(initialValue === undefined || initialValue === ''
        ? input
        : { ...(input as object), value: (input as { value?: unknown }).value ?? initialValue });
      await assertReachable(environmentId);
      // Nothing uses the Secret yet: the value is all that changes, so no change follows it.
      if (value !== undefined && await secretValues.needsNoChange(environmentId, spec)) {
        return secretValues.writeWithoutChange(environmentId, spec, value, confirmOverrides);
      }
      return resources.upsertResource(environmentId, 'secret', spec.name, null, async (environment, existing, confirm) => {
        const previous = existing?.spec as Partial<SecretMetadata> | undefined;
        // A new Secret only: one that exists keeps its name and the variable it is injected as.
        const nameProblem = existing ? null : secretNameProblem(spec.name);
        if (nameProblem) throw new InvalidManagedResource(nameProblem);
        await assertNoPlainEnvCollision(environment.id, spec.name, spec.boundWorkloads, previous?.boundWorkloads ?? []);
        if (value === undefined) {
          return { ...spec, hasValue: previous?.hasValue === true, version: previous?.version };
        }
        if (!existing?.appliedSpec) {
          throw new InvalidManagedResource('A Secret gets its first value once it is provisioned. Create it without a value, then use Set value on it.');
        }
        // A value is written to Secret Manager when it is sent, before the change that waits for review
        // is applied (a workload reading the latest version gets it at its next start), so it is asked first.
        confirm(secretValues.warnings(environment, spec.name, true));
        return { ...spec, hasValue: true };
      }, undefined, {
        confirmOverrides,
        // Written only once every check that can still refuse the request (adopted workloads, a
        // database password cleanup of this Secret, a name in use) has passed.
        writeAfterChecks: value === undefined ? undefined
          : async (environment, prepared) => ({ ...prepared, version: await secretValues.writeVersion(environment, spec.name, value) }),
      });
    },

    /**
     * Creates a Bucket, or edits it in place (same name) through the same plan/apply as a Service.
     * A risky edit needs `confirmedRisks` (see managed-edits), and an edit that changes nothing
     * returns `{ unchanged: true }` without creating a structural change.
     */
    async upsertBucket(environmentId: string, input: unknown, confirmOverrides?: ReadonlySet<string>) {
      const confirmed = parseConfirmedRisks((input as { confirmedRisks?: unknown } | null)?.confirmedRisks);
      const { name } = parseBucketSpec(input);
      const unchanged = await unchangedEdit(environmentId, 'bucket', name, previous => parseBucketSpec(input, previous));
      if (unchanged) return unchanged;
      return resources.upsertResource(environmentId, 'bucket', name, null, (_environment, existing) => {
        const spec = parseBucketSpec(input, (existing?.spec ?? existing?.appliedSpec) as Partial<BucketSpec> | undefined);
        assertEditRisksConfirmed(bucketEditRisks(spec, existing
          ? [existing.spec as Partial<BucketSpec>, existing.appliedSpec as Partial<BucketSpec> | null]
          : []), confirmed);
        return spec;
      }, undefined, { confirmOverrides });
    },

    /** Creates a Job, or edits it in place (same name). Same rules as `upsertBucket`. */
    async upsertJob(environmentId: string, input: unknown, confirmOverrides?: ReadonlySet<string>) {
      const confirmed = parseConfirmedRisks((input as { confirmedRisks?: unknown } | null)?.confirmedRisks);
      const spec = parseJobSpec(input);
      const unchanged = await unchangedEdit(environmentId, 'job', spec.name, () => spec);
      if (unchanged) return unchanged;
      return resources.upsertResource(environmentId, 'job', spec.name, spec.computeDriver, async (_environment, existing) => {
        assertEditRisksConfirmed(jobEditRisks(spec, existing
          ? [existing.spec as Partial<JobSpec>, existing.appliedSpec as Partial<JobSpec> | null]
          : []), confirmed);
        await assertNoSecretEnvCollision(environmentId, spec);
        return spec;
      }, undefined, { confirmOverrides });
    },

    /**
     * Stages a removal. A Bucket needs its typed name, and `not_empty` confirmed when it holds files
     * (counted in Google Cloud now, see `bucketDeleteChecks`); a Database needs its typed instance name and
     * an explicit backup choice (see `parseDatabaseDeleteRequest`), which travels with the removal.
     */
    async removeManagedResource(environmentId: string, resourceId: string, resourceType?: ManagedExtraType, confirmation?: unknown,
      confirmOverrides?: ReadonlySet<string>) {
      if (!isUuid(resourceId)) throw new ManagedResourceNotFound('Managed Resource not found.');
      await assertReachable(environmentId);
      const bucketChecked = !resourceType || resourceType === 'bucket'
        ? await bucketDeleteChecks(environmentId, resourceId, confirmation) : null;
      return resources.removeResource(environmentId, resourceId,
        resource => {
          if (resource.resourceType === 'service' || (resourceType && resource.resourceType !== resourceType)) return false;
          if (resource.resourceType === 'bucket') parseManagedBucketDeleteRequest(confirmation, resource.name);
          return true;
        },
        resource => parseDatabaseDeleteRequest(confirmation, resource.name).backup, confirmOverrides,
        [bucketChecked?.warning ?? null], bucketChecked?.counted);
    },
  };
}
