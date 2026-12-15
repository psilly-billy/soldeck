import {
  CloudTargetNotFound,
  ExternalResourceDeleteError,
  ExternalResourceMutationForbidden,
  ExternalResourceNotFound,
  InvalidCloudTarget,
  isValidCloudRunRevisionName,
  type ObserveResourceOptions,
  type ExternalResourceDiscoveryPort,
  type StructuralMutationType,
} from '@soldeck/core';
import { FakeExternalResourceDiscoveryAdapter } from '@soldeck/core/fakes/external-resources';
import type { externalResources } from '@soldeck/db';
import type { ActorContext } from '../../../packages/core/src/actor';
import { BucketError } from '../../../packages/core/src/buckets';
import { DatabaseDeleteRequestError } from '../../../packages/core/src/database-deletion';
import { GcpExternalResourceDiscoveryAdapter } from '@soldeck/gcp/gcp-discovery-adapter';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { gcpRefusalResponse } from './gcp-refusal-response';
import { InvalidJsonBody } from './json-body';
import { summarizeArchitecture } from './lib/architecture-summary';
import { jsonWithEtag } from './conditional-json';
import {
  getExternalResourceDeletionRuntime, getExternalResourcesRuntime as getScopedExternalResourcesRuntime,
} from './runtime';

export type ExternalResourcesService = ReturnType<typeof externalResources>;
export type GetExternalResources = (actor: ActorContext) => Promise<ExternalResourcesService>;

const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function isValidUuid(value: string): boolean {
  return uuidPattern.test(value);
}

const answer = (run: () => Promise<Response>): Promise<Response> => respond(run, {
  failure: 'External Resource request failed. Try again.',
  errors: error => {
    if (error instanceof ExternalResourceMutationForbidden) {
      return jsonNoStore(
        {
          error: error.message,
          code: error.code,
          ownership: error.ownership,
          mutationType: error.mutationType,
        },
        { status: 403 },
      );
    }
    if (error instanceof CloudTargetNotFound || error instanceof ExternalResourceNotFound) {
      return jsonNoStore({ error: error.message }, { status: 404 });
    }
    if (error instanceof ExternalResourceDeleteError || error instanceof BucketError || error instanceof DatabaseDeleteRequestError) {
      return jsonNoStore({ error: error.message, code: error.code }, { status: error.status });
    }
    if (error instanceof InvalidCloudTarget) {
      return jsonNoStore({ error: error.message }, { status: 400 });
    }
    const refused = gcpRefusalResponse(error);
    if (refused) return refused;
    if (error instanceof Error && (error.name === 'GcpCredentialsError' || error.name === 'GcpApiError')) {
      return jsonNoStore({ error: error.message }, { status: 502 });
    }
    return null;
  },
});

export function triggerDiscovery(
  cloudTargetId: string,
  request: Request,
  get: GetExternalResources,
): Promise<Response> {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    if ((await request.text()).trim().length > 0) {
      throw new InvalidCloudTarget('Discovery trigger does not accept a request body.');
    }
    if (!isValidUuid(cloudTargetId)) {
      throw new CloudTargetNotFound('Project not found.');
    }
    const service = await get(actor);
    const result = await service.requestDiscovery(cloudTargetId);
    return jsonNoStore(result, { status: 202 });
  });
}

export function getDiscoveryStatus(
  cloudTargetId: string,
  discoveryId: string,
  request: Request,
  get: GetExternalResources,
): Promise<Response> {
  const notFound = () => jsonNoStore({ error: 'Discovery run not found.' }, { status: 404 });
  return respond(async () => {
    const actor = await authorizeRequest(request);
    if (!isValidUuid(cloudTargetId) || !isValidUuid(discoveryId)) return notFound();
    const service = await get(actor);
    return jsonNoStore(await service.readDiscoveryRun(cloudTargetId, discoveryId));
  }, {
    failure: 'Discovery status could not be loaded.',
    errors: error => error instanceof CloudTargetNotFound ? notFound() : null,
  });
}

export function listExternalResources(
  request: Request,
  get: GetExternalResources,
): Promise<Response> {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    const url = new URL(request.url, 'http://localhost');
    const cloudTargetId = url.searchParams.get('cloudTargetId');
    const service = await get(actor);

    if (cloudTargetId) {
      if (!isValidUuid(cloudTargetId)) {
        throw new CloudTargetNotFound('Project not found.');
      }
      const [resources, allTargets, architecture, inventoryCoverage] = await Promise.all([
        service.listForCloudTarget(cloudTargetId),
        service.listCloudTargets(),
        service.readArchitecture(cloudTargetId),
        service.readInventoryCoverage(cloudTargetId),
      ]);
      // The map itself is not sent with the list: it is most of the bytes (lib/architecture-summary.ts).
      // `inventoryCoverage`: what the last sync could not read, and why (an API that is off, a refusal…).
      return jsonWithEtag(request, {
        resources,
        inventoryCoverage,
        architectureSummary: summarizeArchitecture(architecture),
        cloudTargets: allTargets.filter(target => target.id === cloudTargetId),
      });
    }

    const [resources, cloudTargets] = await Promise.all([
      service.listAll(),
      service.listCloudTargets(),
    ]);
    return jsonWithEtag(request, { resources, cloudTargets, architectureSummary: null, inventoryCoverage: null });
  });
}

/**
 * `GET /api/cloud-targets/{id}/architecture`: the architecture map of one project (`{ architecture }`,
 * null before the first sync), for the views that draw it. Answers `304` to a poll that already holds it.
 */
export function readArchitecture(
  cloudTargetId: string,
  request: Request,
  get: GetExternalResources,
): Promise<Response> {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    if (!isValidUuid(cloudTargetId)) throw new CloudTargetNotFound('Project not found.');
    const architecture = await (await get(actor)).readArchitecture(cloudTargetId);
    return jsonWithEtag(request, { architecture });
  });
}

export function getExternalResource(
  resourceId: string,
  get: GetExternalResources,
  request?: Request,
): Promise<Response> {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    if (!isValidUuid(resourceId)) {
      throw new ExternalResourceNotFound('External Resource not found.');
    }
    const service = await get(actor);
    return jsonNoStore(await service.getById(resourceId));
  });
}

export function parseObserveResourceOptions(
  query: URLSearchParams,
): { options: ObserveResourceOptions | undefined } | { error: string } {
  const includeLogs = query.get('includeLogs');
  if (includeLogs !== null && includeLogs !== 'false' && includeLogs !== 'true') {
    return { error: 'includeLogs must be true or false.' };
  }
  const logRevisionName = query.get('logRevisionName');
  if (logRevisionName !== null && !isValidCloudRunRevisionName(logRevisionName)) {
    return { error: 'Invalid revision name filter.' };
  }

  const pageSize = query.get('revisionsPageSize');
  const revisionsPageSize = pageSize === null ? undefined : Number(pageSize);
  if (revisionsPageSize !== undefined
    && (!/^\d+$/.test(pageSize ?? '') || revisionsPageSize < 1 || revisionsPageSize > 50)) {
    return { error: 'Revision page size must be an integer between 1 and 50.' };
  }

  const revisionsPageToken = query.get('revisionsPageToken');
  if (revisionsPageToken === null && revisionsPageSize === undefined && logRevisionName === null && includeLogs === null) {
    return { options: undefined };
  }
  return {
    options: {
      revisionsPageToken: revisionsPageToken ?? undefined,
      revisionsPageSize,
      logRevisionName: logRevisionName ?? undefined,
      ...(includeLogs !== null && { includeLogs: includeLogs === 'true' }),
    },
  };
}

export function observeExternalResource(
  resourceId: string,
  get: GetExternalResources,
  discoveryPort: ExternalResourceDiscoveryPort,
  request?: Request,
): Promise<Response> {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    if (!isValidUuid(resourceId)) {
      throw new ExternalResourceNotFound('External Resource not found.');
    }
    const query = request ? new URL(request.url, 'http://localhost').searchParams : new URLSearchParams();
    const parsed = parseObserveResourceOptions(query);
    if ('error' in parsed) {
      return jsonNoStore({ error: parsed.error }, { status: 400 });
    }
    if (request?.signal.aborted) {
      return jsonNoStore({ error: 'Observation request was cancelled.' }, { status: 499 });
    }
    try {
      const service = await get(actor);
      const observation = await service.observe(resourceId, discoveryPort, parsed.options);
      request?.signal.throwIfAborted();
      return jsonNoStore(observation);
    } catch (error) {
      if (request?.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
        return jsonNoStore({ error: 'Observation request was cancelled.' }, { status: 499 });
      }
      throw error;
    }
  });
}

export function rejectExternalResourceMutation(
  resourceId: string,
  mutationType: StructuralMutationType,
  get: GetExternalResources,
  request?: Request,
): Promise<Response> {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    if (!isValidUuid(resourceId)) {
      throw new ExternalResourceNotFound('External Resource not found.');
    }
    const service = await get(actor);
    await service.attemptStructuralMutation(resourceId, mutationType);
    return jsonNoStore({ error: 'Soldeck does not change or delete a resource it does not manage.' }, { status: 403 });
  });
}

export type ExternalResourceDeletionService = Awaited<ReturnType<typeof getExternalResourceDeletionRuntime>>;
export type GetExternalResourceDeletion = (actor: ActorContext) => Promise<ExternalResourceDeletionService>;

/** GET: what deleting this resource will ask to confirm, and what Soldeck knows about it. Read-only. */
export function previewExternalResourceDelete(
  resourceId: string,
  request: Request,
  get: GetExternalResourceDeletion = getExternalResourceDeletionRuntime,
): Promise<Response> {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    if (!isValidUuid(resourceId)) throw new ExternalResourceNotFound('External Resource not found.');
    return jsonNoStore(await (await get(actor)).preview(resourceId));
  });
}

/**
 * POST (or DELETE on the resource): deletes a resource Soldeck did not create from Google Cloud.
 * Body: `{ nameConfirmation, backup?, deleteObjects?, confirmOverrides? }`. A request that has not
 * accepted every warning gets `409 confirmation_required` listing them; a wrong typed name gets 400.
 * Accepted: `202 { operation }`, the tracked deletion.
 */
export function deleteExternalResource(
  resourceId: string,
  request: Request,
  get: GetExternalResourceDeletion = getExternalResourceDeletionRuntime,
): Promise<Response> {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    if (!isValidUuid(resourceId)) throw new ExternalResourceNotFound('External Resource not found.');
    // A bare request (no body) is allowed: it is answered with the warnings.
    const text = await request.text();
    if (text.length > 64 * 1024) return jsonNoStore({ error: 'The request body is too large.' }, { status: 413 });
    let body: unknown;
    if (text.trim()) {
      try {
        body = JSON.parse(text);
      } catch {
        throw new InvalidJsonBody();
      }
    }
    return jsonNoStore(await (await get(actor)).request(resourceId, body), { status: 202 });
  });
}

const defaultDiscoveryPort: ExternalResourceDiscoveryPort =
  process.env.SOLDECK_USE_FAKE_CLOUD === 'true'
    ? new FakeExternalResourceDiscoveryAdapter()
    : new GcpExternalResourceDiscoveryAdapter();

export function getExternalDiscoveryPort(signal?: AbortSignal): ExternalResourceDiscoveryPort {
  if (!signal || defaultDiscoveryPort instanceof FakeExternalResourceDiscoveryAdapter) {
    return defaultDiscoveryPort;
  }
  return new GcpExternalResourceDiscoveryAdapter({
    fetchImpl: (input, init) => {
      signal.throwIfAborted();
      const combinedSignal = init?.signal ? AbortSignal.any([signal, init.signal]) : signal;
      return globalThis.fetch(input, { ...init, signal: combinedSignal });
    },
  });
}

export async function getExternalResourcesRuntime(actor: ActorContext) {
  const service = await getScopedExternalResourcesRuntime(actor);
  return { service, discoveryPort: defaultDiscoveryPort };
}

export async function getExternalResourcesService(actor: ActorContext): Promise<ExternalResourcesService> {
  return getScopedExternalResourcesRuntime(actor);
}
