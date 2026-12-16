/**
 * Writing a Managed Secret's value. Secret Manager has no draft versions, so a value is written to
 * Google Cloud when it is sent, never held for review. What that write leaves for OpenTofu decides
 * whether a structural change follows it:
 *
 * - A Service or Job that OpenTofu manages uses the Secret: the change follows, because it mounts
 *   the new version into the workload (`upsertSecret` in managed-extras.ts).
 * - Nothing uses it yet: the value is all that changed in Google Cloud. Soldeck records it as
 *   applied at once and asks for no change, so no change with nothing to do waits for approval and
 *   blocks the environment, and no discard can make Soldeck forget a value Google holds.
 */
import type { Pool, PoolClient } from 'pg';
import type { ActorContext } from '../../core/src/actor';
import { changesWaitForReview } from '../../core/src/applications';
import { sameSecretVariables, type SecretSpec, type SecretValuePort } from '../../core/src/managed-extras';
import {
  EnvironmentLockedError, InvalidManagedResource, type ManagedResource,
} from '../../core/src/managed-resources';
import { requireOverrides, type OverridableWarning } from '../../core/src/overrides';
import { hiddenTargetsOf } from './project-reach';
import { assertNoSecretCleanup, assertUnlocked } from './internal/structural-change-checks';
import {
  findEnvironment, reconcileStuckChanges, transaction, type TargetEnvironment,
} from './internal/structural-change-records';

const resourceColumns = `id, organization_id AS "organizationId", environment_id AS "environmentId",
  resource_type AS "resourceType", name, compute_driver AS "computeDriver", spec, status,
  console_url AS "consoleUrl", created_at::text AS "createdAt", updated_at::text AS "updatedAt"`;

const NO_CHANGE_FOLLOWS = 'No service or job uses the secret yet, so no change follows it.';

/**
 * A refusal from Google (permission, an API that is off, a quota, the sign-in): passed on, so the
 * user reads Google's reason (the API answers it as every route does). Matched on the name, as
 * apps/web/src/gcp-refusal-response.ts does, so the class need not cross the package boundary.
 * Its text never holds the value: the adapter redacts it from what Google says.
 */
function isGoogleError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'GcpApiError' || error.name === 'GcpCredentialsError');
}

function sameNames(a: readonly string[] | undefined, b: readonly string[] | undefined) {
  const left = [...new Set(a ?? [])].sort();
  const right = [...new Set(b ?? [])].sort();
  return left.length === right.length && left.every((name, index) => name === right[index]);
}

export function secretValueWrites(pool: Pool, scope: string | ActorContext, secretPort: SecretValuePort | undefined) {
  const organizationId = typeof scope === 'string' ? scope : scope.organizationId;
  const actorName = typeof scope === 'string' ? 'local operator' : scope.actor;

  /**
   * The "Are you sure?" of a value write in an environment that reviews its changes: the value is
   * written right away. `followed` says whether a change follows it for the workloads.
   */
  function warnings(environment: TargetEnvironment, name: string, followed: boolean): OverridableWarning[] {
    if (environment.protectionTier === 'protected') {
      return [{
        code: 'protected_environment',
        message: followed
          ? `${environment.name} is a protected environment. This writes a new value for the secret ${name} right away, `
            + 'before you review the change that follows it.'
          : `${environment.name} is a protected environment. This writes a new value for the secret ${name} to Google Cloud right away. `
            + NO_CHANGE_FOLLOWS,
      }];
    }
    if (changesWaitForReview(environment)) {
      return [{
        code: 'runs_before_review',
        message: `${environment.name} reviews its changes, but a new secret value is not held for review: this writes a new value `
          + `for the secret ${name} to Google Cloud right away. `
          + (followed ? 'A service or job that reads the latest version gets it at its next start.' : NO_CHANGE_FOLLOWS),
      }];
    }
    return [];
  }

  /** Writes the value to Secret Manager and answers the version Google gave it. */
  async function writeVersion(environment: TargetEnvironment, name: string, value: string): Promise<string> {
    if (!secretPort) throw new InvalidManagedResource('Configure a Secret value adapter before writing a value.');
    let version: string;
    try {
      ({ version } = await secretPort.writeVersion({
        organizationId, environmentId: environment.id, projectId: environment.projectId, name,
      }, value));
    } catch (error) {
      if (isGoogleError(error)) throw error;
      // Anything else may quote the value, so its text goes nowhere.
      throw new InvalidManagedResource('The Secret version could not be written.');
    }
    if (!/^[1-9][0-9]{0,19}$/.test(version)) throw new InvalidManagedResource('The Secret version could not be written.');
    return version;
  }

  /**
   * The Secret, when a new value of it needs no structural change: it is applied and healthy, the
   * request keeps its bindings and their variable names (a request without names keeps the stored
   * ones), and no Service or Job that OpenTofu manages (one applied at least
   * once) is bound to it. Such a workload mounts the Secret by version, so a new value changes it;
   * a bound name that is not one yet gets the recorded value when it is created. Otherwise null.
   */
  async function unusedSecret(db: Pool | PoolClient, environmentId: string, spec: SecretSpec, lock = '') {
    const { rows: [secret] } = await db.query<ManagedResource & { appliedSpec: Record<string, unknown> | null }>(
      `SELECT ${resourceColumns}, applied_spec AS "appliedSpec" FROM managed_resources
        WHERE organization_id = $1 AND environment_id = $2 AND resource_type = 'secret' AND name = $3
          AND released_at IS NULL AND adoption IS NULL ${lock}`,
      [organizationId, environmentId, spec.name]);
    if (!secret || secret.status !== 'healthy' || !secret.appliedSpec) return null;
    const applied = secret.appliedSpec.boundWorkloads as string[] | undefined;
    if (!sameNames(spec.boundWorkloads, applied) || !sameNames(secret.spec.boundWorkloads as string[] | undefined, applied)) return null;
    const bound = applied ?? [];
    if (!sameSecretVariables(secret.spec.variables, secret.appliedSpec.variables, spec.name, bound)
        || (spec.variables !== undefined && !sameSecretVariables(spec.variables, secret.appliedSpec.variables, spec.name, bound))) return null;
    if (!applied?.length) return secret;
    const { rowCount } = await db.query(`SELECT 1 FROM managed_resources
      WHERE organization_id = $1 AND environment_id = $2 AND resource_type IN ('service', 'job')
        AND released_at IS NULL AND adoption IS NULL AND applied_spec IS NOT NULL AND name = ANY($3::text[]) LIMIT 1`,
    [organizationId, environmentId, applied]);
    return rowCount ? null : secret;
  }

  return {
    warnings,
    writeVersion,

    /** True when a new value of this Secret needs no structural change (see `unusedSecret`). */
    async needsNoChange(environmentId: string, spec: SecretSpec) {
      return Boolean(await unusedSecret(pool, environmentId, spec));
    },

    /**
     * Writes the value of a Secret nothing uses yet and records it as applied, with no structural
     * change. The same checks as a change: the environment is connected and has nothing in progress,
     * and the request accepted the warnings. The Activity entry names the version, never the value.
     */
    async writeWithoutChange(environmentId: string, spec: SecretSpec, value: string, confirmOverrides: ReadonlySet<string> = new Set()) {
      await reconcileStuckChanges(pool, organizationId, environmentId);
      await assertUnlocked(pool, organizationId, environmentId, undefined, true, confirmOverrides);
      const queue = typeof scope === 'string' ? undefined : { organizationId, environmentId, hiddenCloudTargetIds: hiddenTargetsOf(scope) };
      return transaction(pool, async client => {
        const environment = await findEnvironment(client, scope, environmentId, 'FOR UPDATE OF e');
        await assertUnlocked(client, organizationId, environmentId, undefined, true, confirmOverrides);
        if (environment.disconnected) throw new InvalidManagedResource('Connect the project before changing Managed Resources.');
        const secret = await unusedSecret(client, environmentId, spec, 'FOR UPDATE');
        if (!secret) throw new EnvironmentLockedError('This Secret changed while the value was being sent. Nothing was written. Try again.');
        // A failed database password change may still have to clean up a candidate value in this Secret.
        await assertNoSecretCleanup(client, environment.projectId, [spec.name]);
        const accepted = requireOverrides(confirmOverrides, warnings(environment, spec.name, false)).map(warning => warning.code);
        const version = await writeVersion(environment, spec.name, value);
        const recorded = { hasValue: true, version };
        const { rows: [resource] } = await client.query<ManagedResource>(`UPDATE managed_resources
          SET spec = spec || $4::jsonb, applied_spec = applied_spec || $4::jsonb, updated_at = clock_timestamp()
          WHERE organization_id = $1 AND environment_id = $2 AND id = $3 RETURNING ${resourceColumns}`,
        [organizationId, environmentId, secret.id, recorded]);
        await client.query(`INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id,
          actor, action, outcome, details) VALUES ($1, $2, $3, $4, $5, 'secret_value_set', 'succeeded', $6)`,
        [organizationId, environment.applicationId, environment.id, environment.cloudTargetId, actorName,
          { resourceId: secret.id, name: spec.name, version, ...(accepted.length ? { acceptedOverrides: accepted } : {}) }]);
        return { resource, change: null };
      }, queue);
    },
  };
}
