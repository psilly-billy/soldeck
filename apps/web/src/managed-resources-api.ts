import type { ActorContext } from '../../../packages/core/src/actor';
import {
  ConfirmationRequiredError, EnvironmentLockedError, InvalidConfirmationError,
  InvalidManagedResource, ManagedResourceNotFound, StalePreviewError, StructuralRecoveryConflictError, parseChangeApproval,
} from '../../../packages/core/src/managed-resources';
import { DeploymentConflict } from '../../../packages/core/src/deployments';
import { managedResources, UnchangedServiceSave } from '../../../packages/db/src/managed-resources';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { requestJson } from './json-body';
import { splitConfirmOverrides } from '../../../packages/core/src/overrides';
import { getBucketsPort, getImageResolver, getRuntime } from './runtime';

type GetResources = (actor: ActorContext) => Promise<ReturnType<typeof managedResources>>;

export async function getManagedResources(actor: ActorContext) {
  const { pool, boss } = await getRuntime();
  return managedResources(pool, boss, actor, { bucketsPort: getBucketsPort(), imageResolver: getImageResolver() });
}

const answer = (run: () => Promise<unknown>, status = 200) => respond(run, {
  failure: 'Managed Resource request failed. Try again.',
  status,
  errors: error => {
    if (error instanceof InvalidManagedResource || error instanceof InvalidConfirmationError ||
        error instanceof ConfirmationRequiredError) {
      return jsonNoStore({ error: error.message }, { status: 400 });
    }
    if (error instanceof ManagedResourceNotFound) return jsonNoStore({ error: error.message }, { status: 404 });
    if (error instanceof EnvironmentLockedError || error instanceof StructuralRecoveryConflictError ||
        error instanceof StalePreviewError || error instanceof DeploymentConflict) {
      return jsonNoStore({ error: error.message }, { status: 409 });
    }
    return null;
  },
});

function write(request: Request,
  run: (actor: ActorContext, input: unknown, confirmed: ReadonlySet<string>) => Promise<unknown>) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return jsonNoStore({ error: 'Send an application/json request body.' }, { status: 415 });
    }
    const { body, confirmed } = splitConfirmOverrides<unknown>(await requestJson(request));
    return run(actor, body, confirmed);
  }, 202);
}

export function listServices(environmentId: string, get: GetResources = getManagedResources, request?: Request) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    return (await (await get(actor)).listForEnvironment(environmentId))
      .filter(resource => resource.resourceType === 'service');
  });
}

export function upsertService(environmentId: string, request: Request, get: GetResources = getManagedResources) {
  return write(request, async (actor, input, confirmed) => {
    try {
      return await (await get(actor)).upsertService(environmentId, input, confirmed);
    } catch (error) {
      if (!(error instanceof UnchangedServiceSave)) throw error;
      return { resource: error.resource, change: null, unchanged: true };
    }
  });
}

export function listStructuralChanges(environmentId: string, get: GetResources = getManagedResources, request?: Request) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    return (await get(actor)).listChangesForEnvironment(environmentId);
  });
}

export function viewStructuralChange(
  environmentId: string,
  changeId: string,
  get: GetResources = getManagedResources,
  request?: Request,
) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    const change = await (await get(actor)).getChange(changeId);
    if (change.environmentId !== environmentId) throw new ManagedResourceNotFound('Resource change not found.');
    return change;
  });
}

/**
 * `POST /api/changes/{id}/confirm` with `{ step, previewToken, confirmationText? }`: approves the step
 * the page showed (`records_bucket` or `change`), named by the token that came with it.
 */
export function confirmStructuralChange(changeId: string, request: Request, get: GetResources = getManagedResources) {
  return write(request, async (actor, input, confirmed) => (await get(actor)).confirmChange(changeId,
    parseChangeApproval(input), confirmed));
}

/**
 * `POST /api/changes/{id}/discard` with `{ step, previewToken }`: discards a change that waits for
 * approval. Nothing reaches Google Cloud and the Environment is free again.
 */
export function discardStructuralChange(changeId: string, request: Request, get: GetResources = getManagedResources) {
  return write(request, async (actor, input) => (await get(actor)).discardChange(changeId, parseChangeApproval(input)));
}

type GetRecoveryService = (actor: ActorContext) => Promise<Pick<Awaited<ReturnType<GetResources>>, 'reconcileChange'>>;

export function reconcileStructuralChange(changeId: string, request: Request, get: GetRecoveryService = getManagedResources) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      throw new InvalidManagedResource('Send an application/json request body.');
    }
    const input: unknown = await requestJson(request);
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new InvalidManagedResource('Send a JSON object for structural recovery.');
    }
    return (await get(actor)).reconcileChange(changeId, input);
  }, 202);
}
