import type { ActorContext } from '../../../core/src/actor';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import type { Day2OperationsPort, OperationRecord } from '../../../core/src/operations';
import type { OperationAuditAction, OperationRow, appendOperationAudit } from './operation-records';

/**
 * What every Day-2 operation request knows: who asked, in which organization, and the warnings the
 * request accepted. `day2Operations` builds it and hands it to its groups of requests
 * (database-operation-requests.ts, service-operation-requests.ts).
 */
export interface OperationRequestContext {
  pool: Pool;
  boss: PgBoss;
  actor: ActorContext;
  readPort: Day2OperationsPort | undefined;
  confirmOverrides: ReadonlySet<string>;
  organizationId: string;
  /** A record just inserted, before `operation_requested` stored who started it. */
  requestedRecord: (row: OperationRow) => OperationRecord;
  appendActorAudit: (
    client: PoolClient, context: Parameters<typeof appendOperationAudit>[1],
    action: OperationAuditAction, outcome: string, details: { operationId: string } & Record<string, unknown>,
  ) => Promise<void>;
}
