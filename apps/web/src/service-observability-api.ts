import { isUuid, isValidCloudRunRevisionName } from '@soldeck/core';
import {
  SERVICE_OBSERVATION_WINDOWS, type ServiceLogQuery, type ServiceObservationTarget, type ServiceObservationWindow,
} from '../../../packages/core/src/service-observability';
import { GcpApiError } from '@soldeck/gcp/gcp-api-error';
import { GcpCredentialsError } from '@soldeck/gcp/gcp-user-credentials';
import { gcpRefusalResponse } from './gcp-refusal-response';
import { GcpServiceObservability } from '@soldeck/gcp/gcp-service-observability';
import { unexpectedErrorResponse } from './api-route';
import { authErrorResponse, authorizeRequest, jsonNoStore } from './auth';
import { getRuntime } from './runtime';

class InvalidObservationQuery extends Error {}

function parseLogQuery(params: URLSearchParams): ServiceLogQuery {
  const startTime = params.get('startTime');
  const endTime = params.get('endTime');
  const severity = params.get('severity') ?? 'all';
  const revisionName = params.get('revisionName') ?? undefined;
  const pageToken = params.get('pageToken') ?? undefined;
  const isTimestamp = (value: string) =>
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value) && Number.isFinite(Date.parse(value));
  if (!startTime || !endTime || !isTimestamp(startTime) || !isTimestamp(endTime)) {
    throw new InvalidObservationQuery('Provide startTime and endTime as UTC timestamps.');
  }
  const duration = Date.parse(endTime) - Date.parse(startTime);
  if (duration <= 0 || duration > 24 * 60 * 60 * 1000 || Date.parse(endTime) > Date.now() + 60_000) {
    throw new InvalidObservationQuery('Log windows must be positive, no longer than 24 hours, and end by the current time.');
  }
  if (severity !== 'all' && severity !== 'warnings' && severity !== 'errors') {
    throw new InvalidObservationQuery('Choose a valid log severity filter.');
  }
  if (revisionName !== undefined && !isValidCloudRunRevisionName(revisionName)) {
    throw new InvalidObservationQuery('Choose a valid revision name.');
  }
  if (pageToken !== undefined && (!pageToken || pageToken.length > 4096)) {
    throw new InvalidObservationQuery('Invalid log page token.');
  }
  return { startTime, endTime, severity, revisionName, pageToken };
}

/** A Service of a project the account cannot reach (`hidden`) is not found (docs/adr/0006). */
async function resolveServiceTarget(organizationId: string, origin: string, resourceId: string, hidden: readonly string[]) {
  const { pool } = await getRuntime();
  const { rows: [target] } = await pool.query<ServiceObservationTarget & { disconnected: boolean; provisioned: boolean }>(
    origin === 'managed'
      ? `SELECT ct.project_id AS "projectId", ct.default_region AS region, mr.name AS "serviceName",
            ct.disconnected_at IS NOT NULL AS disconnected, mr.applied_spec IS NOT NULL AS provisioned
         FROM managed_resources mr
         JOIN environments e ON (mr.organization_id, mr.environment_id) = (e.organization_id, e.id)
         JOIN cloud_targets ct ON (e.organization_id, e.cloud_target_id) = (ct.organization_id, ct.id)
         WHERE mr.organization_id = $1 AND mr.id = $2 AND mr.resource_type = 'service' AND mr.released_at IS NULL
           AND NOT (ct.id = ANY($3::uuid[]))`
      : `SELECT ct.project_id AS "projectId", er.region, er.native_name AS "serviceName",
            ct.disconnected_at IS NOT NULL AS disconnected, true AS provisioned
         FROM external_resources er
         JOIN cloud_targets ct ON (er.organization_id, er.cloud_target_id) = (ct.organization_id, ct.id)
         WHERE er.organization_id = $1 AND er.id = $2 AND er.resource_type = 'service'
           AND NOT (ct.id = ANY($3::uuid[]))`,
    [organizationId, resourceId, [...hidden]],
  );
  return target;
}

export async function getServiceObservability(request: Request, origin: string, id: string, stream: string) {
  try {
    const actor = await authorizeRequest(request);
    if ((origin !== 'managed' && origin !== 'external') || !isUuid(id) || (stream !== 'logs' && stream !== 'metrics')) {
      return jsonNoStore({ error: 'Service observation endpoint not found.' }, { status: 404 });
    }
    const query = new URL(request.url).searchParams;
    const window = query.get('window') ?? '1h';
    if (stream === 'metrics' && !Object.hasOwn(SERVICE_OBSERVATION_WINDOWS, window)) {
      throw new InvalidObservationQuery('Choose a valid metric time window.');
    }
    const logQuery = stream === 'logs' ? parseLogQuery(query) : null;
    const target = await resolveServiceTarget(actor.organizationId, origin, id, actor.hiddenCloudTargetIds ?? []);
    if (!target) return jsonNoStore({ error: 'Service not found.' }, { status: 404 });
    if (!target.provisioned || target.disconnected) {
      return jsonNoStore({ error: target.disconnected ? 'Project is disconnected.' : 'Service has not been provisioned.' }, { status: 409 });
    }
    if (process.env.SOLDECK_USE_FAKE_CLOUD === 'true') {
      const endTime = new Date().toISOString();
      return logQuery ? jsonNoStore({ entries: [] }) : jsonNoStore({
        startTime: new Date(Date.parse(endTime) - SERVICE_OBSERVATION_WINDOWS[window as ServiceObservationWindow] * 60_000).toISOString(),
        endTime, requestStatus: 'no_data', latencyStatus: 'no_data', revisions: [],
      });
    }
    const adapter = new GcpServiceObservability();
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(20_000)]);
    const result = logQuery ? await adapter.readLogs(target, logQuery, signal)
      : await adapter.readMetrics(target, window as ServiceObservationWindow, signal);
    request.signal.throwIfAborted();
    return jsonNoStore(result);
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) return authResponse;
    if (request.signal.aborted) return jsonNoStore({ error: 'Service observation was cancelled.' }, { status: 499 });
    if (error instanceof InvalidObservationQuery) return jsonNoStore({ error: error.message }, { status: 400 });
    const refused = gcpRefusalResponse(error);
    if (refused) return refused;
    if (error instanceof GcpApiError && error.status === 400 && new URL(request.url).searchParams.has('pageToken')) {
      return jsonNoStore({ error: 'The log page expired. Refresh the current time window to start again.' }, { status: 400 });
    }
    if (error instanceof GcpCredentialsError) {
      return jsonNoStore({ error: error.message }, { status: 502 });
    }
    // Nearly always Google not answering: 502, logged with the request id like every unforeseen failure.
    return unexpectedErrorResponse(error, 'Could not read Service telemetry from GCP.', undefined, 502);
  }
}
