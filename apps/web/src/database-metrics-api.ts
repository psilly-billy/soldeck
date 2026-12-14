import type { ActorContext } from '../../../packages/core/src/actor';
import { DatabaseAdminError } from '../../../packages/core/src/database-admin';
import {
  DatabaseMetricsError,
  InvalidDatabaseMetricsWindowError,
  parseDatabaseMetricsWindow,
  type DatabaseMetricsPort,
} from '../../../packages/core/src/database-metrics';
import { databaseMetrics } from '../../../packages/db/src/database-metrics';
import { GcpDatabaseMetricsAdapter } from '@soldeck/gcp/gcp-database-metrics';
import { FakeDatabaseMetricsAdapter } from '@soldeck/gcp/fakes/gcp-database-metrics';
import { unexpectedErrorResponse } from './api-route';
import { authErrorResponse, authorizeRequest } from './auth';
import { getRuntime } from './runtime';

const defaultMetricsPort: DatabaseMetricsPort =
  process.env.SOLDECK_USE_FAKE_CLOUD === 'true'
    ? new FakeDatabaseMetricsAdapter()
    : new GcpDatabaseMetricsAdapter();

export type DatabaseMetricsService = ReturnType<typeof databaseMetrics>;
export type GetDatabaseMetricsService = (actor: ActorContext) => Promise<DatabaseMetricsService>;

const NO_STORE = { 'Cache-Control': 'no-store' };

export async function getDatabaseMetricsService(actor: ActorContext): Promise<DatabaseMetricsService> {
  const { pool } = await getRuntime();
  return databaseMetrics(pool, actor, defaultMetricsPort);
}

export async function getDatabaseMetricsHandler(
  databaseId: string,
  request: Request,
  get: GetDatabaseMetricsService = getDatabaseMetricsService,
): Promise<Response> {
  try {
    const actor = await authorizeRequest(request);
    const url = new URL(request.url, 'http://localhost');
    const windowValues = url.searchParams.getAll('window');
    if (windowValues.length > 1) {
      throw new InvalidDatabaseMetricsWindowError('Specify at most one window query parameter.');
    }
    const window = parseDatabaseMetricsWindow(windowValues[0]);
    const service = await get(actor);
    const metrics = await service.read(databaseId, window, request.signal);
    return Response.json(metrics, { status: 200, headers: NO_STORE });
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) {
      authResponse.headers.set('Cache-Control', 'no-store');
      return authResponse;
    }
    if (error instanceof InvalidDatabaseMetricsWindowError) {
      return Response.json({ error: error.message }, { status: 400, headers: NO_STORE });
    }
    if (error instanceof DatabaseAdminError) {
      return Response.json({ error: error.message }, { status: error.status, headers: NO_STORE });
    }
    if (error instanceof DatabaseMetricsError) {
      return Response.json({ error: error.message, code: error.code }, { status: error.status, headers: NO_STORE });
    }
    // Nearly always Google not answering: 502, logged with the request id like every unforeseen failure.
    return unexpectedErrorResponse(error, 'Cloud SQL metrics could not be loaded right now.', undefined, 502);
  }
}
