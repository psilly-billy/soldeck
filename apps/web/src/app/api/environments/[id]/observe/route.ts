import { apiRoute, respond } from '../../../../../api-route';
import {
  gcpConsoleUrl,
  isUuid,
  type CloudTarget,
  type ExternalResource,
  type ExternalResourceType,
} from '@soldeck/core';
import { FakeExternalResourceDiscoveryAdapter } from '@soldeck/core/fakes/external-resources';
import { GcpExternalResourceDiscoveryAdapter } from '@soldeck/gcp/gcp-discovery-adapter';
import type { GcpFetch } from '@soldeck/gcp/gcp-token-provider';
import { authorizeRequest } from '../../../../../auth';
import { parseObserveResourceOptions } from '../../../../../external-resources-api';
import { gcpRefusalResponse } from '../../../../../gcp-refusal-response';
import { getRuntime } from '../../../../../runtime';
import { isHiddenFrom } from '../../../../../../../../packages/db/src/project-reach';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

type Context = { params: Promise<{ id: string }> };

interface ManagedResourceObserveRow {
  id: string;
  resourceType: ExternalResourceType;
  name: string;
  status: string;
  appliedSpec: Record<string, unknown> | null;
  consoleUrl: string | null;
  cloudTargetId: string;
  projectId: string;
  displayName: string;
  region: string;
  targetStatus: CloudTarget['status'];
  disconnectedAt: string | null;
}

function createAbortableFetch(signal: AbortSignal): GcpFetch {
  return (input, init) => {
    if (signal.aborted) {
      return Promise.reject(signal.reason ?? new DOMException('Request aborted', 'AbortError'));
    }
    const combinedSignal = init?.signal
      ? AbortSignal.any([signal, init.signal])
      : signal;
    return globalThis.fetch(input, { ...init, signal: combinedSignal });
  };
}

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  try {
    return await respond(async () => {
      const actor = await authorizeRequest(request);
      const { id: environmentId } = await params;
      const query = new URL(request.url, 'http://localhost').searchParams;
      const resourceId = query.get('resourceId') ?? '';

      if (!isUuid(environmentId) || !isUuid(resourceId)) {
        return Response.json(
          { error: 'Valid environment id and resourceId query parameter are required.' },
          { status: 400, headers: NO_STORE },
        );
      }

      const parsed = parseObserveResourceOptions(query);
      if ('error' in parsed) {
        return Response.json({ error: parsed.error }, { status: 400, headers: NO_STORE });
      }

      request.signal.addEventListener('abort', onAbort, { once: true });
      if (request.signal.aborted) controller.abort();

      const { pool } = await getRuntime();
      // A resource or Environment of a project the account cannot reach is not found (docs/adr/0006).
      const hidden = await isHiddenFrom(pool, actor, environmentId) || await isHiddenFrom(pool, actor, resourceId);
      const { rows: [row] } = await pool.query<ManagedResourceObserveRow>(
        `SELECT
          mr.id,
          mr.resource_type AS "resourceType",
          mr.name,
          mr.status,
          mr.applied_spec AS "appliedSpec",
          mr.console_url AS "consoleUrl",
          e.cloud_target_id AS "cloudTargetId",
          ct.project_id AS "projectId",
          ct.display_name AS "displayName",
          ct.default_region AS "region",
          ct.status AS "targetStatus",
          ct.disconnected_at::text AS "disconnectedAt"
        FROM managed_resources mr
        JOIN environments e
          ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
        JOIN cloud_targets ct
          ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
        WHERE mr.organization_id = $1
          AND mr.environment_id = $2
          AND mr.id = $3 AND mr.released_at IS NULL`,
        [actor.organizationId, environmentId, resourceId],
      );

      if (!row || hidden) {
        return Response.json({ error: 'Managed Resource not found.' }, { status: 404, headers: NO_STORE });
      }
      if (row.appliedSpec === null) {
        return Response.json(
          { error: 'This resource has not been provisioned in GCP yet.' },
          { status: 400, headers: NO_STORE },
        );
      }
      if (row.disconnectedAt !== null) {
        return Response.json(
          { error: 'The GCP project for this Environment is disconnected.' },
          { status: 400, headers: NO_STORE },
        );
      }

      const target: CloudTarget = {
        id: row.cloudTargetId,
        organizationId: actor.organizationId,
        projectId: row.projectId,
        displayName: row.displayName,
        defaultRegion: row.region,
        status: row.targetStatus,
        diagnostics: [],
      };

      const resource: ExternalResource = {
        id: row.id,
        organizationId: actor.organizationId,
        cloudTargetId: row.cloudTargetId,
        projectId: row.projectId,
        cloudTargetDisplayName: row.displayName,
        ownership: 'external',
        resourceType: row.resourceType,
        nativeName: row.name,
        region: row.region,
        status: row.status,
        metadata: {},
        consoleUrl:
          row.consoleUrl ||
          gcpConsoleUrl(row.projectId, row.region, row.resourceType, row.name),
        lastSyncedAt: new Date().toISOString(),
      };

      const adapter =
        process.env.SOLDECK_USE_FAKE_CLOUD === 'true'
          ? new FakeExternalResourceDiscoveryAdapter()
          : new GcpExternalResourceDiscoveryAdapter({ fetchImpl: createAbortableFetch(controller.signal) });

      const observation = await adapter.observeExternalResource(target, resource, parsed.options);
      controller.signal.throwIfAborted();
      return Response.json(
        {
          ...observation,
          ownership: 'managed',
        },
        { headers: NO_STORE },
      );
    }, {
      failure: 'Could not observe Managed Resource. Check GCP connectivity and try again.',
      errors: error => {
        if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
          return Response.json({ error: 'Observation request was cancelled.' }, { status: 499, headers: NO_STORE });
        }
        const refused = gcpRefusalResponse(error);
        if (refused) return refused;
        if (error instanceof Error && (error.name === 'GcpCredentialsError' || error.name === 'GcpApiError')) {
          return Response.json({ error: error.message }, { status: 502, headers: NO_STORE });
        }
        return null;
      },
    });
  } finally {
    request.signal.removeEventListener('abort', onAbort);
  }
});
