/** Checks a structural change request must pass before it is planned, confirmed or recovered. */
import { hasActiveBucketOperationForEnvironment } from '../buckets';
import { assertOwnershipEnvironmentAvailable } from '../ownership-reservations';
import { hasActiveServiceTrafficOperation, reconcileOrphanedRollbacks } from '../deployments';
import type { Pool, PoolClient } from 'pg';
import { workloadEnvClash } from '../../../core/src/managed-extras';
import {
  EnvironmentLockedError, InvalidConfirmationError, InvalidManagedResource, MAX_ENVIRONMENT_DOMAINS, StalePreviewError, type ChangeApproval,
  type StructuralChange, type StructuralRecoveryRequest,
} from '../../../core/src/managed-resources';
import { changeColumns, activeStatuses } from './structural-change-records';

export async function assertUnlocked(
  db: Pool | PoolClient,
  organizationId: string,
  environmentId: string,
  bypassAdminMutationId: string | undefined,
  reconcileRollbacks: boolean,
  /** The request's accepted warnings; `null` skips the copied-database warning (a preview). */
  confirmed: ReadonlySet<string> | null,
) {
  await assertOwnershipEnvironmentAvailable(db, organizationId, environmentId, confirmed);
  const databaseOperations = await db.query(`SELECT 1 FROM operations WHERE organization_id=$1
    AND status IN ('awaiting_confirmation','queued','running') AND left(operation_type, 3) = 'db_'
    AND (environment_id=$2 OR parameters->>'sourceEnvironmentId'=$2::text) LIMIT 1`, [organizationId, environmentId]);
  const adminReservations = await db.query(`SELECT 1 FROM database_admin_mutations dam
    WHERE dam.reservation_released_at IS NULL
      AND ($3::uuid IS NULL OR dam.id <> $3::uuid)
      AND (
      (dam.organization_id = $1 AND dam.environment_id = $2)
      OR EXISTS (
        SELECT 1 FROM managed_resources mr
        JOIN environments e ON (e.organization_id,e.id) = (mr.organization_id,mr.environment_id)
        JOIN cloud_targets ct ON (ct.organization_id,ct.id) = (e.organization_id,e.cloud_target_id)
        WHERE mr.organization_id = $1 AND mr.environment_id = $2 AND mr.resource_type = 'database'
          AND ct.project_id = dam.project_id AND mr.name = dam.instance_name
      )
    ) LIMIT 1`, [organizationId, environmentId, bypassAdminMutationId ?? null]);
  if (adminReservations.rowCount) throw new EnvironmentLockedError('This Environment has an active database administration mutation.');
  if (databaseOperations.rowCount) throw new EnvironmentLockedError('This Environment has an active database operation.');
  if (await hasActiveServiceTrafficOperation(db, organizationId, environmentId)) {
    throw new EnvironmentLockedError('This Environment has an active Service traffic Operation.');
  }
  if (await hasActiveBucketOperationForEnvironment(db, organizationId, environmentId)) {
    throw new EnvironmentLockedError('This project has an active bucket deletion.');
  }
  const active = await db.query(`SELECT 1 FROM structural_changes WHERE organization_id = $1
    AND environment_id = $2 AND status IN ${activeStatuses}`, [organizationId, environmentId]);
  if (active.rowCount) throw new EnvironmentLockedError('This Environment already has an active structural change.');
  const activeTeardown = await db.query(
    `SELECT 1 FROM environment_teardowns WHERE organization_id = $1 AND environment_id = $2
     AND status IN ('planning', 'awaiting_confirmation', 'destroying', 'auditing', 'recovery_required')`,
    [organizationId, environmentId],
  );
  if (activeTeardown.rowCount) {
    throw new EnvironmentLockedError('This Environment has an active teardown Operation.');
  }
  if (reconcileRollbacks) await reconcileOrphanedRollbacks(db, organizationId, environmentId);
  const activeDeployment = await db.query(
    `SELECT 1 FROM deployments WHERE organization_id = $1 AND environment_id = $2
     AND status IN ('queued', 'building', 'migrating', 'rolling_out') LIMIT 1`,
    [organizationId, environmentId],
  );
  if (activeDeployment.rowCount) {
    throw new EnvironmentLockedError('This Environment has an active deployment.');
  }
}

/**
 * Takes the per-project lock of each named Secret (in a fixed order, so two requests never wait on each
 * other) and refuses while a failed database password change still has to clean up a candidate value in
 * one of them. Every write to a Secret's value or bindings goes through here, before the value reaches Google.
 */
export async function assertNoSecretCleanup(client: PoolClient, projectId: string, secretIds: Iterable<string>,
  bypassAdminMutationId?: string) {
  const sorted = [...new Set(secretIds)].sort();
  for (const secretId of sorted) {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`secret-cleanup/${projectId}/${secretId}`]);
  }
  if (sorted.length === 0) return;
  const conflictingCleanup = await client.query(
    `SELECT 1 FROM database_admin_mutations
     WHERE project_id = $1
       AND destination_secret_id = ANY($2::text[])
       AND status = 'failed'
       AND cleanup_state IN ('pending', 'failed')
       AND reservation_released_at IS NULL
       AND (recovery_evidence->'destinationCandidateCleanup'->>'eligible') = 'true'
       AND ($3::uuid IS NULL OR id <> $3::uuid)
     LIMIT 1`,
    [projectId, sorted, bypassAdminMutationId ?? null],
  );
  if (conflictingCleanup.rowCount) {
    throw new EnvironmentLockedError('A database password candidate cleanup for this Secret is in progress; retry once cleanup completes.');
  }
}

export function parseRecoveryRequest(input: unknown): StructuralRecoveryRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new InvalidManagedResource('Send a JSON object for structural recovery.');
  }
  const body = input as Record<string, unknown>;
  const { action, confirmationText } = body;
  if (action !== 'abandon_for_replan' && action !== 'reverify_and_resume') {
    throw new InvalidManagedResource('Choose a structural recovery action.');
  }
  const keys = ['action', 'confirmationText'];
  if (action === 'abandon_for_replan') {
    keys.push('evidenceRef', 'explanation', 'backendLockConfirmedFree', 'acceptsReplanResponsibility');
  } else {
    keys.push('releaseLockId');
  }
  if (Object.keys(body).some(key => !keys.includes(key))) {
    throw new InvalidManagedResource('The recovery request contains an unknown field.');
  }
  if (confirmationText !== undefined && typeof confirmationText !== 'string') {
    throw new InvalidConfirmationError('The Environment confirmation must be text.');
  }
  if (action === 'reverify_and_resume') {
    const { releaseLockId } = body;
    if (releaseLockId === undefined) return { action, confirmationText };
    // A lock ID is the generation of the lock object: digits only.
    if (typeof releaseLockId !== 'string' || !/^\d{1,30}$/.test(releaseLockId)) {
      throw new InvalidManagedResource('Send the lock ID shown in the message, digits only.');
    }
    return { action, confirmationText, releaseLockId };
  }

  const { evidenceRef, explanation, backendLockConfirmedFree, acceptsReplanResponsibility } = body;
  if (typeof evidenceRef !== 'string' || !evidenceRef.trim() || evidenceRef.length > 256) {
    throw new InvalidManagedResource('Say what you checked, in 1 to 256 characters.');
  }
  if (typeof explanation !== 'string' || explanation.trim().length < 10 || explanation.length > 1000) {
    throw new InvalidManagedResource('Say why you are discarding the change, in 10 to 1000 characters.');
  }
  if (backendLockConfirmedFree !== true || acceptsReplanResponsibility !== true) {
    throw new InvalidManagedResource('Confirm that no other run is changing this environment and that you will make a new change if one is still needed.');
  }
  return { action, confirmationText, evidenceRef, explanation, backendLockConfirmedFree, acceptsReplanResponsibility };
}

export function notWaiting(change: StructuralChange) {
  return new StalePreviewError(change.status === 'discarded'
    ? 'This change was discarded. Nothing was applied.'
    : 'This change is no longer waiting for approval. Refresh the page to see where it is.');
}

/**
 * Locks a waiting change for an approval or a discard, and checks that the request answers the step
 * the change is at now, with the token that came with that step.
 */
export async function lockWaitingChange(client: PoolClient, organizationId: string, changeId: string, approval: ChangeApproval) {
  const { rows: [waiting] } = await client.query<StructuralChange & { token: string | null; heldForAdminMutationId: string | null }>(
    `SELECT ${changeColumns}, confirmation_token::text AS token, held_for_admin_mutation_id AS "heldForAdminMutationId"
     FROM structural_changes WHERE organization_id = $1 AND id = $2 FOR UPDATE`, [organizationId, changeId]);
  if (!waiting || waiting.status !== 'awaiting_confirmation' || !waiting.token) throw notWaiting(waiting ?? { status: 'failed' } as StructuralChange);
  if (waiting.heldForAdminMutationId) {
    throw new InvalidConfirmationError(
      'This structural change is held for a prepared database password cutover and must be released via database cutover approval.',
    );
  }
  const step = waiting.awaitingSetup ? 'records_bucket' : 'change';
  if (approval?.step !== step || approval.previewToken !== waiting.token.toLowerCase()) {
    throw new StalePreviewError(step === 'records_bucket'
      ? 'This change is waiting for its records bucket step, not the one this page showed. Refresh the page and review it again.'
      : approval.step === 'records_bucket'
        ? 'The records bucket step was already approved. The change now has its own preview: refresh the page and review it.'
        : 'The preview changed since this page showed it. Refresh the page and review the new preview.');
  }
  return waiting;
}

/**
 * A Service's plain variable, or a variable that gets its own address (`ownUrlEnv`), must not take
 * the variable name a Secret bound to it is given under.
 */
export async function assertNoBoundSecretEnvClash(db: Pool | PoolClient, organizationId: string, environmentId: string,
  spec: { name: string; env?: { name: string }[]; ownUrlEnv?: string[] }) {
  const env = [...(spec.env ?? []), ...(spec.ownUrlEnv ?? []).map(name => ({ name }))];
  if (!env.length) return;
  const { rows } = await db.query<{ name: string; boundWorkloads: unknown; variables: unknown }>(`SELECT name,
      spec->'boundWorkloads' AS "boundWorkloads", spec->'variables' AS variables FROM managed_resources
    WHERE organization_id = $1 AND environment_id = $2 AND resource_type = 'secret' AND released_at IS NULL
      AND spec->'boundWorkloads' ? $3 ORDER BY name`, [organizationId, environmentId, spec.name]);
  const clash = workloadEnvClash({ kind: 'Service', name: spec.name, env }, rows);
  if (clash) throw new InvalidManagedResource(clash);
}

/**
 * A domain belongs to one service of a project: its DNS can point at one load balancer only. Each
 * domain newly given to a service must not be a domain of another live service in any environment of
 * the same project, and the environment's load balancer serves at most `MAX_ENVIRONMENT_DOMAINS`
 * (Google allows 15 certificates on one HTTPS proxy). Only new names are checked against other
 * services, so a service can always be saved with the domains it has.
 */
export async function assertDomainsAreFree(db: Pool | PoolClient, organizationId: string, environmentId: string,
  serviceName: string, domains: readonly string[], previous: readonly string[]) {
  if (!domains.length) return;
  const { rows } = await db.query<{ name: string; domains: string[]; here: boolean }>(`
    SELECT mr.name, mr.environment_id = $2 AS here, ARRAY(SELECT DISTINCT domain FROM (
        SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(mr.spec->'domains') = 'array' THEN mr.spec->'domains' ELSE '[]'::jsonb END) AS domain
        UNION ALL
        SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(mr.applied_spec->'domains') = 'array' THEN mr.applied_spec->'domains' ELSE '[]'::jsonb END)
      ) listed) AS domains
    FROM managed_resources mr
    JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
    JOIN environments mine ON mine.organization_id = $1 AND mine.id = $2
    WHERE mr.organization_id = $1 AND e.cloud_target_id = mine.cloud_target_id AND mr.resource_type = 'service'
      AND mr.released_at IS NULL AND mr.status <> 'destroyed'
      AND NOT (mr.environment_id = $2 AND mr.name = $3)`, [organizationId, environmentId, serviceName]);
  const added = domains.filter(domain => !previous.includes(domain));
  for (const domain of added) {
    const owner = rows.find(row => row.domains.includes(domain));
    if (owner) {
      throw new InvalidManagedResource(`${domain} is already a domain of service ${owner.name} in this project. `
        + 'A domain can belong to one service. Remove it there first.');
    }
  }
  const others = new Set(rows.filter(row => row.here).flatMap(row => row.domains));
  const total = new Set([...others, ...domains]).size;
  if (total > MAX_ENVIRONMENT_DOMAINS && added.length) {
    throw new InvalidManagedResource(`An environment's load balancer serves at most ${MAX_ENVIRONMENT_DOMAINS} domains, `
      + `and this would make ${total}. Remove a domain first, or use another environment.`);
  }
}

/**
 * Each service newly allowed to call a service must be a service Soldeck created in the same
 * Environment: the grant goes to its own service account, which only such a service has. Only new
 * names are checked, so a service whose caller was deleted since can still be edited.
 */
export async function assertInvokersAreServices(db: Pool | PoolClient, organizationId: string, environmentId: string,
  invokers: readonly string[], previous: readonly string[]) {
  const added = invokers.filter(name => !previous.includes(name));
  if (!added.length) return;
  const { rows } = await db.query<{ name: string }>(`SELECT name FROM managed_resources
    WHERE organization_id = $1 AND environment_id = $2 AND resource_type = 'service' AND name = ANY($3::text[])
      AND adoption IS NULL AND released_at IS NULL AND status <> 'destroyed'`, [organizationId, environmentId, added]);
  const found = new Set(rows.map(row => row.name));
  const missing = added.find(name => !found.has(name));
  if (missing) {
    throw new InvalidManagedResource(`${missing} is not a service Soldeck created in this environment. `
      + 'Choose services of this environment that may call this one.');
  }
}
