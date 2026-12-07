import type { ActorContext } from '../../../packages/core/src/actor';
import {
  ConfirmationRequiredError, EnvironmentLockedError, InvalidConfirmationError,
  InvalidManagedResource, ManagedResourceNotFound, StructuralRecoveryConflictError,
} from '../../../packages/core/src/managed-resources';
import { managedResources } from '../../../packages/db/src/managed-resources';
import { authErrorResponse, authorizeRequest, jsonNoStore } from './auth';
import { splitConfirmOverrides } from '../../../packages/core/src/overrides';
import { getRuntime } from './runtime';

type GetResources = (actor: ActorContext) => Promise<ReturnType<typeof managedResources>>;

export async function getManagedResources(actor: ActorContext) {
  const { pool, boss } = await getRuntime();
  return managedResources(pool, boss, actor);
}

async function respond(run: () => Promise<unknown>, status = 200) {
  try {
    return jsonNoStore(await run(), { status });
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) return authResponse;
    if (error instanceof SyntaxError) return jsonNoStore({ error: 'Invalid JSON body.' }, { status: 400 });
    if (error instanceof InvalidManagedResource || error instanceof InvalidConfirmationError ||
        error instanceof ConfirmationRequiredError) {
      return jsonNoStore({ error: error.message }, { status: 400 });
    }
    if (error instanceof ManagedResourceNotFound) return jsonNoStore({ error: error.message }, { status: 404 });
    if (error instanceof EnvironmentLockedError || error instanceof StructuralRecoveryConflictError) return jsonNoStore({ error: error.message }, { status: 409 });
    return jsonNoStore({ error: 'Managed Resource request failed. Try again.' }, { status: 500 });
  }
}

async function write(request: Request,
  run: (actor: ActorContext, input: unknown, confirmed: ReadonlySet<string>) => Promise<unknown>) {
  try {
    const actor = await authorizeRequest(request);
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return jsonNoStore({ error: 'Send an application/json request body.' }, { status: 415 });
    }
    const { body, confirmed } = splitConfirmOverrides<unknown>(await request.json());
    return jsonNoStore(await run(actor, body, confirmed), { status: 202 });
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) return authResponse;
    if (error instanceof SyntaxError) return jsonNoStore({ error: 'Invalid JSON body.' }, { status: 400 });
    if (error instanceof InvalidManagedResource || error instanceof InvalidConfirmationError ||
        error instanceof ConfirmationRequiredError) {
      return jsonNoStore({ error: error.message }, { status: 400 });
    }
    if (error instanceof ManagedResourceNotFound) return jsonNoStore({ error: error.message }, { status: 404 });
    if (error instanceof EnvironmentLockedError) return jsonNoStore({ error: error.message }, { status: 409 });
    return jsonNoStore({ error: 'Managed Resource request failed. Try again.' }, { status: 500 });
  }
}

export function listServices(environmentId: string, get: GetResources = getManagedResources, request?: Request) {
  return respond(async () => {
    const actor = await authorizeRequest(request);
    return (await (await get(actor)).listForEnvironment(environmentId))
      .filter(resource => resource.resourceType === 'service');
  });
}

export function upsertService(environmentId: string, request: Request, get: GetResources = getManagedResources) {
  return write(request, async (actor, input, confirmed) => (await get(actor)).upsertService(environmentId, input, confirmed));
}

export function listStructuralChanges(environmentId: string, get: GetResources = getManagedResources, request?: Request) {
  return respond(async () => {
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
  return respond(async () => {
    const actor = await authorizeRequest(request);
    const change = await (await get(actor)).getChange(changeId);
    if (change.environmentId !== environmentId) throw new ManagedResourceNotFound('Resource change not found.');
    return change;
  });
}

export function confirmStructuralChange(changeId: string, request: Request, get: GetResources = getManagedResources) {
  return write(request, async (actor, input, confirmed) => (await get(actor)).confirmChange(changeId,
    (input as { confirmationText?: unknown } | null)?.confirmationText, confirmed));
}

type GetRecoveryService = (actor: ActorContext) => Promise<Pick<Awaited<ReturnType<GetResources>>, 'reconcileChange'>>;

export function reconcileStructuralChange(changeId: string, request: Request, get: GetRecoveryService = getManagedResources) {
  return respond(async () => {
    const actor = await authorizeRequest(request);
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      throw new InvalidManagedResource('Send an application/json request body.');
    }
    const input: unknown = await request.json();
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new InvalidManagedResource('Send a JSON object for structural recovery.');
    }
    return (await get(actor)).reconcileChange(changeId, input);
  }, 202);
}
