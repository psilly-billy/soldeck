import { foreignInstallSql, hasPhysicalOwner, managedJobScheduleName, physicalJobLockKey } from './physical-ownership';
import { FOREIGN_INSTALL_CODE, FOREIGN_INSTALL_REFUSAL } from '../../core/src/external-resources';
import { INSTALL_CONFLICT_CODE, installConflictWarning } from '../../core/src/install-identity';
import { requireOverrides, splitConfirmOverrides } from '../../core/src/overrides';
import { environmentInstallConflict } from './install-identity';
import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { ActorContext } from '../../core/src/actor';
import { isUuid, type ProtectionTier } from '../../core/src/applications';
import {
  JobError, jobConsoleUrls, parseJobCancelRequest, parseJobExecutionName, parseJobExecutionsQuery,
  parseJobLogsQuery, parseJobRunRequest, parseJobScheduleRequest,
  type JobDetail, type JobIdentity, type JobMutationConfirmation, type JobMutationResult, type JobOrigin,
  type JobObservation, type JobsPort,
} from '../../core/src/jobs';
import { lockBucketProject } from './buckets';
import { activeStateMoveSql } from './state-location';
import { hiddenTargetsOf } from './project-reach';

interface JobRecord extends JobIdentity {
  id: string;
  targetId: string;
  displayName: string;
  status: string;
  provisioned: boolean;
  disconnected: boolean;
  environmentId: string | null;
  environmentName: string | null;
  protectionTier: ProtectionTier | null;
  hasConfiguredSchedule?: boolean;
  /** External jobs: managed by another Soldeck install. */
  foreignInstall?: boolean;
}

type Queryable = Pool | PoolClient;

/** `hidden`: the projects whoever asks cannot reach (project-reach.ts). A job of one is not found, like an id that names nothing. */
async function findJob(db: Queryable, organizationId: string, origin: JobOrigin, id: string, hidden: readonly string[], lock = false) {
  const notFound = () => new JobError('not_found', 'Job was not found.', 404);
  if (!isUuid(id) || (origin !== 'managed' && origin !== 'external')) throw notFound();
  const { rows: [job] } = await db.query<JobRecord>(origin === 'managed' ? `
    SELECT mr.id, mr.name AS "jobName", mr.status, mr.applied_spec IS NOT NULL AS provisioned,
      ct.disconnected_at IS NOT NULL AS disconnected, ct.id AS "targetId", ct.project_id AS "projectId",
      ct.default_region AS region, ct.display_name AS "displayName",
      e.id AS "environmentId", e.name AS "environmentName", e.protection_tier AS "protectionTier",
      mr.applied_spec->>'schedule' IS NOT NULL AS "hasConfiguredSchedule"
    FROM managed_resources mr
    JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
    JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
    WHERE mr.organization_id = $1 AND mr.id = $2 AND mr.resource_type = 'job' AND mr.released_at IS NULL
      AND (mr.status <> 'healthy' OR mr.applied_spec IS NOT NULL) AND NOT (ct.id = ANY($3::uuid[]))
    ${lock ? 'FOR SHARE OF mr, e, ct' : ''}
  ` : `
    SELECT er.id, er.native_name AS "jobName", er.status, true AS provisioned,
      ct.disconnected_at IS NOT NULL AS disconnected, ct.id AS "targetId", ct.project_id AS "projectId",
      er.region, ct.display_name AS "displayName",
      NULL AS "environmentId", NULL AS "environmentName", NULL AS "protectionTier",
      ${foreignInstallSql('er')} AS "foreignInstall"
    FROM external_resources er
    JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (er.organization_id, er.cloud_target_id)
    WHERE er.organization_id = $1 AND er.id = $2 AND er.resource_type = 'job' AND NOT (ct.id = ANY($3::uuid[]))
    ${lock ? 'FOR SHARE OF er, ct' : ''}
  `, [organizationId, id, [...hidden]]);
  if (!job) throw notFound();
  if (job.hasConfiguredSchedule && job.environmentId) {
    job.schedulerNameHint = `projects/${job.projectId}/locations/${job.region}/jobs/` +
      managedJobScheduleName(organizationId, job.environmentId, job.jobName);
  }
  return job;
}

function identity(job: JobRecord): JobIdentity {
  const { projectId, region, jobName, schedulerNameHint } = job;
  return { projectId, region, jobName, ...(schedulerNameHint ? { schedulerNameHint } : {}) };
}

function physicalKey(job: JobIdentity) {
  return physicalJobLockKey(job.projectId, job.region, job.jobName);
}

function readBlocker(job: JobRecord) {
  if (job.disconnected) return new JobError('target_disconnected', 'Connect the project first.', 409);
  if (!job.provisioned) return new JobError('not_provisioned', 'This Job has not been provisioned.', 409);
  return null;
}

interface EnvironmentAlias {
  id: string;
  organizationId: string;
  name: string;
  protectionTier: ProtectionTier;
  busy: boolean;
  isAlias: boolean;
}

async function environmentAliases(db: Queryable, job: JobRecord, origin: JobOrigin, lock = false) {
  const { rows } = await db.query<EnvironmentAlias>(`
    SELECT e.id, e.organization_id AS "organizationId", e.name, e.protection_tier AS "protectionTier",
      (EXISTS (SELECT 1 FROM structural_changes sc
         WHERE (sc.organization_id, sc.environment_id) = (e.organization_id, e.id)
           AND sc.status IN ('planning', 'awaiting_confirmation', 'applying', 'recovery_required'))
       OR EXISTS (SELECT 1 FROM environment_teardowns et
         WHERE (et.organization_id, et.environment_id) = (e.organization_id, e.id)
           AND et.status IN ('planning', 'awaiting_confirmation', 'destroying', 'auditing', 'recovery_required'))
       OR EXISTS (SELECT 1 FROM resource_ownership_changes oc
         WHERE (oc.organization_id, oc.environment_id) = (e.organization_id, e.id)
           AND oc.status IN ('planning', 'awaiting_confirmation', 'executing', 'recovery_required'))
       OR EXISTS (${activeStateMoveSql('e.organization_id', '= e.id')})
      ) AS busy,
      ($4 = 'external' OR e.id = $5 OR EXISTS (
        SELECT 1 FROM managed_resources mr
        WHERE (mr.organization_id, mr.environment_id) = (e.organization_id, e.id)
          AND mr.resource_type = 'job' AND mr.name = $3 AND mr.released_at IS NULL
          AND (mr.status <> 'healthy' OR mr.applied_spec IS NOT NULL)
      )) AS "isAlias"
    FROM environments e
    JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
    WHERE ct.project_id = $1 AND ct.default_region = $2
    ORDER BY e.organization_id, e.id ${lock ? 'FOR NO KEY UPDATE OF e' : ''}
  `, [job.projectId, job.region, job.jobName, origin, job.environmentId]);
  return rows;
}

async function hasOwnershipReservation(db: Queryable, job: JobRecord) {
  const { rowCount } = await db.query(`SELECT 1 FROM resource_ownership_changes
    WHERE (project_id, region, native_name) = ($1, $2, $3)
      AND status IN ('planning', 'awaiting_confirmation', 'executing', 'recovery_required') LIMIT 1`,
  [job.projectId, job.region, job.jobName]);
  return Boolean(rowCount);
}

/** A protected Environment of another organization also deploys this Job: only that organization changes it. */
function jobOrganizationBlocker(aliases: EnvironmentAlias[], actor: ActorContext) {
  if (aliases.some(alias => alias.isAlias && alias.protectionTier === 'protected' && alias.organizationId !== actor.organizationId)) {
    return new JobError('forbidden', 'A protected Environment of another organization manages this Job.', 403);
  }
  return null;
}

function writeBlocker(job: JobRecord, aliases: EnvironmentAlias[], actor: ActorContext) {
  const blocked = readBlocker(job) ?? jobOrganizationBlocker(aliases, actor);
  if (blocked) return blocked;
  if (aliases.some(alias => alias.busy)) {
    return new JobError('resource_busy', 'A structural change, teardown, or ownership change is active.', 409);
  }
  return null;
}

function verifyConfirmation(origin: JobOrigin, aliases: EnvironmentAlias[], input: JobMutationConfirmation) {
  if (origin === 'external' && input.externalWriteConfirmed !== true) {
    throw new JobError('external_write_confirmation_required', 'Confirm the external Job mutation.', 400);
  }
  const supplied = new Map(input.protectedEnvironmentConfirmations.map(item => [item.environmentId, item.confirmationText]));
  const required = aliases.filter(alias => alias.isAlias && alias.protectionTier === 'protected');
  if (required.length !== supplied.size || required.some(alias => supplied.get(alias.id) !== alias.name)) {
    throw new JobError('protected_confirmation_required', 'Confirm all current Protected Environments exactly.', 400);
  }
}

type JobAction = 'job_run_override' | 'job_execution_cancel' | 'job_schedule_pause' | 'job_schedule_resume';
type MutationPayload = { submission: Awaited<ReturnType<JobsPort['runJob']>> } |
  { schedule: Awaited<ReturnType<JobsPort['setScheduleState']>> };

interface JobRunRequestRecord {
  request_hash: string;
  status: 'pending' | 'submitted' | 'submission_unknown' | 'failed';
  response_json: JobMutationResult | { code: string; message: string; status: number } | null;
  correlation_id: string;
}

function readRunRequest(db: Queryable, key: string[]) {
  return db.query<JobRunRequestRecord>(`SELECT request_hash, status, response_json, correlation_id
    FROM job_run_requests WHERE (organization_id, origin, resource_id, request_id) = ($1, $2, $3, $4)`, key);
}

function unknownRun(correlationId?: string) {
  return new JobError('submission_unknown', 'Cloud Run did not confirm the Job submission outcome.', 503, correlationId);
}

function replayRun(record: JobRunRequestRecord, hash: string): JobMutationResult {
  const { status, response_json: response, correlation_id: correlationId } = record;
  if (record.request_hash !== hash) {
    throw new JobError('idempotency_conflict', 'This request ID was already used for a different Job run.', 409);
  }
  if (status === 'submitted' && response && 'correlationId' in response) return response;
  if (status === 'failed' && response && 'code' in response) {
    throw new JobError(response.code, response.message, response.status, correlationId);
  }
  throw unknownRun(correlationId);
}

export function jobs(pool: Pool, actor: ActorContext, port: JobsPort) {
  const { organizationId } = actor;
  const hidden = hiddenTargetsOf(actor);
  const resolve = (origin: JobOrigin, id: string) => findJob(pool, organizationId, origin, id, hidden);

  async function liveIdentity(origin: JobOrigin, id: string) {
    const job = await resolve(origin, id);
    const blocker = readBlocker(job);
    if (blocker) throw blocker;
    return identity(job);
  }

  async function mutate(origin: JobOrigin, id: string, action: JobAction, input: JobMutationConfirmation,
    details: Record<string, unknown>, submit: (job: JobIdentity) => Promise<MutationPayload>,
    runRequest: { id: string; hash: string } | undefined, confirmed: ReadonlySet<string>): Promise<JobMutationResult> {
    const initial = await resolve(origin, id);
    const requestKey = runRequest ? [organizationId, origin, id, runRequest.id] : undefined;
    const replay = async (db: Queryable) => {
      if (!requestKey || !runRequest) return undefined;
      const { rows: [record] } = await readRunRequest(db, requestKey);
      if (!record) return undefined;
      const blocker = jobOrganizationBlocker(await environmentAliases(db, initial, origin), actor);
      if (blocker) throw blocker;
      return replayRun(record, runRequest.hash);
    };
    const client = await pool.connect();
    const key = physicalKey(initial);
    const correlationId = randomUUID();
    let locked = false;
    let discard = false;
    try {
      const { rows: [lock] } = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired', [key]);
      locked = lock.acquired;
      const previous = await replay(client);
      if (previous) return previous;
      if (!locked) throw new JobError('resource_busy', 'Another Job mutation is in progress.', 409);

      const check = async (underLock: boolean) => {
        const job = await findJob(client, organizationId, origin, id, hidden, underLock);
        if (physicalKey(job) !== key || job.targetId !== initial.targetId) {
          throw new JobError('identity_changed', 'The Job identity changed.', 409);
        }
        // Query state after taking all row locks so the checks use a fresh READ COMMITTED snapshot.
        if (underLock) await environmentAliases(client, job, origin, true);
        const currentAliases = await environmentAliases(client, job, origin);
        const blocker = writeBlocker(job, currentAliases, actor) ?? await externalOwnershipBlocker(client, origin, job);
        if (blocker) throw blocker;
        // A Job of an environment from a copied database: "Are you sure?" (`copied_database`), asked
        // before anything is recorded; under the lock only re-checked.
        const conflict = origin === 'managed' && job.environmentId
          ? await environmentInstallConflict(client, organizationId, job.environmentId) : null;
        if (conflict && !underLock) {
          const accepted = requireOverrides(confirmed, [installConflictWarning(conflict)]).map(warning => warning.code);
          details.acceptedOverrides = accepted;
        } else if (conflict && !confirmed.has('copied_database')) {
          throw new JobError(INSTALL_CONFLICT_CODE, conflict.reason, 409);
        }
        if (await hasOwnershipReservation(client, job)) {
          throw new JobError('resource_busy', 'An ownership change is active for this Job.', 409);
        }
        verifyConfirmation(origin, currentAliases, input);
        return job;
      };

      await check(false);
      const audit = (outcome: 'requested' | 'accepted' | 'rejected' | 'unknown', extra?: object) =>
        client.query(`INSERT INTO audit_log
          (organization_id, cloud_target_id, application_id, environment_id, actor, action, outcome, details)
          VALUES ($1, $2, (SELECT application_id FROM environments WHERE organization_id = $1 AND id = $3),
            $3, $4, $5, $6, $7)`,
        [organizationId, initial.targetId, initial.environmentId, actor.actor, action, outcome, {
          correlationId, origin, resourceId: id, projectId: initial.projectId, region: initial.region,
          jobName: initial.jobName, actor: actor.actor, ...details, ...extra,
        }]);

      const recordRun = async (status: JobRunRequestRecord['status'], response: JobRunRequestRecord['response_json']) => {
        if (!requestKey) return;
        try {
          await client.query(`UPDATE job_run_requests SET status = $5, response_json = $6, updated_at = clock_timestamp()
            WHERE (organization_id, origin, resource_id, request_id) = ($1, $2, $3, $4)`,
          [...requestKey, status, response]);
        } catch {
          throw unknownRun(correlationId);
        }
      };

      // The session lock stays held across the autocommit audit and the admission transaction.
      await audit('requested');
      if (requestKey && runRequest) {
        const { rowCount } = await client.query(`INSERT INTO job_run_requests
          (organization_id, origin, resource_id, request_id, request_hash, status, correlation_id)
          VALUES ($1, $2, $3, $4, $5, 'pending', $6) ON CONFLICT DO NOTHING`,
        [...requestKey, runRequest.hash, correlationId]);
        if (!rowCount) {
          const prior = await replay(client);
          if (prior) return prior;
          throw unknownRun(correlationId);
        }
      }
      let providerAccepted = false;
      let transaction = false;
      let result: MutationPayload;
      try {
        await client.query('BEGIN');
        transaction = true;
        await client.query("SET LOCAL lock_timeout = '5s'");
        await lockBucketProject(client, initial.projectId);
        await client.query(`SELECT id FROM cloud_targets WHERE project_id = $1
          ORDER BY organization_id, id FOR NO KEY UPDATE`, [initial.projectId]);
        const live = await check(true);
        result = await submit(identity(live));
        providerAccepted = true;
        await client.query('COMMIT');
        transaction = false;
      } catch (error) {
        if (transaction) {
          try { await client.query('ROLLBACK'); }
          catch { discard = true; }
        }
        let failure = providerAccepted
          ? new JobError('submission_unknown', 'The Job mutation outcome could not be recorded.', 502)
          : error instanceof JobError ? error
          : new JobError('mutation_failed', 'The Job mutation failed.', 500);
        if (requestKey && failure.code === 'submission_unknown') failure = unknownRun(correlationId);
        const outcome = failure.code === 'submission_unknown' ? 'unknown' : 'rejected';
        if (!discard) {
          try { await audit(outcome, { errorCode: failure.code }); }
          catch { /* The requested entry is already durable. */ }
          await recordRun(outcome === 'unknown' ? 'submission_unknown' : 'failed', outcome === 'unknown' ? null : {
            code: failure.code, message: failure.message, status: failure.status,
          });
        }
        throw new JobError(failure.code, failure.message, failure.status, correlationId);
      }
      const response = { correlationId, ...result };
      await recordRun('submitted', response);
      try {
        await audit('accepted', 'submission' in result ? { operationName: result.submission.operationName } : {});
      } catch {
        try { await audit('unknown', { errorCode: 'submission_unknown' }); }
        catch { /* The requested entry is already durable. */ }
        throw new JobError('submission_unknown', 'The Job mutation outcome could not be recorded.', 503, correlationId);
      }
      return response;
    } finally {
      try {
        if (locked && !discard) await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]);
      } catch {
        discard = true;
      } finally {
        client.release(discard);
      }
    }
  }

  async function externalOwnershipBlocker(db: Queryable, origin: JobOrigin, job: JobRecord) {
    // Every Job change (run, cancel, schedule pause/resume) and the detail capability pass here.
    if (origin === 'external' && job.foreignInstall) return new JobError(FOREIGN_INSTALL_CODE, FOREIGN_INSTALL_REFUSAL, 409);
    if (origin === 'external' && await hasPhysicalOwner(db, {
      resourceType: 'job', name: job.jobName, projectId: job.projectId, region: job.region,
    }, organizationId)) {
      return new JobError('forbidden', 'Another organization manages this Job.', 403);
    }
    return null;
  }

  return {
    async detail(origin: JobOrigin, id: string): Promise<JobDetail> {
      const job = await resolve(origin, id);
      const aliases = await environmentAliases(pool, job, origin);
      const blocker = writeBlocker(job, aliases, actor) ?? await externalOwnershipBlocker(pool, origin, job) ?? (await hasOwnershipReservation(pool, job)
        ? new JobError('resource_busy', 'An ownership change is active for this Job.', 409) : null);
      const environment = job.environmentId ? {
        id: job.environmentId, name: job.environmentName!, protectionTier: job.protectionTier!,
      } : null;
      return {
        ...identity(job), origin, resourceId: job.id, environment,
        provisioned: job.provisioned, disconnected: job.disconnected, lastKnownStatus: job.status,
        target: { id: job.targetId, projectId: job.projectId, displayName: job.displayName },
        protectedEnvironments: aliases.filter(alias => alias.isAlias && alias.organizationId === organizationId && alias.protectionTier === 'protected')
          .map(({ id, name }) => ({ id, name })),
        capability: {
          canRun: !blocker, canCancel: !blocker, canManageSchedules: !blocker,
          code: blocker?.code ?? null, reason: blocker?.message ?? null,
          requiresExternalWriteConfirmation: origin === 'external',
        },
        consoleUrls: jobConsoleUrls(job.projectId, job.region, job.jobName),
      };
    },
    async observe(origin: JobOrigin, id: string): Promise<JobObservation> {
      const job = await liveIdentity(origin, id);
      const configuration = await port.readJob(job);
      const scheduleDiscovery = await port.discoverSchedules(job).catch(error => ({
        status: 'unavailable' as const, schedules: [],
        errorCode: error instanceof JobError ? error.code : 'provider_unavailable',
      }));
      return { ...configuration, scheduleDiscovery, observedAt: new Date().toISOString() };
    },
    async executions(origin: JobOrigin, id: string, query: URLSearchParams) {
      const parsed = parseJobExecutionsQuery(query);
      return port.listExecutions(await liveIdentity(origin, id), parsed);
    },
    async logs(origin: JobOrigin, id: string, executionName: string, query: URLSearchParams) {
      const name = parseJobExecutionName(executionName);
      const parsed = parseJobLogsQuery(query);
      return port.readExecutionLogs(await liveIdentity(origin, id), name, parsed);
    },
    async run(origin: JobOrigin, id: string, raw: unknown) {
      const { body, confirmed } = splitConfirmOverrides(raw);
      const { requestId, ...input } = parseJobRunRequest(body);
      // The parser builds fields in a fixed order; confirmation order has no meaning.
      const runRequest = requestId ? {
        id: requestId,
        hash: createHash('sha256').update(JSON.stringify({
          ...input,
          protectedEnvironmentConfirmations: [...input.protectedEnvironmentConfirmations]
            .sort((a, b) => a.environmentId.localeCompare(b.environmentId)),
        })).digest('hex'),
      } : undefined;
      const auditDetails: Record<string, unknown> = {
        containerName: input.containerName ?? null, envKeys: input.env?.map(item => item.name) ?? [],
        argCount: input.args?.length ?? 0, taskCount: input.taskCount, timeoutSeconds: input.timeoutSeconds,
      };
      return mutate(origin, id, 'job_run_override', input, auditDetails, async job => {
        const { containers } = await port.readJob(job);
        const hasContainerOverrides = input.args !== undefined || input.env !== undefined;
        const selected = input.containerName ?? (containers.length === 1 ? containers[0].name : undefined);
        if (
          (hasContainerOverrides || input.containerName !== undefined) &&
          (selected === undefined || !containers.some(container => container.name === selected))
        ) {
          throw new JobError('invalid_container', 'Select a container from the live Job configuration.', 400);
        }
        auditDetails.containerName = selected ?? null;
        try {
          return { submission: await port.runJob(job, { ...input, containerName: selected }) };
        } catch (error) {
          if (!runRequest || error instanceof JobError) throw error;
          throw unknownRun();
        }
      }, runRequest, confirmed);
    },
    async cancel(origin: JobOrigin, id: string, executionName: string, raw: unknown) {
      const { body, confirmed } = splitConfirmOverrides(raw);
      const name = parseJobExecutionName(executionName);
      const input = parseJobCancelRequest(body);
      return mutate(origin, id, 'job_execution_cancel', input, {
        executionName: name, executionUid: input.expectedExecutionUid,
      }, async job => ({ submission: await port.cancelExecution(job, name, input.expectedExecutionUid) }), undefined, confirmed);
    },
    async schedule(origin: JobOrigin, id: string, raw: unknown) {
      const { body, confirmed } = splitConfirmOverrides(raw);
      const input = parseJobScheduleRequest(body);
      return mutate(origin, id, input.action === 'pause' ? 'job_schedule_pause' : 'job_schedule_resume',
        input, { schedulerName: input.schedulerName },
        async job => ({ schedule: await port.setScheduleState(job, input.schedulerName, input.action) }), undefined, confirmed);
    },
  };
}

