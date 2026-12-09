import type { Pool } from 'pg';
import type { ActorContext } from '../../core/src/actor';
import {
  parseDatabaseMetricsWindow,
  type DatabaseMetricsPort,
  type DatabaseMetricsResponse,
} from '../../core/src/database-metrics';
import { DatabaseAdminError } from '../../core/src/database-admin';
import { resolveDatabaseTarget } from './database-targets';
import { refuseHidden } from './project-reach';

export function databaseMetrics(
  pool: Pool,
  actor: ActorContext,
  port: DatabaseMetricsPort,
) {
  return {
    async read(
      databaseId: string,
      windowInput?: unknown,
      signal?: AbortSignal,
    ): Promise<DatabaseMetricsResponse> {
      const window = parseDatabaseMetricsWindow(windowInput);
      // A database of a project the account cannot reach is answered like one that does not exist.
      await refuseHidden(pool, actor, databaseId, () => new DatabaseAdminError('Database not found.', 404));
      // Read-only target lookup directly on the pool with no transaction or locks held during Monitoring HTTP calls.
      const target = await resolveDatabaseTarget(pool, actor.organizationId, databaseId, false);
      return port.read(target, window, signal);
    },
  };
}
