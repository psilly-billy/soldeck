import { hasPhysicalOwner } from './physical-ownership';
import { activeStateMoveSql } from './state-location';
import { copiedDatabaseCheck } from './install-identity';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import { isUuid } from '../../core/src/applications';
import {
  ADMIN_RECOVERY_CODES,
  builtInUserHost,
  DatabaseAdminError,
  databaseUserToCreate,
  isSystemDatabaseObjectName,
  databaseCharset,
  databaseCollation,
  databaseObjectName,
  databaseUserName,
  databaseUserType,
  requireDatabaseConfirmation,
  type AdminMutationRecord,
  type AdminMutationResult,
  type CutoverStrategy,
  type DatabaseAdminExecutionDependencies,
  type DatabaseAdminPort,
  type DatabaseTarget,
  type DatabaseUserType,
  type OperationAuditEvidence,
  failedMutationMessage,
  unavailableReadMessage,
} from '../../core/src/database-admin';
import type { ActorContext } from '../../core/src/actor';
import { requireOverrides, type OverridableWarning } from '../../core/src/overrides';
import {
  adminMutationSelect,
  adminTarget,
  adminTransaction,
  auditAdminMutation,
  claimAdminMutation,
  computeCutoverApprovalDigest,
  computeLiveCutoverPlanState,
  evaluateDestinationCandidateCleanup,
  hasPendingPhysicalSecretCleanup,
  lockPhysicalSecretCleanup,
  makeDestinationVersionProvenance,
  processAdminMutation,
  readAdminMutation,
  toAdminMutation,
  validAdminHandle,
  type MutationRow,
} from './database-admin-worker';
import { resolveDatabaseTarget as resolveStoredDatabaseTarget } from './database-targets';
import { isHiddenFrom } from './project-reach';
import { reconcileOrphanedRollbacks } from './deployments';
import { managedResources } from './managed-resources';
export { runDatabaseAdminWorker, reconcileDatabaseAdminMutations } from './database-admin-worker';

function parseAuditEvidence(value: unknown): OperationAuditEvidence | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new DatabaseAdminError('Provide structured audit evidence with logEntryId and summary.');
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => !['logEntryId', 'summary'].includes(key))) {
    throw new DatabaseAdminError('Audit evidence contains an unknown field.');
  }
  const logEntryId = typeof record.logEntryId === 'string' ? record.logEntryId.trim() : '';
  const summary = typeof record.summary === 'string' ? record.summary.trim() : '';
  if (!logEntryId || logEntryId.length > 256 || !summary || summary.length > 1000) {
    throw new DatabaseAdminError('Provide a non-empty audit logEntryId and summary.');
  }
  return { logEntryId, summary };
}

function parseCutoverStrategy(value: unknown): CutoverStrategy {
  if (value === 'managed_maintenance' || value === 'manual_maintenance') return value;
  throw new DatabaseAdminError('Choose cutoverStrategy "managed_maintenance" or "manual_maintenance".');
}

export function databaseAdministration(
  pool: Pool,
  actor: ActorContext,
  port: DatabaseAdminPort,
  boss?: PgBoss,
  dependencies?: DatabaseAdminExecutionDependencies,
) {
  const { organizationId } = actor;
  /**
   * A database of a project the account cannot reach is not found, like an id that names nothing:
   * before its row is read, and so before anything is asked of Google about it.
   */
  async function assertReachable(db: Pool | PoolClient, id: string) {
    if (await isHiddenFrom(db, actor, id)) throw new DatabaseAdminError('Database not found.', 404);
  }
  const resolveDatabaseTarget = async (db: Pool | PoolClient, organization: string, id: string, lock = false) => {
    await assertReachable(db, id);
    return resolveStoredDatabaseTarget(db, organization, id, lock);
  };
  async function assertAuthorizedSecretTarget(
    db: PoolClient,
    target: DatabaseTarget,
    secretId: string,
  ): Promise<void> {
    if (!target.environmentId) {
      throw new DatabaseAdminError(
        'Saving database passwords to Secret Manager is only supported for Soldeck Managed Databases with an Environment.',
        400,
      );
    }
    const registrations = await db.query<{ organizationId: string; environmentId: string }>(
      `SELECT mr.organization_id AS "organizationId", mr.environment_id AS "environmentId"
       FROM managed_resources mr
       JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
       JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
       WHERE mr.resource_type = 'secret' AND mr.name = $1 AND ct.project_id = $2`,
      [secretId, target.projectId],
    );
    const conflict = registrations.rows.some(
      row => row.organizationId !== target.organizationId || row.environmentId !== target.environmentId,
    );
    if (conflict) {
      throw new DatabaseAdminError('Secret Manager secret is not owned by this Environment.', 403);
    }
  }
  function validateFields(body: Record<string, unknown>, allowed: readonly string[]) {
    if (Object.keys(body).some(key => !allowed.includes(key))) {
      throw new DatabaseAdminError('Request body contains an unknown field.');
    }
    if (body.confirmation !== undefined && typeof body.confirmation !== 'string') {
      throw new DatabaseAdminError('Confirmation must be text.');
    }
  }
  function userHost(value: unknown): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !/^[a-zA-Z0-9_.:%/-]{1,255}$/.test(value)) {
      throw new DatabaseAdminError('Provide a valid database user host.');
    }
    return value;
  }
  function passwordInput(raw: unknown) {
    if (raw === undefined || raw === '') return randomBytes(24).toString('base64url');
    if (typeof raw !== 'string' || raw.length < 8 || raw.length > 1024 || raw.includes('\0')) {
      throw new DatabaseAdminError('Use a password between 8 and 1024 characters.');
    }
    return raw;
  }
  function secretInput(raw: unknown): string | undefined {
    if (raw === undefined || raw === '') return undefined;
    if (typeof raw !== 'string' || !/^[a-zA-Z0-9_-]{1,255}$/.test(raw)) throw new DatabaseAdminError('Provide a valid Secret Manager secret ID.');
    return raw;
  }
  /** The engine of a database as the records say (null for another engine), read before the change is reserved. */
  async function engineOf(id: string) {
    return (await resolveDatabaseTarget(pool, organizationId, id)).engine ?? null;
  }
  /** Creating an object under a built-in name: a name clash, refused as input. */
  function guardSystem(name: string, engine: DatabaseTarget['engine']) {
    if (isSystemDatabaseObjectName(name, engine)) {
      throw new DatabaseAdminError('This name belongs to a built-in Cloud SQL database or user. Choose another name.');
    }
  }
  /** Deleting a built-in database or user is the user's call (Cloud SQL itself refuses some): an "Are you sure?" warning. */
  function systemDeleteWarning(name: string, what: 'database' | 'user', engine: DatabaseTarget['engine']): OverridableWarning | null {
    return isSystemDatabaseObjectName(name, engine) ? {
      code: 'system_resource',
      message: `${name} is a built-in Cloud SQL ${what}. Deleting it can break the instance or the tools that connect to it.`,
    } : null;
  }

  async function mutate(id: string, kind: AdminMutationRecord['kind'], name: string, options: {
    host?: string; type?: DatabaseUserType; password?: string; secretId?: string;
    confirmation?: unknown; disruptive?: boolean; metadata?: Record<string, unknown>;
    cutoverStrategy?: CutoverStrategy; maintenanceAcknowledged?: boolean;
    /** "Are you sure?" warnings of this mutation and the ones the request accepted. */
    warnings?: (OverridableWarning | null)[]; confirmOverrides?: ReadonlySet<string>;
  } = {}): Promise<AdminMutationResult> {
    // Every warning (with the copied-database one, known inside the transaction) is asked about once.
    let acceptedOverrides: string[] = [];
    const mutationId = randomUUID();
    await adminTransaction(pool, async client => {
      const target = await resolveDatabaseTarget(client, organizationId, id);
      await client.query(`SELECT e.id FROM environments e
        WHERE (e.organization_id=$1 AND e.id=$2) OR EXISTS (
          SELECT 1 FROM managed_resources mr JOIN cloud_targets ct ON (ct.organization_id,ct.id)=(e.organization_id,e.cloud_target_id)
          WHERE (mr.organization_id,mr.environment_id)=(e.organization_id,e.id)
            AND mr.resource_type='database' AND mr.name=$3 AND ct.project_id=$4
        ) ORDER BY e.id FOR UPDATE OF e`, [organizationId, target.environmentId, target.name, target.projectId]);
      const locked = await resolveDatabaseTarget(client, organizationId, id, true);
      if (locked.projectId !== target.projectId || locked.name !== target.name || locked.environmentId !== target.environmentId) {
        throw new DatabaseAdminError('Database target changed. Retry the request.', 409);
      }
      if (options.disruptive) {
        // Protected built-in user creation, rotation, and destructive mutations all require the exact confirmation.
        requireDatabaseConfirmation(locked, options.confirmation);
      }
      if (options.secretId) await assertAuthorizedSecretTarget(client, locked, options.secretId);

      const conflict = () => new DatabaseAdminError('This Database or Environment already has an active operation. Wait for it to finish.', 409);
      const { rows: [lock] } = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired',
        ['database-admin/' + target.projectId + '/' + target.name]);
      if (!lock.acquired) throw conflict();
      if (!locked.environmentId && await hasPhysicalOwner(client, { ...locked, resourceType: 'database' })) {
        throw new DatabaseAdminError('Database not found.', 404);
      }
      if (options.secretId) {
        // Serialize new mutations referencing a physical secret against pending destination candidate cleanup.
        await lockPhysicalSecretCleanup(client, target.projectId, options.secretId);
        if (await hasPendingPhysicalSecretCleanup(client, target.projectId, [options.secretId])) {
          throw new DatabaseAdminError(
            'A database password candidate cleanup for this Secret is in progress; retry once cleanup completes.',
            409,
          );
        }
      }
      const copied = await copiedDatabaseCheck(client, organizationId, [target.environmentId]);
      acceptedOverrides = requireOverrides(options.confirmOverrides, [...(options.warnings ?? []), copied.warning])
        .map(warning => warning.code);
      if (copied.warning) await copied.allow();
      if (target.environmentId) {
        await reconcileOrphanedRollbacks(client, organizationId, target.environmentId);
      }
      const { rowCount } = await client.query(`WITH related_environments AS (
        SELECT e.id FROM environments e
        WHERE (e.organization_id=$3 AND e.id=$4) OR EXISTS (
          SELECT 1 FROM managed_resources mr JOIN cloud_targets ct ON (ct.organization_id,ct.id)=(e.organization_id,e.cloud_target_id)
          WHERE (mr.organization_id,mr.environment_id)=(e.organization_id,e.id)
            AND mr.resource_type='database' AND mr.name=$1 AND ct.project_id=$2
        )
      ) SELECT 1 FROM operations
        WHERE status IN ('awaiting_confirmation','queued','running') AND left(operation_type,3)='db_'
          AND ((resource_name=$1 AND parameters->>'projectId'=$2)
            OR (COALESCE(parameters->>'sourceNativeName',parameters->>'sourceDatabaseName')=$1 AND parameters->>'sourceProjectId'=$2)
            OR (parameters->>'targetInstanceName'=$1 AND parameters->>'targetProjectId'=$2)
            OR environment_id IN (SELECT id FROM related_environments) OR parameters->>'sourceEnvironmentId' IN (SELECT id::text FROM related_environments))
        UNION ALL SELECT 1 FROM structural_changes WHERE environment_id IN (SELECT id FROM related_environments)
          AND status IN ('planning','awaiting_confirmation','applying','recovery_required')
        UNION ALL SELECT 1 FROM environment_teardowns WHERE environment_id IN (SELECT id FROM related_environments)
          AND status IN ('planning','awaiting_confirmation','destroying','auditing','recovery_required')
        UNION ALL SELECT 1 FROM deployments WHERE environment_id IN (SELECT id FROM related_environments)
          AND status IN ('queued','building','migrating','rolling_out')
        UNION ALL SELECT 1 FROM database_admin_mutations WHERE reservation_released_at IS NULL
          AND ((project_id=$2 AND instance_name=$1) OR environment_id IN (SELECT id FROM related_environments))
        UNION ALL ${activeStateMoveSql('$3', 'IN (SELECT id FROM related_environments)')} LIMIT 1`,
      [target.name, target.projectId, organizationId, target.environmentId]);
      if (rowCount) throw conflict();

      const reservation = await client.query(`INSERT INTO database_admin_mutations
        (organization_id,id,database_id,cloud_target_id,application_id,environment_id,
         project_id,instance_name,region,kind,object_name,user_type,user_host,requested_by,requested_role,
         confirmed_by,destination_secret_id,metadata,cutover_strategy,maintenance_acknowledged,
         status,stage,worker_lease_token,worker_lease_expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb,$19,$20,
          'running','reserved',$21,clock_timestamp()+interval '2 minutes')
        ON CONFLICT (project_id,instance_name) WHERE reservation_released_at IS NULL DO NOTHING`,
      [organizationId, mutationId, id, target.cloudTargetId, target.applicationId, target.environmentId,
        target.projectId, target.name, target.region, kind, name, options.type, options.host, actor.actor,
        // requested_role is NOT NULL from when Soldeck had roles; it has none now, so it records a constant.
        'google_account',
        options.disruptive && locked.protectionTier === 'protected' ? actor.actor : null, options.secretId,
        JSON.stringify(options.metadata ?? {}), options.cutoverStrategy ?? null, Boolean(options.maintenanceAcknowledged),
        randomUUID()]);
      if (!reservation.rowCount) throw conflict();
      const requestDetails = {
        ...(options.cutoverStrategy ? { cutoverStrategy: options.cutoverStrategy, maintenanceAcknowledged: Boolean(options.maintenanceAcknowledged) } : {}),
        ...(acceptedOverrides.length ? { acceptedOverrides } : {}),
      };
      await auditAdminMutation(client, target, actor.actor, kind, 'requested', name, mutationId, undefined,
        Object.keys(requestDetails).length ? requestDetails : undefined);
    });
    const row = await readAdminMutation(pool, organizationId, id, mutationId);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const processing = processAdminMutation(pool, port, boss, row, options.password, dependencies);
    try {
      await Promise.race([
        processing,
        new Promise<void>(resolve => { timer = setTimeout(resolve, 1500); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    const mutation = toAdminMutation(await readAdminMutation(pool, organizationId, id, mutationId));
    if (mutation.status === 'failed') {
      // The change failed after the 1.5 s window: the worker has written the failure and is only
      // releasing its lease. Its own reason (a refused request, 400/404/409) is the answer, as when it
      // fails within the window; a slow machine must not turn it into a generic 502.
      // Waited for at most 5 s more (cleanup after a failure can still be running).
      let settle: ReturnType<typeof setTimeout> | undefined;
      const reason = await Promise.race([
        processing.then(() => null, (error: unknown) => error),
        new Promise<null>(resolve => { settle = setTimeout(() => resolve(null), 5_000); }),
      ]).finally(() => clearTimeout(settle));
      if (reason instanceof DatabaseAdminError) throw reason;
      // A read that stayed busy: 503 with which read and to wait a minute; anything else as before.
      const busy = mutation.recoveryCode === ADMIN_RECOVERY_CODES.GOOGLE_READ_BUSY;
      throw new DatabaseAdminError(failedMutationMessage(mutation), busy ? 503 : 502);
    }
    return { name, type: options.type, secretId: mutation.secretId, secretVersion: mutation.secretVersion,
      secretRollout: mutation.secretRollout, mutation };
  }

  return {
    async details(id: string) {
      const target = await resolveDatabaseTarget(pool, organizationId, id);
      return { ...await port.details(target), name: target.name, projectId: target.projectId, region: target.region,
        environmentName: target.environmentName, protectionTier: target.protectionTier };
    },
    async listReplicas(id: string) { return port.listReplicas(await resolveDatabaseTarget(pool, organizationId, id)); },
    async listDatabases(id: string) { return port.listDatabases(await resolveDatabaseTarget(pool, organizationId, id)); },
    async listUsers(id: string) {
      return (await port.listUsers(await resolveDatabaseTarget(pool, organizationId, id))).map(({ name, type, host }) => ({ name, type, host }));
    },
    async listMutations(databaseId: string): Promise<AdminMutationRecord[]> {
      await resolveDatabaseTarget(pool, organizationId, databaseId);
      const { rows } = await pool.query<MutationRow>(`${adminMutationSelect}
        WHERE m.organization_id=$1 AND m.database_id=$2 ORDER BY m.created_at DESC,m.id`, [organizationId, databaseId]);
      return rows.map(toAdminMutation);
    },
    async getMutation(databaseId: string, mutationId: string): Promise<AdminMutationRecord> {
      if (!isUuid(databaseId) || !isUuid(mutationId)) throw new DatabaseAdminError('This database change was not found.', 404);
      // Of a database the account cannot reach: not found, like a change that does not exist.
      if (await isHiddenFrom(pool, actor, databaseId)) throw new DatabaseAdminError('Database mutation not found.', 404);
      return toAdminMutation(await readAdminMutation(pool, organizationId, databaseId, mutationId));
    },
    async reconcileMutation(databaseId: string, mutationId: string, body: Record<string, unknown> = {}): Promise<AdminMutationRecord> {
      validateFields(body, [
        'action',
        'providerOperation',
        'password',
        'secretVersion',
        'auditEvidence',
        'mutationConfirmation',
        'evidenceRef',
        'explanation',
        'auditCoverageVerified',
        'executorStoppedVerified',
        'confirmation',
        'planDigest',
        'verificationNote',
      ]);
      if (!isUuid(databaseId) || !isUuid(mutationId)) throw new DatabaseAdminError('This database change was not found.', 404);
      // Of a database the account cannot reach: not found, like a change that does not exist.
      if (await isHiddenFrom(pool, actor, databaseId)) throw new DatabaseAdminError('Database mutation not found.', 404);
      const row = await readAdminMutation(pool, organizationId, databaseId, mutationId);
      const target = adminTarget(row);
      const { action, providerOperation: handle, secretVersion } = body;
      const {
        PASSWORD_REENTRY_REQUIRED,
        STAGING_SECRET_AMBIGUOUS,
        SECRET_PUBLICATION_AMBIGUOUS,
        SQL_SUBMISSION_UNKNOWN,
        CUTOVER_APPROVAL_REQUIRED,
        CUTOVER_ROLLOUT_FAILED,
        MANUAL_CUTOVER_REQUIRED,
      } = ADMIN_RECOVERY_CODES;
      let password: string | undefined;
      let recovery: {
        action: string;
        fields: string;
        values?: unknown[];
        auditExtra?: Record<string, unknown>;
        beforeCas?: (client: PoolClient) => Promise<void>;
        afterCas?: (client: PoolClient) => Promise<void>;
      } | undefined;
      const unavailable = () => new DatabaseAdminError('This recovery action is not available for this database change.', 409);
      const beforeSubmission = row.provider_operation_name === null && row.submission_started_at === null;

      if (handle !== undefined && (action === undefined || action === 'attach_provider_operation')) {
        if (row.stage !== 'submission_unknown' || row.recovery_code !== SQL_SUBMISSION_UNKNOWN ||
            !validAdminHandle(handle, row.project_id) || !port.verifyMutationOperation) {
          throw new DatabaseAdminError('Provide a verifiable Cloud SQL operation for an unknown submission.', 409);
        }
        const auditEvidence = parseAuditEvidence(body.auditEvidence);
        // Bound operation verification with a fixed window from the snapshot before acquiring any recovery lease.
        const startedAt = row.submission_started_at ?? row.created_at;
        const endedAt = row.updated_at;
        if (
          !Number.isFinite(startedAt.getTime()) ||
          !Number.isFinite(endedAt.getTime()) ||
          endedAt.getTime() < startedAt.getTime()
        ) {
          throw new DatabaseAdminError('Soldeck cannot check when this database change was sent, because its time window is invalid.', 409);
        }
        try {
          await port.verifyMutationOperation(
            target,
            row.kind,
            handle,
            startedAt,
            {
              objectName: row.object_name,
              userType: row.user_type,
              userHost: row.user_host,
              startedAt,
              endedAt,
              ...(auditEvidence ? { auditEvidence } : {}),
            },
          );
        } catch (error) {
          if (error instanceof DatabaseAdminError) throw error;
          throwIfBusyRead(error);
          throw new DatabaseAdminError('Soldeck could not match that Cloud SQL operation to this database change.', 409);
        }
        recovery = {
          action: 'attach_provider_operation',
          fields: `stage='polling', status='running',
            provider_operation_project=$7, provider_operation_name=$8,
            recovery_evidence=COALESCE($9::jsonb, recovery_evidence)`,
          values: [handle.projectId, handle.operationName, auditEvidence ? JSON.stringify({ auditEvidence }) : null],
          auditExtra: auditEvidence ? { auditEvidenceLogEntryId: auditEvidence.logEntryId } : undefined,
        };
      } else if (handle !== undefined) {
        throw new DatabaseAdminError('Unexpected Cloud SQL operation for this recovery action.');
      } else if (action === 'release_unsubmitted') {
        // Narrowly gated audited release for verified non-submitted submission_unknown mutations.
        if (row.status !== 'recovery_required' || row.stage !== 'submission_unknown' || row.recovery_code !== SQL_SUBMISSION_UNKNOWN) {
          throw unavailable();
        }
        if (target.protectionTier === 'protected') {
          requireDatabaseConfirmation(target, body.confirmation);
        }
        if (body.mutationConfirmation !== mutationId) {
          throw new DatabaseAdminError('Provide exact mutationConfirmation matching this mutation ID.', 400);
        }
        const evidenceRef = typeof body.evidenceRef === 'string' ? body.evidenceRef.trim() : '';
        const explanation = typeof body.explanation === 'string' ? body.explanation.trim() : '';
        if (!evidenceRef || evidenceRef.length > 256) {
          throw new DatabaseAdminError('Provide an evidenceRef identifying the verified audit/log source.', 400);
        }
        if (explanation.length < 10 || explanation.length > 1000) {
          throw new DatabaseAdminError('Provide an explanation (10–1000 characters) documenting why Cloud SQL was not called.', 400);
        }
        if (body.auditCoverageVerified !== true || body.executorStoppedVerified !== true) {
          throw new DatabaseAdminError(
            'Affirmative auditCoverageVerified and executorStoppedVerified confirmations are required before releasing an unknown submission.',
            400,
          );
        }
        if (!port.verifyNoMatchingOperation) {
          throw new DatabaseAdminError('Provider operation verification is unavailable; cannot release unknown submission.', 409);
        }
        // Claim exclusive recovery ownership BEFORE calling provider APIs so active submitters are excluded.
        const claimToken = randomUUID();
        const claimedRows = await pool.query(
          `UPDATE database_admin_mutations
           SET worker_lease_token=$6, worker_lease_expires_at=clock_timestamp()+interval '2 minutes', updated_at=clock_timestamp()
           WHERE organization_id=$1 AND database_id=$2 AND id=$3
             AND status='recovery_required' AND recovery_code=$4 AND stage=$5
             AND (worker_lease_expires_at IS NULL OR worker_lease_expires_at <= clock_timestamp())`,
          [organizationId, databaseId, mutationId, row.recovery_code, row.stage, claimToken],
        );
        if (!claimedRows.rowCount) {
          throw new DatabaseAdminError('A Soldeck worker is still working on this database change, or the change moved on. Refresh and try again.', 409);
        }
        try {
          const check = await port.verifyNoMatchingOperation(target, row.kind, {
            objectName: row.object_name,
            userType: row.user_type,
            userHost: row.user_host,
            startedAt: row.submission_started_at ?? row.created_at,
            endedAt: new Date(),
          });
          if (!check.verified) {
            throw new DatabaseAdminError(
              check.reason ?? 'A matching or ambiguous Cloud SQL operation was detected; attach the operation instead of releasing.',
              409,
            );
          }
          await adminTransaction(pool, async client => {
            const locked = await client.query(
              `SELECT id FROM database_admin_mutations
               WHERE organization_id=$1 AND database_id=$2 AND id=$3 AND worker_lease_token=$4 FOR UPDATE`,
              [organizationId, databaseId, mutationId, claimToken],
            );
            if (!locked.rowCount) {
              throw new DatabaseAdminError('Soldeck lost track of this database change while releasing it. Refresh and try again.', 409);
            }
            // Cancel held plan and restore its secret spec (including if structural worker already failed it) BEFORE checking active references.
            if (row.cutover_plan_change_id) {
              await client.query(
                `UPDATE structural_changes
                 SET status='failed',
                     error_message='Cancelled because database password rotation was verified unsubmitted.',
                     completed_at=clock_timestamp(),
                     worker_lease_token=NULL,
                     worker_lease_expires_at=NULL
                 WHERE organization_id=$1 AND id=$2 AND held_for_admin_mutation_id=$3
                   AND status IN ('planning','awaiting_confirmation')`,
                [organizationId, row.cutover_plan_change_id, row.id],
              );
              const { rows: [heldFailed] } = await client.query<{ resource_id: string; environment_id: string }>(
                `SELECT resource_id, environment_id
                 FROM structural_changes
                 WHERE organization_id=$1 AND id=$2 AND held_for_admin_mutation_id=$3 AND status='failed'`,
                [organizationId, row.cutover_plan_change_id, row.id],
              );
              if (heldFailed) {
                await client.query(
                  `UPDATE managed_resources
                   SET spec = COALESCE(applied_spec, spec),
                       status = CASE WHEN applied_spec IS NOT NULL THEN 'healthy' ELSE 'failed' END,
                       updated_at = clock_timestamp()
                   WHERE organization_id=$1 AND environment_id=$2 AND id=$3`,
                  [organizationId, heldFailed.environment_id, heldFailed.resource_id],
                );
              }
            }
            const evaluated = await evaluateDestinationCandidateCleanup(client, row, 'verified_unsubmitted');
            const evidence = {
              ...(row.recovery_evidence ?? {}),
              evidenceRef,
              explanation,
              auditCoverageVerified: true,
              executorStoppedVerified: true,
              verifiedBy: actor.actor,
              verifiedAt: new Date().toISOString(),
              ...(evaluated.decision ? { destinationCandidateCleanup: evaluated.decision } : {}),
            };
            const scheduleCleanup = Boolean(evaluated.decision?.eligible);
            const updated = await client.query(
              `UPDATE database_admin_mutations
               SET status='failed', stage='complete', failure_reason='verified_unsubmitted',
                   recovery_code=NULL, reconcile_after=NULL,
                   recovery_evidence=$5::jsonb,
                   completed_at=clock_timestamp(),
                   reservation_released_at=CASE WHEN $7::boolean THEN reservation_released_at ELSE clock_timestamp() END,
                   cleanup_state=CASE WHEN staging_secret_id IS NOT NULL OR $6::boolean THEN 'pending' ELSE 'not_required' END,
                   worker_lease_token=NULL, worker_lease_expires_at=NULL, updated_at=clock_timestamp()
               WHERE organization_id=$1 AND database_id=$2 AND id=$3 AND worker_lease_token=$4`,
              [organizationId, databaseId, mutationId, claimToken, JSON.stringify(evidence), scheduleCleanup, evaluated.holdReservation],
            );
            if (!updated.rowCount) {
              throw new DatabaseAdminError('Soldeck lost track of this database change while releasing it. Refresh and try again.', 409);
            }
            await auditAdminMutation(client, target, actor.actor, row.kind, 'reconciled', row.object_name, row.id, 'release_unsubmitted', {
              failureReason: 'verified_unsubmitted',
              evidenceRef,
            });
          });
          // Run immediate staging & abandoned destination candidate cleanup if needed.
          const afterRelease = await claimAdminMutation(pool, organizationId, mutationId);
          if (afterRelease) await processAdminMutation(pool, port, boss, afterRelease, undefined, dependencies);
          return toAdminMutation(await readAdminMutation(pool, organizationId, databaseId, mutationId));
        } catch (error) {
          await pool.query(
            `UPDATE database_admin_mutations SET worker_lease_token=NULL, worker_lease_expires_at=NULL
             WHERE organization_id=$1 AND database_id=$2 AND id=$3 AND worker_lease_token=$4`,
            [organizationId, databaseId, mutationId, claimToken],
          );
          if (error instanceof DatabaseAdminError) throw error;
          throwIfBusyRead(error);
          throw new DatabaseAdminError('Cloud SQL operation verification failed; cannot release unknown submission.', 409);
        }
      } else if (action === 'cancel') {
        const canCancelCutoverBeforeSql =
          beforeSubmission &&
          row.kind === 'rotate_password' &&
          row.recovery_code === CUTOVER_APPROVAL_REQUIRED;
        if (
          !beforeSubmission ||
          (row.recovery_code !== PASSWORD_REENTRY_REQUIRED &&
            row.recovery_code !== STAGING_SECRET_AMBIGUOUS &&
            !canCancelCutoverBeforeSql)
        ) {
          throw unavailable();
        }
        const leaseToken = randomUUID();
        await adminTransaction(pool, async client => {
          // Acquire exclusive CAS lease first so stale cancellations cannot mutate held plans.
          const claimed = await client.query(
            `UPDATE database_admin_mutations
             SET worker_lease_token=$6, worker_lease_expires_at=clock_timestamp()+interval '2 minutes',
                 updated_at=clock_timestamp()
             WHERE organization_id=$1 AND database_id=$2 AND id=$3 AND status='recovery_required'
               AND recovery_code=$4 AND stage=$5
               AND (worker_lease_expires_at IS NULL OR worker_lease_expires_at <= clock_timestamp())`,
            [organizationId, databaseId, mutationId, row.recovery_code, row.stage, leaseToken],
          );
          if (!claimed.rowCount) {
            throw new DatabaseAdminError('This database change moved on while Soldeck was checking it. Refresh and try again.', 409);
          }
          // Cancel held plan and restore secret spec (including if structural worker already failed it) BEFORE checking active references.
          if (row.cutover_plan_change_id) {
            await client.query(
              `UPDATE structural_changes
               SET status='failed', error_message='Cancelled before the switch-over was approved.',
                   completed_at=clock_timestamp(), worker_lease_token=NULL, worker_lease_expires_at=NULL
               WHERE organization_id=$1 AND id=$2 AND held_for_admin_mutation_id=$3
                 AND status IN ('planning','awaiting_confirmation')`,
              [organizationId, row.cutover_plan_change_id, row.id],
            );
            const { rows: [heldFailed] } = await client.query<{ resource_id: string; environment_id: string }>(
              `SELECT resource_id, environment_id
               FROM structural_changes
               WHERE organization_id=$1 AND id=$2 AND held_for_admin_mutation_id=$3 AND status='failed'`,
              [organizationId, row.cutover_plan_change_id, row.id],
            );
            if (heldFailed) {
              await client.query(
                `UPDATE managed_resources
                 SET spec = COALESCE(applied_spec, spec),
                     status = CASE WHEN applied_spec IS NOT NULL THEN 'healthy' ELSE 'failed' END,
                     updated_at = clock_timestamp()
                 WHERE organization_id=$1 AND environment_id=$2 AND id=$3`,
                [organizationId, heldFailed.environment_id, heldFailed.resource_id],
              );
            }
          }
          const evaluated = await evaluateDestinationCandidateCleanup(client, row, 'cancelled_before_sql');
          const nextEvidence = evaluated.decision
            ? { ...(row.recovery_evidence ?? {}), destinationCandidateCleanup: evaluated.decision }
            : row.recovery_evidence ?? null;
          const scheduleCleanup = Boolean(evaluated.decision?.eligible);
          await client.query(
            `UPDATE database_admin_mutations
             SET status='failed', stage='complete', completed_at=clock_timestamp(),
                 recovery_code=NULL, reconcile_after=NULL, updated_at=clock_timestamp(),
                 reservation_released_at=CASE WHEN $7::boolean THEN reservation_released_at ELSE clock_timestamp() END,
                 recovery_evidence=$5::jsonb,
                 cleanup_state=CASE WHEN staging_secret_id IS NOT NULL OR destination_secret_id IS NOT NULL
                   OR recovery_code='${STAGING_SECRET_AMBIGUOUS}' OR $6::boolean THEN 'pending' ELSE 'not_required' END
             WHERE organization_id=$1 AND database_id=$2 AND id=$3 AND worker_lease_token=$4`,
            [organizationId, databaseId, mutationId, leaseToken, nextEvidence ? JSON.stringify(nextEvidence) : null, scheduleCleanup, evaluated.holdReservation],
          );
          await auditAdminMutation(client, target, actor.actor, row.kind, 'reconciled', row.object_name, row.id, action);
        });
        const claimedRow = await readAdminMutation(pool, organizationId, databaseId, mutationId);
        if (claimedRow.worker_lease_token === leaseToken) {
          await processAdminMutation(pool, port, boss, claimedRow, undefined, dependencies);
        }
        return toAdminMutation(await readAdminMutation(pool, organizationId, databaseId, mutationId));
      } else if (action === 'retry_with_password') {
        if (!beforeSubmission || row.recovery_code !== PASSWORD_REENTRY_REQUIRED) throw unavailable();
        if (typeof body.password !== 'string' || body.password === '') {
          throw new DatabaseAdminError('Enter a password to retry this change.');
        }
        password = passwordInput(body.password);
        recovery = { action, fields: "status='running', stage='reserved'" };
      } else if (action === 'adopt_destination_version') {
        // Require staging password comparison (constant-time) before adopting any destination version.
        if (row.recovery_code !== SECRET_PUBLICATION_AMBIGUOUS || !row.destination_secret_id ||
            !port.verifyDestinationSecretVersion) throw unavailable();
        if (typeof secretVersion !== 'string' || !/^[1-9][0-9]*$/.test(secretVersion)) {
          throw new DatabaseAdminError('Provide a numeric Secret Manager version.');
        }
        if (!row.staging_secret_id || !row.staging_secret_version) {
          throw new DatabaseAdminError('Staged password reference is missing; cannot verify candidate Secret Manager version.', 409);
        }
        let stagedPassword: string;
        try {
          stagedPassword = await port.readStagedPassword(target, {
            secretId: row.staging_secret_id,
            secretVersion: row.staging_secret_version,
          });
        } catch (error) {
          throwIfBusyRead(error);
          throw new DatabaseAdminError('Unable to read staged password to verify candidate Secret Manager version.', 409);
        }
        try {
          await port.verifyDestinationSecretVersion(
            target,
            { secretId: row.destination_secret_id, secretVersion },
            stagedPassword,
          );
        } catch (error) {
          throwIfBusyRead(error);
          throw new DatabaseAdminError('Soldeck could not confirm that this Secret Manager version holds the staged password for this change.', 409);
        }
        const adoptedProvenance = makeDestinationVersionProvenance(
          'adopted_existing',
          row.id,
          row.destination_secret_id,
          secretVersion,
        );
        recovery = {
          action,
          fields: `status='running', stage='secret_published', destination_secret_version=$7,
            metadata=COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('destinationVersionProvenance', $8::jsonb),
            recovery_evidence=CASE WHEN recovery_evidence IS NULL THEN NULL ELSE recovery_evidence - 'destinationCandidateCleanup' END`,
          values: [secretVersion, JSON.stringify(adoptedProvenance)],
          beforeCas: async client => {
            await lockPhysicalSecretCleanup(client, row.project_id, row.destination_secret_id!);
            if (await hasPendingPhysicalSecretCleanup(client, row.project_id, [row.destination_secret_id!], row.id)) {
              throw new DatabaseAdminError(
                'A database password candidate cleanup for this Secret is in progress; retry once cleanup completes.',
                409,
              );
            }
          },
        };
      } else if (action === 'confirm_cutover') {
        // Explicit approval bound to planDigest, destination version, consumers, actor, and protection tier.
        if (row.kind !== 'rotate_password' || row.status !== 'recovery_required' || row.recovery_code !== CUTOVER_APPROVAL_REQUIRED) {
          throw unavailable();
        }
        if (target.protectionTier === 'protected') {
          requireDatabaseConfirmation(target, body.confirmation);
        }
        // L1: planDigest is mandatory on confirm_cutover (400 if omitted/malformed, 409 if mismatched).
        if (typeof body.planDigest !== 'string' || !/^[a-f0-9]{64}$/.test(body.planDigest)) {
          throw new DatabaseAdminError('Provide a valid 64-character hex planDigest from the inspected cutover plan.', 400);
        }
        if (body.planDigest !== row.cutover_plan_digest) {
          throw new DatabaseAdminError('The switch-over preview changed after you opened it. Refresh the page and review it again before you approve.', 409);
        }
        if (!row.destination_secret_id && !row.staging_secret_id) {
          if (typeof body.password !== 'string' || body.password === '') {
            throw new DatabaseAdminError('Enter the new password to do this manual switch-over.');
          }
          password = passwordInput(body.password);
        }
        const live = await computeLiveCutoverPlanState(pool, row);
        if (!live.validForApproval || live.planDigest !== row.cutover_plan_digest) {
          throw new DatabaseAdminError(
            live.reason ?? 'Prepared cutover plan or consumer context changed since preparation. Re-inspect before approving.',
            409,
          );
        }
        const approvalDigest = computeCutoverApprovalDigest({
          mutationId: row.id,
          planDigest: live.planDigest,
          secretVersion: row.destination_secret_version,
          consumers: live.consumers,
          actor: actor.actor,
          protectionTier: target.protectionTier ?? null,
        });
        recovery = {
          action: 'confirm_cutover',
          fields: `status='running', stage='cutover_approved',
            cutover_approved_by=$7, cutover_approved_at=clock_timestamp(), cutover_approval_digest=$8`,
          values: [actor.actor, approvalDigest],
          auditExtra: { planDigest: live.planDigest, cutoverStrategy: row.cutover_strategy },
        };
      } else if (action === 'retry_rollout') {
        // Re-verify candidate destination secret before queueing replacement rollout, and use normal structural confirmation on Protected Environments.
        if (row.kind !== 'rotate_password' || row.status !== 'recovery_required' || row.recovery_code !== CUTOVER_ROLLOUT_FAILED) {
          throw unavailable();
        }
        if (
          !row.environment_id ||
          !row.destination_secret_id ||
          !row.destination_secret_version ||
          !/^[1-9][0-9]*$/.test(row.destination_secret_version) ||
          !boss
        ) {
          throw new DatabaseAdminError('Cannot retry rollout without a bound environment, destination version, and worker queue.', 409);
        }
        if (!port.verifyDestinationSecretVersion) {
          throw new DatabaseAdminError('Destination secret verification is unavailable; cannot retry rollout.', 409);
        }
        let expectedPassword: string | undefined;
        if (row.staging_secret_id && row.staging_secret_version) {
          try {
            expectedPassword = await port.readStagedPassword(target, {
              secretId: row.staging_secret_id,
              secretVersion: row.staging_secret_version,
            });
          } catch (error) {
            throwIfBusyRead(error);
            throw new DatabaseAdminError('Unable to read staged password to verify candidate secret before rollout retry.', 409);
          }
        }
        try {
          await port.verifyDestinationSecretVersion(
            target,
            { secretId: row.destination_secret_id, secretVersion: row.destination_secret_version },
            expectedPassword,
          );
        } catch (error) {
          throwIfBusyRead(error);
          throw new DatabaseAdminError('Candidate Secret Manager version could not be verified as enabled and matching before rollout retry.', 409);
        }
        const leaseToken = randomUUID();
        const initialRolloutState = target.protectionTier === 'protected' ? 'awaiting_confirmation' : 'queued';
        await managedResources(pool, boss, row.organization_id).upsertResource(
          row.environment_id,
          'secret',
          row.destination_secret_id,
          null,
          (_environment, current) => {
            if (!current?.appliedSpec) throw new DatabaseAdminError('Managed Secret has no applied configuration.', 409);
            return { ...current.spec, name: row.destination_secret_id, hasValue: true, version: row.destination_secret_version };
          },
          async (client, change) => {
            const result = await client.query(
              `UPDATE database_admin_mutations
               SET status='running', stage='rolling_out', rollout_change_id=$7, secret_rollout=$8,
                   recovery_code=NULL, reconcile_after=NULL, updated_at=clock_timestamp(),
                   worker_lease_token=$6, worker_lease_expires_at=clock_timestamp()+interval '2 minutes'
               WHERE organization_id=$1 AND database_id=$2 AND id=$3
                 AND status='recovery_required' AND recovery_code=$4 AND stage=$5
                 AND (worker_lease_expires_at IS NULL OR worker_lease_expires_at <= clock_timestamp())`,
              [organizationId, databaseId, mutationId, row.recovery_code, row.stage, leaseToken, change.id, initialRolloutState],
            );
            if (!result.rowCount) {
              throw new DatabaseAdminError('This database change moved on while Soldeck was retrying the app update. Refresh and try again.', 409);
            }
            await auditAdminMutation(client, target, actor.actor, row.kind, 'reconciled', row.object_name, row.id, 'retry_rollout', {
              rolloutChangeId: change.id,
            });
          },
          { bypassAdminMutationId: row.id, confirmOverrides: new Set(row.confirmed_overrides ?? []) },
        );
        const claimed = await readAdminMutation(pool, organizationId, databaseId, mutationId);
        if (claimed.worker_lease_token === leaseToken) await processAdminMutation(pool, port, boss, claimed, undefined, dependencies);
        return toAdminMutation(await readAdminMutation(pool, organizationId, databaseId, mutationId));
      } else if (action === 'complete_manual_cutover') {
        // Explicit operator verification before releasing reservation on manual maintenance cutover.
        if (row.kind !== 'rotate_password' || row.status !== 'recovery_required' || row.recovery_code !== MANUAL_CUTOVER_REQUIRED) {
          throw unavailable();
        }
        if (target.protectionTier === 'protected') {
          requireDatabaseConfirmation(target, body.confirmation);
        }
        const verificationNote = typeof body.verificationNote === 'string' ? body.verificationNote.trim() : '';
        if (verificationNote.length < 8 || verificationNote.length > 1000) {
          throw new DatabaseAdminError('Provide a verificationNote (8–1000 characters) confirming consumer cutover.', 400);
        }
        const evidence = {
          verificationNote,
          verifiedBy: actor.actor,
          verifiedAt: new Date().toISOString(),
        };
        recovery = {
          action: 'complete_manual_cutover',
          fields: `status='succeeded', stage='complete', completed_at=clock_timestamp(),
            reservation_released_at=clock_timestamp(),
            recovery_evidence=$7::jsonb,
            cleanup_state=CASE WHEN staging_secret_id IS NOT NULL THEN 'pending' ELSE 'not_required' END`,
          values: [JSON.stringify(evidence)],
          auditExtra: { manualCutoverVerified: true },
        };
      } else if (
        action !== undefined ||
        body.password !== undefined ||
        secretVersion !== undefined ||
        body.auditEvidence !== undefined ||
        body.evidenceRef !== undefined ||
        body.verificationNote !== undefined ||
        body.planDigest !== undefined
      ) {
        throw new DatabaseAdminError('Choose a supported recovery action for this database change.');
      }

      if (recovery) {
        const { action: recoveryAction, fields, values = [], auditExtra, beforeCas, afterCas } = recovery;
        const leaseToken = randomUUID();
        await adminTransaction(pool, async client => {
          await beforeCas?.(client);
          const result = await client.query(`UPDATE database_admin_mutations SET ${fields},
            recovery_code=NULL, reconcile_after=NULL, updated_at=clock_timestamp(),
            worker_lease_token=$6, worker_lease_expires_at=clock_timestamp()+interval '2 minutes'
            WHERE organization_id=$1 AND database_id=$2 AND id=$3 AND status='recovery_required'
              AND recovery_code=$4 AND stage=$5
              AND (worker_lease_expires_at IS NULL OR worker_lease_expires_at <= clock_timestamp())`,
          [organizationId, databaseId, mutationId, row.recovery_code, row.stage, leaseToken, ...values]);
          if (!result.rowCount) throw new DatabaseAdminError('This database change moved on while Soldeck was checking it. Refresh and try again.', 409);
          await afterCas?.(client);
          await auditAdminMutation(client, target, actor.actor, row.kind, 'reconciled', row.object_name, row.id, recoveryAction, auditExtra);
        });
        const claimed = await readAdminMutation(pool, organizationId, databaseId, mutationId);
        if (claimed.worker_lease_token === leaseToken) await processAdminMutation(pool, port, boss, claimed, password, dependencies);
      } else {
        await pool.query(`UPDATE database_admin_mutations SET reconcile_after=NULL
          WHERE organization_id=$1 AND database_id=$2 AND id=$3
            AND (worker_lease_expires_at IS NULL OR worker_lease_expires_at <= clock_timestamp())`,
        [organizationId, databaseId, mutationId]);
        const claimed = await claimAdminMutation(pool, organizationId, mutationId);
        if (claimed) await processAdminMutation(pool, port, boss, claimed, undefined, dependencies);
      }
      return toAdminMutation(await readAdminMutation(pool, organizationId, databaseId, mutationId));
    },
    async createDatabase(id: string, body: Record<string, unknown>, confirmOverrides?: ReadonlySet<string>) {
      validateFields(body, ['name', 'charset', 'collation']);
      const name = databaseObjectName(body.name);
      const engine = await engineOf(id);
      guardSystem(name, engine);
      // MySQL takes its own character sets and collations; left out, the server default (utf8mb4) applies.
      const charset = databaseCharset(body.charset, engine ?? 'postgres');
      const collation = databaseCollation(body.collation, engine ?? 'postgres', charset);
      const metadata: Record<string, unknown> = {
        ...(charset ? { charset } : {}),
        ...(collation ? { collation } : {}),
      };
      return mutate(id, 'create_database', name, { metadata, confirmOverrides });
    },
    async deleteDatabase(id: string, body: Record<string, unknown>, confirmOverrides?: ReadonlySet<string>) {
      validateFields(body, ['name', 'confirmation']);
      const name = databaseObjectName(body.name);
      return mutate(id, 'delete_database', name, {
        disruptive: true, confirmation: body.confirmation, warnings: [systemDeleteWarning(name, 'database', await engineOf(id))], confirmOverrides,
      });
    },
    async createUser(id: string, body: Record<string, unknown>, confirmOverrides?: ReadonlySet<string>) {
      validateFields(body, ['name', 'type', 'password', 'secretId', 'confirmation']);
      const type = databaseUserType(body.type);
      const engine = await engineOf(id);
      // MySQL lists an IAM principal by the part of its email before @, but is given the whole email.
      const { name, email } = databaseUserToCreate(body.name, type, engine ?? 'postgres');
      guardSystem(name, engine);
      if (type !== 'BUILT_IN' && (body.password !== undefined || body.secretId !== undefined)) {
        throw new DatabaseAdminError('IAM users are passwordless.');
      }
      const secretId = secretInput(body.secretId);
      if (type === 'BUILT_IN' && !body.password && !secretId) {
        throw new DatabaseAdminError('Provide a password or a Secret Manager secret ID for the generated password.');
      }
      // Creating BUILT_IN password users on Protected databases requires the exact Environment confirmation.
      // Passwordless CLOUD_IAM_USER / CLOUD_IAM_SERVICE_ACCOUNT creation needs none.
      return mutate(id, 'create_user', name, {
        type,
        // A MySQL password user may connect from any host, as Cloud SQL's console makes one.
        host: type === 'BUILT_IN' ? builtInUserHost(engine) : undefined,
        ...(email ? { metadata: { iamEmail: email } } : {}),
        secretId,
        disruptive: type === 'BUILT_IN' || Boolean(secretId),
        confirmation: body.confirmation,
        password: type === 'BUILT_IN' ? passwordInput(body.password) : undefined,
        confirmOverrides,
      });
    },
    async rotatePassword(id: string, body: Record<string, unknown>, confirmOverrides?: ReadonlySet<string>) {
      validateFields(body, [
        'name',
        'type',
        'host',
        'password',
        'secretId',
        'confirmation',
        'cutoverStrategy',
        'maintenanceAcknowledged',
      ]);
      const name = databaseUserName(body.name);
      const secretId = secretInput(body.secretId);
      if (!body.password && !secretId) throw new DatabaseAdminError('Provide a password or a Secret Manager secret ID for the generated password.');
      if (body.type !== undefined && databaseUserType(body.type) !== 'BUILT_IN') {
        throw new DatabaseAdminError('IAM users do not have database passwords.');
      }
      const cutoverStrategy = parseCutoverStrategy(body.cutoverStrategy);
      if (body.maintenanceAcknowledged !== true) {
        throw new DatabaseAdminError('Acknowledge the maintenance window interruption (maintenanceAcknowledged: true) before rotating a database password.');
      }
      if (cutoverStrategy === 'managed_maintenance' && !secretId) {
        throw new DatabaseAdminError('Managed maintenance cutover requires a Managed Secret ID; otherwise select "manual_maintenance".');
      }
      return mutate(id, 'rotate_password', name, {
        host: userHost(body.host),
        password: passwordInput(body.password),
        secretId,
        disruptive: true,
        confirmation: body.confirmation,
        cutoverStrategy,
        maintenanceAcknowledged: true,
        confirmOverrides,
      });
    },
    async deleteUser(id: string, body: Record<string, unknown>, confirmOverrides?: ReadonlySet<string>) {
      validateFields(body, ['name', 'type', 'host', 'confirmation']);
      const engine = await engineOf(id);
      // MySQL lists IAM principals by a plain name, not an email, so only the name's characters are checked.
      const type = body.type === undefined || engine === 'mysql' ? undefined : databaseUserType(body.type);
      if (body.type !== undefined) databaseUserType(body.type);
      const name = databaseUserName(body.name, type);
      return mutate(id, 'delete_user', name, {
        host: userHost(body.host), disruptive: true, confirmation: body.confirmation,
        warnings: [systemDeleteWarning(name, 'user', engine)], confirmOverrides,
      });
    },
  };
}

/** A Google read that stayed busy after the shared retries: say what could not be read, not a misleading reason. */
function throwIfBusyRead(error: unknown): void {
  const message = unavailableReadMessage(error);
  if (message) throw new DatabaseAdminError(message, 503);
}
