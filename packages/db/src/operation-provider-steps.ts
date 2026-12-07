import { ensureTransferGrant, type TransferGrantPort } from './operation-transfer-grants';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  CloudSqlSubmissionRejectedError,
  CloudSqlTerminalOperationError,
  InvalidOperationError,
  OperationDeferredError,
  OperationSubmissionUnknownError,
  type CloudSqlOperationHandle,
  type CloudSqlOperationSnapshot,
  type Day2OperationsPort,
  type DurableDatabaseExecutionContext,
} from '../../core/src/operations';

type TerminalSnapshot = Extract<CloudSqlOperationSnapshot, { status: 'DONE' }>;

interface ProviderStep {
  state: 'submitting' | 'submitted' | 'succeeded' | 'failed' | 'submission_unknown';
  provider_operation_project: string | null;
  provider_operation_name: string | null;
  terminal_snapshot: TerminalSnapshot | null;
}

export class OperationLeaseLostError extends Error {}

export async function lockOperationLease(
  db: PoolClient,
  organizationId: string,
  operationId: string,
  leaseToken: string,
): Promise<void> {
  const result = await db.query(
    `SELECT 1 FROM operations WHERE organization_id = $1 AND id = $2
       AND worker_lease_token = $3 AND worker_lease_expires_at > clock_timestamp()
       AND status = 'running' FOR UPDATE`,
    [organizationId, operationId, leaseToken],
  );
  if (!result.rowCount) throw new OperationLeaseLostError();
}

export function validCloudSqlHandle(value: unknown): value is CloudSqlOperationHandle {
  if (!value || typeof value !== 'object') return false;
  const { projectId, operationName } = value as Partial<CloudSqlOperationHandle>;
  return typeof projectId === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(projectId)
    && typeof operationName === 'string' && /^[a-zA-Z0-9._-]{1,256}$/.test(operationName);
}

export function operationSubmissionUnknownMessage(target: string, startedAt: string): string {
  return `Submission for "${target}" at ${startedAt} could not be verified. Inspect Cloud SQL operation history before retrying.`;
}

export function createDurableDatabaseExecutionContext(
  pool: Pool,
  port: Pick<Day2OperationsPort, 'getCloudSqlOperation'> & TransferGrantPort,
  organizationId: string,
  operationId: string,
  leaseToken: string,
  lockPrimarySubmissionTargets?: (client: PoolClient) => Promise<() => Promise<void>>,
): DurableDatabaseExecutionContext {
  const operation = [organizationId, operationId];
  async function fenced<T>(
    run: (client: PoolClient) => Promise<T>,
    lockTargets?: (client: PoolClient) => Promise<() => Promise<void>>,
  ): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const validateTargets = await lockTargets?.(client);
      await lockOperationLease(client, organizationId, operationId, leaseToken);
      await validateTargets?.();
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

  return {
    ensureTemporaryBucketGrant: grant => ensureTransferGrant(pool, port, organizationId, operationId, grant, fenced),

    async recordProgress(resultPatch, logs) {
      await fenced(client => client.query(
        `UPDATE operations SET result = COALESCE(result, '{}'::jsonb) || $3::jsonb,
          logs = $4 WHERE organization_id = $1 AND id = $2`,
        [...operation, JSON.stringify(resultPatch), logs],
      ));
    },

    async runCloudSqlStep(key, submission) {
      const step = [...operation, key];
      const { rows: [prior] } = await pool.query<ProviderStep>(
        `SELECT state, provider_operation_project, provider_operation_name, terminal_snapshot
         FROM operation_provider_steps WHERE organization_id = $1 AND operation_id = $2 AND step_key = $3`,
        step,
      );
      if (prior?.state === 'succeeded' && prior.terminal_snapshot) return prior.terminal_snapshot;
      if (prior?.state === 'failed') {
        throw new CloudSqlTerminalOperationError(
          'Cloud SQL operation failed.',
          prior.terminal_snapshot?.errors,
          prior.terminal_snapshot?.handle,
        );
      }

      let handle: CloudSqlOperationHandle;
      if (prior?.provider_operation_project && prior.provider_operation_name) {
        handle = { projectId: prior.provider_operation_project, operationName: prior.provider_operation_name };
      } else if (prior) {
        if (prior.state === 'submitting') {
          await fenced(client => client.query(
            `UPDATE operation_provider_steps SET state = 'submission_unknown', updated_at = clock_timestamp()
             WHERE organization_id = $1 AND operation_id = $2 AND step_key = $3
               AND provider_operation_name IS NULL`, step,
          ));
        }
        throw new OperationSubmissionUnknownError('Cloud SQL submission has no confirmed handle.');
      } else {
        await submission.prepare?.();
        const attemptId = randomUUID();
        const attempt = [...step, attemptId];
        await fenced(client => client.query(
          `INSERT INTO operation_provider_steps
             (organization_id, operation_id, step_key, attempt_id, state, submission_started_at)
           VALUES ($1, $2, $3, $4, 'submitting', clock_timestamp())`, attempt,
        ), key === 'primary' ? lockPrimarySubmissionTargets : undefined);

        try {
          handle = await submission.submit();
          if (!validCloudSqlHandle(handle)) throw new OperationSubmissionUnknownError('Invalid Cloud SQL handle.');
        } catch (error) {
          if (error instanceof CloudSqlSubmissionRejectedError || error instanceof InvalidOperationError) {
            await fenced(client => client.query(
              `UPDATE operation_provider_steps SET state = 'failed', updated_at = clock_timestamp()
               WHERE organization_id = $1 AND operation_id = $2 AND step_key = $3 AND attempt_id = $4`, attempt,
            ));
            throw error;
          }
          if (error instanceof OperationSubmissionUnknownError && validCloudSqlHandle(error.providerOperation)) {
            handle = error.providerOperation;
          } else {
            await fenced(client => client.query(
              `UPDATE operation_provider_steps SET state = 'submission_unknown', updated_at = clock_timestamp()
               WHERE organization_id = $1 AND operation_id = $2 AND step_key = $3 AND attempt_id = $4
                 AND provider_operation_name IS NULL`, attempt,
            ));
            throw new OperationSubmissionUnknownError('Cloud SQL submission could not be confirmed.');
          }
        }

        handle = { projectId: handle.projectId, operationName: handle.operationName };
        // The exact attempt may fill an empty handle even after its worker loses the lease.
        const saved = await pool.query(
          `UPDATE operation_provider_steps SET state = 'submitted', provider_operation_project = $5,
             provider_operation_name = $6, provider_submitted_at = clock_timestamp(), updated_at = clock_timestamp()
           WHERE organization_id = $1 AND operation_id = $2 AND step_key = $3 AND attempt_id = $4
             AND state IN ('submitting', 'submission_unknown') AND provider_operation_name IS NULL`,
          [...attempt, handle.projectId, handle.operationName],
        );
        if (!saved.rowCount) throw new OperationLeaseLostError();
      }

      await fenced(async () => {});
      let snapshot: CloudSqlOperationSnapshot;
      try {
        snapshot = await port.getCloudSqlOperation(handle);
        if (snapshot.handle.projectId !== handle.projectId || snapshot.handle.operationName !== handle.operationName ||
            !['PENDING', 'RUNNING', 'DONE'].includes(snapshot.status) ||
            (snapshot.status === 'DONE' && (!Array.isArray(snapshot.errors) ||
              !snapshot.errors.every(error => error && typeof error.code === 'string' && typeof error.message === 'string')))) {
          throw new Error('Invalid Cloud SQL operation response.');
        }
      } catch {
        throw new OperationDeferredError('Unable to confirm Cloud SQL operation status; will retry reconciliation.', {
          state: 'polling', providerOperation: handle,
        });
      }

      if (snapshot.status !== 'DONE') {
        throw new OperationDeferredError('Cloud SQL operation is still in progress.', {
          state: 'polling', providerOperation: handle,
        });
      }

      const terminal: TerminalSnapshot = {
        status: 'DONE',
        handle,
        ...(typeof snapshot.endTime === 'string' && Number.isFinite(Date.parse(snapshot.endTime))
          ? { endTime: new Date(snapshot.endTime).toISOString() } : {}),
        errors: snapshot.errors.map(error => ({
          code: typeof error?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(error.code)
            ? error.code : 'UNKNOWN',
          message: 'Cloud SQL reported a terminal error. Inspect Cloud SQL operation history.',
        })),
      };
      await fenced(client => client.query(
        `UPDATE operation_provider_steps SET state = $4, terminal_snapshot = $5::jsonb,
           last_error_code = $6, updated_at = clock_timestamp()
         WHERE organization_id = $1 AND operation_id = $2 AND step_key = $3`,
        [...step, terminal.errors.length ? 'failed' : 'succeeded', JSON.stringify(terminal), terminal.errors[0]?.code ?? null],
      ));
      if (terminal.errors.length) throw new CloudSqlTerminalOperationError('Cloud SQL operation failed.', terminal.errors, handle);
      return terminal;
    },
  };
}
