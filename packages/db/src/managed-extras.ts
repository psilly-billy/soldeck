import type { ActorContext } from '../../core/src/actor';
import type { Pool } from 'pg';
import type { PgBoss } from 'pg-boss';
import { parseManagedBucketDeleteRequest } from '../../core/src/buckets';
import { parseDatabaseDeleteRequest } from '../../core/src/database-deletion';
import { isUuid } from '../../core/src/applications';
import {
  parseBucketSpec, parseDatabaseSpec, parseJobSpec, parseSecretInput, postgresMajorVersion, secretEnvVarName,
  type BucketSpec, type DatabaseSpec, type JobSpec, type ManagedExtraType, type SecretMetadata, type SecretValuePort,
} from '../../core/src/managed-extras';
import {
  assertEditRisksConfirmed, bucketEditRisks, jobEditRisks, parseConfirmedRisks, sameManagedSpec,
} from '../../core/src/managed-edits';
import { InvalidManagedResource, ManagedResourceNotFound, type ManagedResource } from '../../core/src/managed-resources';
import { managedResources } from './managed-resources';
import { isHiddenFrom } from './project-reach';

export function managedExtras(pool: Pool, boss: PgBoss, scope: string | ActorContext, secretPort?: SecretValuePort) {
  const organizationId = typeof scope === 'string' ? scope : scope.organizationId;
  const resources = managedResources(pool, boss, scope);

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
      throw new InvalidManagedResource(
        `${clash.name} is already set from the bound Secret ${injected.get(clash.name)}. Remove the variable or unbind the Secret.`);
    }
  }

  return {
    async listForEnvironment(environmentId: string, resourceType: ManagedExtraType) {
      await assertReachable(environmentId);
      return (await resources.listForEnvironment(environmentId)).filter(resource => resource.resourceType === resourceType);
    },

    async upsertDatabase(environmentId: string, input: unknown, confirmOverrides?: ReadonlySet<string>) {
      const spec = parseDatabaseSpec(input);
      await assertReachable(environmentId);
      return resources.upsertResource(environmentId, 'database', spec.name, null, (environment, existing) => {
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
      return resources.upsertResource(environmentId, 'secret', spec.name, null, async (environment, existing, confirm) => {
        const previous = existing?.spec as Partial<SecretMetadata> | undefined;
        if (value === undefined) {
          return { ...spec, hasValue: previous?.hasValue === true, version: previous?.version };
        }
        if (!existing?.appliedSpec) {
          throw new InvalidManagedResource('Secret containers must be provisioned first. Create the Secret without a value, then use Rotate value once it is provisioned.');
        }
        if (environment.protectionTier === 'protected') {
          confirm([{
            code: 'protected_environment',
            message: `${environment.name} is a protected environment. This writes a new value for the secret ${spec.name} right away.`,
          }]);
        }
        if (!secretPort) throw new InvalidManagedResource('Configure a Secret value adapter before writing a value.');
        try {
          const { version } = await secretPort.writeVersion({
            organizationId, environmentId, projectId: environment.projectId, name: spec.name,
          }, value);
          if (!/^[1-9][0-9]{0,19}$/.test(version)) {
            throw new Error();
          }
          return { ...spec, hasValue: true, version };
        } catch {
          throw new InvalidManagedResource('The Secret version could not be written.');
        }
      }, undefined, { confirmOverrides });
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
     * Stages a removal. A Bucket needs its typed name; a Database needs its typed instance name and
     * an explicit backup choice (see `parseDatabaseDeleteRequest`), which travels with the removal.
     */
    async removeManagedResource(environmentId: string, resourceId: string, resourceType?: ManagedExtraType, confirmation?: unknown,
      confirmOverrides?: ReadonlySet<string>) {
      if (!isUuid(resourceId)) throw new ManagedResourceNotFound('Managed Resource not found.');
      await assertReachable(environmentId);
      return resources.removeResource(environmentId, resourceId,
        resource => {
          if (resource.resourceType === 'service' || (resourceType && resource.resourceType !== resourceType)) return false;
          if (resource.resourceType === 'bucket') parseManagedBucketDeleteRequest(confirmation, resource.name);
          return true;
        },
        resource => parseDatabaseDeleteRequest(confirmation, resource.name).backup, confirmOverrides);
    },
  };
}
