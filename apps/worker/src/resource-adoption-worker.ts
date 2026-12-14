import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  ensureOwnershipQueue, OWNERSHIP_QUEUE, OWNERSHIP_RECONCILIATION_QUEUE, ownershipColumns, reconcileOwnershipChangesEverywhere, ownershipTransaction, readOwnershipEnvironment,
  recordClaimAudit, type OwnershipJob,
} from '../../../packages/db/src/resource-adoption';
import { backgroundHiddenTargets, runBackgroundSweep } from '../../../packages/db/src/background-work';
import { unconfirmedInstallConflict } from '../../../packages/db/src/install-identity';
import type { OwnershipChange, OwnershipPreview } from '../../../packages/core/src/resource-adoption';
import { CLAIM_NO_CHECKER_REFUSAL, type ClaimLiveCheck, type ResourceClaimRecord } from '../../../packages/core/src/resource-claim';
import { OwnershipFailure, StaleOwnershipPreview, type AdoptionExecutionPort, type OwnershipSnapshot } from './resource-adoption-adapter';
import { limitMessage, redactSensitiveText } from './tofu-command';
import type { ClaimLiveCheckPort } from './resource-claim-check';

interface Checkpoint {
  snapshot: OwnershipSnapshot;
  environmentName: string;
  protectionTier: string;
  mutationStarted?: boolean;
  /** The recorded claim ("This is mine"), set by the server at request time and kept through every phase. */
  claim?: ResourceClaimRecord;
  /** The last live-install check of a claim. */
  claimCheck?: ClaimLiveCheck;
  /** "Are you sure?" warnings the user accepted at request time, re-checked at confirm. */
  acceptedOverrides?: string[];
}

type Row = OwnershipChange & { checkpoint: Checkpoint | null; confirmedOverrides: string[] };

async function load(db: Pool | PoolClient, job: OwnershipJob, lock = false) {
  const { rows: [change] } = await db.query<Row>(`SELECT ${ownershipColumns}, execution_metadata AS checkpoint,
    confirmed_overrides AS "confirmedOverrides" FROM resource_ownership_changes WHERE organization_id = $1 AND id = $2 ${lock ? 'FOR UPDATE' : ''}`, [job.organizationId, job.id]);
  if (change?.checkpoint?.claim) change.claim = change.checkpoint.claim;
  return change;
}

/** A claim refused by the worker: the change fails with this sentence (never recovery). */
class ClaimRefused extends Error {
  constructor(message: string, readonly liveCheck?: ClaimLiveCheck) {
    super(message);
  }
}

/**
 * The worker's claim gate, before planning and again right before importing: the target
 * Environment is not in install conflict (unless the user accepted the `copied_database` warning
 * for this change), and no live install still names the claimed environment.
 */
async function checkClaim(pool: Pool, change: Row, claim: ResourceClaimRecord, checker: ClaimLiveCheckPort | undefined) {
  const conflict = change.environmentId
    ? await unconfirmedInstallConflict(pool, change.organizationId, change.environmentId,
      [...(change.checkpoint?.acceptedOverrides ?? []), ...change.confirmedOverrides])
    : null;
  if (conflict) throw new ClaimRefused(conflict.reason);
  if (!checker) throw new ClaimRefused(CLAIM_NO_CHECKER_REFUSAL);
  const liveCheck = await checker.check(change, claim);
  if (!liveCheck.allowed) throw new ClaimRefused(liveCheck.message, liveCheck);
  return liveCheck;
}

/**
 * The Activity entry of a claim's outcome, in the transaction that records the outcome: whoever reads
 * the outcome finds the entry too. An entry that cannot be written (it never holds back the outcome)
 * is rolled back alone, to its savepoint.
 */
async function claimAudit(client: PoolClient, change: OwnershipChange, claim: ResourceClaimRecord,
  step: 'refused' | 'succeeded' | 'failed', details: Record<string, unknown>) {
  await client.query('SAVEPOINT claim_audit');
  try {
    await recordClaimAudit(client, {
      organizationId: change.organizationId, cloudTargetId: change.cloudTargetId, environmentId: change.environmentId,
      actor: 'soldeck worker', step, outcome: step,
      details: { ...claim, ownershipChangeId: change.id, externalResourceId: change.externalResourceId, ...details },
    });
    await client.query('RELEASE SAVEPOINT claim_audit');
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT claim_audit');
  }
}

async function currentEnvironment(client: PoolClient, change: OwnershipChange) {
  if (!change.environmentId) throw new StaleOwnershipPreview('The Environment was deleted.');
  const environment = await readOwnershipEnvironment(client, change.organizationId, change.environmentId, true);
  if (environment.disconnected || environment.target !== change.cloudTargetId ||
      environment.project !== change.identity.projectId || environment.region !== change.identity.region) {
    throw new StaleOwnershipPreview('The Cloud Target changed. Request a new preview.');
  }
  return environment;
}

/**
 * Marks the dependencies Soldeck already has in its inventory. Only the project of the change is
 * searched. The worker runs for no account, and what it stores here is read by every account that
 * reaches this project: a resource of another stored project may be in a project that account
 * cannot reach, so it is left exactly as a dependency Soldeck does not know (no id, and only what
 * Google answered about it).
 */
async function resolveDependencies(db: Pool, change: OwnershipChange, preview: OwnershipPreview) {
  for (const dependency of preview.dependencies) {
    const [project, region, native] = dependency.resourceType === 'database'
      ? dependency.nativeName.split(':') : dependency.nativeName.split('/').filter((_, index) => index % 2);
    if (project !== change.identity.projectId) continue;
    const { rows: [row] } = await db.query<{ id: string }>(`SELECT er.id
      FROM external_resources er
      WHERE er.organization_id = $1 AND er.cloud_target_id = $2
        AND er.resource_type = $3 AND er.native_name = $4
        AND ($5::text IS NULL OR er.region = $5)
      ORDER BY er.id LIMIT 1`, [change.organizationId, change.cloudTargetId, dependency.resourceType,
      native ?? region, dependency.resourceType === 'database' ? region : null]);
    if (row) {
      dependency.externalResourceId = row.id;
      if (dependency.resolution !== 'missing') dependency.resolution = 'resolved';
    }
  }
}

async function finish(client: PoolClient, change: Row) {
  const { organizationId, environmentId, managedResourceId, cloudTargetId, identity } = change;
  const { projectId, region, nativeName } = identity;
  const consoleUrl = `https://console.cloud.google.com/run/detail/${region}/${nativeName}/metrics?project=${projectId}`;
  if (change.action === 'adopt') {
    const preview = change.preview;
    if (!preview?.spec) throw new Error('The saved adoption preview is incomplete.');
    // The kept summary is read with the service by every account: it names each dependency as Cloud Run
    // does and carries no id of another row.
    const dependencies = preview.dependencies.map(({ externalResourceId: _inventoryId, ...dependency }) => dependency);
    const summary = { identity, adoptedAt: new Date().toISOString(), dependencies, limitations: preview.limitations };
    const result = await client.query(`INSERT INTO managed_resources
        (organization_id, environment_id, id, resource_type, name, compute_driver, spec, applied_spec, status, console_url, adoption)
      VALUES ($1,$2,$3,'service',$4,'cloud_run',$5,$5,'healthy',$6,$7)
      ON CONFLICT (organization_id, environment_id, resource_type, name) DO UPDATE
        SET spec = EXCLUDED.spec, applied_spec = EXCLUDED.applied_spec, status = 'healthy',
          console_url = EXCLUDED.console_url, adoption = EXCLUDED.adoption, released_at = NULL, updated_at = clock_timestamp()
        WHERE managed_resources.id = EXCLUDED.id AND managed_resources.released_at IS NOT NULL
          AND managed_resources.adoption IS NOT NULL`,
    [organizationId, environmentId, managedResourceId, nativeName, preview.spec, consoleUrl, summary]);
    if (result.rowCount !== 1) throw new Error('The managed resource identity changed.');
    await client.query(`DELETE FROM external_resources WHERE organization_id = $1 AND cloud_target_id = $2
      AND native_name = $3 AND region = $4 AND resource_type = 'service'`, [organizationId, cloudTargetId, nativeName, region]);
  } else {
    const result = await client.query(`UPDATE managed_resources SET released_at = clock_timestamp(), updated_at = clock_timestamp()
      WHERE organization_id = $1 AND environment_id = $2 AND id = $3 AND adoption IS NOT NULL AND released_at IS NULL`,
    [organizationId, environmentId, managedResourceId]);
    if (result.rowCount !== 1) throw new Error('The managed resource identity changed.');
    const { rows: [external] } = await client.query<{ id: string }>(`INSERT INTO external_resources
      (organization_id, cloud_target_id, resource_type, native_name, region) VALUES ($1,$2,'service',$3,$4)
      ON CONFLICT (organization_id, cloud_target_id, resource_type, region, native_name)
      DO UPDATE SET last_synced_at = clock_timestamp() RETURNING id`, [organizationId, cloudTargetId, nativeName, region]);
    change.externalResourceId = external.id;
  }
  await client.query(`UPDATE resource_ownership_changes SET status = 'succeeded', completed_at = clock_timestamp(),
    error_message = NULL, external_resource_id = $3, receipt = $4 WHERE organization_id = $1 AND id = $2`,
  [organizationId, change.id, change.externalResourceId, { action: change.action, identity, verifiedAt: new Date().toISOString() }]);
}

const RECONCILIATION_NEEDED = 'The isolated state change needs administrator reconciliation.';

/** True for a failure whose message is written for the user (it is stored and shown as it is). */
function isExplained(error: unknown): error is Error {
  return error instanceof StaleOwnershipPreview || error instanceof ClaimRefused || error instanceof OwnershipFailure;
}

/** The sentence a failure is stored and shown with: the adapter's own reason when it gave one for the user. */
function failureMessage(error: unknown, unforeseen: string): string {
  return isExplained(error) ? error.message : unforeseen;
}

/**
 * Writes the original error to the worker log, once. A stale preview and a refused claim are
 * ordinary outcomes whose whole text is stored, so they are not logged, unless they leave the change
 * waiting for recovery (`recovery`): whatever stops a change half way is always in the log. Secrets
 * are removed; local paths stay, because the log is on the user's own machine and the paths help to
 * find the cause.
 */
function logFailure(change: OwnershipChange, phase: OwnershipJob['phase'], error: unknown, recovery = false) {
  if (!recovery && (error instanceof StaleOwnershipPreview || error instanceof ClaimRefused)) return;
  const original: unknown = error instanceof OwnershipFailure && error.cause !== undefined ? error.cause : error;
  const detail = original instanceof Error
    ? [original.stack ?? `${original.name}: ${original.message}`,
      'detail' in original && typeof original.detail === 'string' ? original.detail : ''].filter(Boolean).join(' | ')
    : String(original);
  console.error(`Ownership change ${change.id} (${change.action} of ${change.identity.nativeName}, ${phase}) failed: `
    + redactSensitiveText(detail, { keepPaths: true }));
}

/** How often a running preview checks whether its change was cancelled. */
export const PREVIEW_CANCEL_CHECK_MS = 2_000;

/**
 * Aborts when the change leaves `planning` (the user cancelled it), so OpenTofu is stopped and no
 * plan is saved for a change nobody waits for. Call `stop` when the preview ends.
 */
function watchCancel(pool: Pool, job: OwnershipJob, everyMs: number) {
  const controller = new AbortController();
  const timer = setInterval(() => {
    void pool.query<{ status: string }>(`SELECT status FROM resource_ownership_changes WHERE organization_id = $1 AND id = $2`,
      [job.organizationId, job.id]).then(({ rows: [row] }) => {
      if (row?.status !== 'planning') controller.abort();
    }, () => {});
  }, everyMs);
  timer.unref?.();
  return { signal: controller.signal, stop: () => clearInterval(timer) };
}

async function processOwnershipJob(pool: Pool, adapter: AdoptionExecutionPort, job: OwnershipJob, checker?: ClaimLiveCheckPort,
  cancelCheckMs = PREVIEW_CANCEL_CHECK_MS) {
  const change = await load(pool, job);
  if (!change) return;
  const claim = change.claim;
  if (job.phase === 'plan') {
    if (change.status !== 'planning') return;
    const cancel = watchCancel(pool, job, cancelCheckMs);
    try {
      const environment = await ownershipTransaction(pool, client => currentEnvironment(client, change));
      const claimCheck = claim ? await checkClaim(pool, change, claim, checker) : undefined;
      const { preview, snapshot } = await adapter.plan(change, cancel.signal);
      await resolveDependencies(pool, change, preview);
      if (claim && claimCheck) preview.claim = { record: claim, liveCheck: claimCheck };
      const acceptedOverrides = change.checkpoint?.acceptedOverrides;
      const checkpoint: Checkpoint = { snapshot, environmentName: environment.name, protectionTier: environment.tier,
        ...(claim ? { claim, claimCheck } : {}), ...(acceptedOverrides?.length ? { acceptedOverrides } : {}) };
      const digest = createHash('sha256').update(JSON.stringify([change.id, preview, checkpoint])).digest('hex');
      await pool.query(`UPDATE resource_ownership_changes
        SET status = 'awaiting_confirmation', preview = $3, preview_digest = $4, execution_metadata = $5,
           expires_at = clock_timestamp() + interval '15 minutes'
        WHERE organization_id = $1 AND id = $2 AND status = 'planning'`,
      [job.organizationId, job.id, preview, digest, checkpoint]);
    } catch (error) {
      // A cancelled preview is not a failure: the change is already `cancelled`, and the update below finds nothing.
      if (!cancel.signal.aborted) logFailure(change, job.phase, error);
      const message = failureMessage(error, 'The ownership preview could not be prepared. The worker log has the details.');
      await ownershipTransaction(pool, async client => {
        const failed = await client.query(`UPDATE resource_ownership_changes SET status = 'failed', completed_at = clock_timestamp(), error_message = $3
          WHERE organization_id = $1 AND id = $2 AND status = 'planning'`, [job.organizationId, job.id, message]);
        if (claim && failed.rowCount) {
          await claimAudit(client, change, claim, error instanceof ClaimRefused ? 'refused' : 'failed', {
            reason: message, phase: 'plan', ...(error instanceof ClaimRefused && error.liveCheck ? { liveCheck: error.liveCheck } : {}),
          });
        }
      });
    } finally {
      cancel.stop();
    }
    return;
  }
  if (change.status !== 'executing' || !change.checkpoint) return;
  const { snapshot } = change.checkpoint;
  let mutationStarted = Boolean(change.checkpoint.mutationStarted);
  try {
    if (job.phase === 'execute') {
      if (mutationStarted) throw new Error('Ownership mutation has already started.');
      await adapter.verify(change, snapshot);
      // A claim is checked again immediately before importing: another install may have applied meanwhile.
      if (claim) {
        const liveCheck = await checkClaim(pool, change, claim, checker);
        await pool.query(`UPDATE resource_ownership_changes SET execution_metadata = execution_metadata || $3::jsonb
          WHERE organization_id = $1 AND id = $2 AND status = 'executing'`,
        [job.organizationId, job.id, JSON.stringify({ claimCheck: liveCheck })]);
      }
      await ownershipTransaction(pool, async client => {
        const environment = await currentEnvironment(client, change);
        const row = await load(client, job, true);
        if (!row || row.status !== 'executing' || row.checkpoint?.mutationStarted) throw new Error('The reservation changed.');
        if (environment.name !== change.checkpoint?.environmentName || environment.tier !== change.checkpoint.protectionTier) {
          throw new StaleOwnershipPreview('The Environment changed. Request a new preview.');
        }
        await client.query(`UPDATE resource_ownership_changes SET execution_metadata = execution_metadata ||
          '{"mutationStarted":true}'::jsonb WHERE organization_id = $1 AND id = $2`, [job.organizationId, job.id]);
      });
      mutationStarted = true;
      await adapter.mutate(change, snapshot);
    }
    const result = await adapter.inspect(change, snapshot);
    if (result === 'unchanged' && job.phase === 'reconcile' && mutationStarted) {
      await pool.query(`UPDATE resource_ownership_changes SET status = 'failed', completed_at = clock_timestamp(),
        error_message = 'Recovery verified that the isolated state did not change.'
        WHERE organization_id = $1 AND id = $2 AND status = 'executing'`, [job.organizationId, job.id]);
      return;
    }
    if (result !== 'complete' || !mutationStarted) throw new Error('The ownership mutation could not be verified.');
    await ownershipTransaction(pool, async client => {
      await currentEnvironment(client, change);
      const row = await load(client, job, true);
      if (row?.status !== 'executing') return;
      await finish(client, row);
      if (claim) await claimAudit(client, change, claim, 'succeeded', { managedResourceId: change.managedResourceId });
    });
  } catch (error) {
    const recovery = mutationStarted || job.phase === 'reconcile';
    logFailure(change, job.phase, error, recovery);
    // A change that may have started still needs reconciliation; the reason, when there is one for
    // the user (what Google or OpenTofu said, or what changed under the preview), comes with it.
    const message = recovery
      ? (isExplained(error) ? limitMessage(`${RECONCILIATION_NEEDED} ${error.message}`) : RECONCILIATION_NEEDED)
      : failureMessage(error, 'The approved ownership change could not be executed. The worker log has the details.');
    await ownershipTransaction(pool, async client => {
      const updated = await client.query(`UPDATE resource_ownership_changes SET status = $3, error_message = $4,
        completed_at = CASE WHEN $3 = 'failed' THEN clock_timestamp() ELSE NULL END
        WHERE organization_id = $1 AND id = $2 AND status = 'executing'`,
      [job.organizationId, job.id, recovery ? 'recovery_required' : 'failed', message]);
      if (claim && updated.rowCount) {
        await claimAudit(client, change, claim, error instanceof ClaimRefused && !recovery ? 'refused' : 'failed', {
          reason: message, phase: job.phase, ...(recovery ? { recoveryRequired: true } : {}),
          ...(error instanceof ClaimRefused && error.liveCheck ? { liveCheck: error.liveCheck } : {}),
        });
      }
    });
  }
}

/**
 * `claimCheck`: the live-install check for claims ("This is mine"). Without it every claim is
 * refused; ordinary adoption does not use it.
 */
export async function runResourceAdoptionWorker(pool: Pool, boss: Parameters<typeof ensureOwnershipQueue>[0], adapter: AdoptionExecutionPort,
  claimCheck?: ClaimLiveCheckPort, options: { cancelCheckMs?: number } = {}) {
  await ensureOwnershipQueue(boss);
  // Dead and expired ownership changes are recorded here every minute, not by a page that shows them.
  await boss.createQueue(OWNERSHIP_RECONCILIATION_QUEUE);
  await boss.schedule(OWNERSHIP_RECONCILIATION_QUEUE, '* * * * *');
  await runBackgroundSweep(boss, OWNERSHIP_RECONCILIATION_QUEUE,
    async () => reconcileOwnershipChangesEverywhere(pool, await backgroundHiddenTargets(boss)));
  return boss.work<OwnershipJob>(OWNERSHIP_QUEUE, async jobs => {
    for (const job of jobs) await processOwnershipJob(pool, adapter, job.data, claimCheck, options.cancelCheckMs);
  });
}
