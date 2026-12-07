import type { ActorContext } from '../../../packages/core/src/actor';
import {
  BLUEPRINT_CATALOG, BlueprintError, parseBlueprintLaunchRequest, parseBlueprintPreviewRequest,
} from '../../../packages/core/src/blueprints';
import {
  EnvironmentLockedError, InvalidConfirmationError, InvalidManagedResource, ManagedResourceNotFound,
} from '../../../packages/core/src/managed-resources';
import { authErrorResponse, authorizeRequest, jsonNoStore } from './auth';
import { getManagedResources } from './managed-resources-api';

type GetBlueprints = (actor: ActorContext) => Promise<
  Pick<Awaited<ReturnType<typeof getManagedResources>>, 'previewBlueprint' | 'launchBlueprint'>
>;

async function respond(run: () => unknown, status: number) {
  try {
    return jsonNoStore(await run(), { status });
  } catch (error) {
    const auth = authErrorResponse(error);
    if (auth) {
      // Something in a project the account cannot reach: the same answer on every route.
      if (auth.status === 404) return auth;
      const body = await auth.json();
      // Keep a specific code from the shared mapper (sign_in_required, confirmation_required, install_conflict).
      const code = body.code ?? (auth.status === 401 ? 'unauthenticated' : auth.status === 403 ? 'forbidden' : 'auth_unavailable');
      return jsonNoStore({ ...body, code }, { status: auth.status, headers: auth.headers });
    }
    if (error instanceof BlueprintError) return jsonNoStore({ error: error.message, code: error.code }, { status: error.status });
    if (error instanceof ManagedResourceNotFound) return jsonNoStore({ error: error.message, code: 'environment_not_found' }, { status: 404 });
    if (error instanceof EnvironmentLockedError) return jsonNoStore({ error: error.message, code: 'environment_locked' }, { status: 409 });
    if (error instanceof InvalidManagedResource) return jsonNoStore({ error: error.message, code: 'invalid_resource' }, { status: 400 });
    if (error instanceof InvalidConfirmationError) {
      return jsonNoStore({ error: error.message, code: 'public_access_confirmation_required' }, { status: 400 });
    }
    return jsonNoStore({ error: 'Blueprint request failed. Try again.', code: 'internal_error' }, { status: 500 });
  }
}

async function jsonInput(request: Request): Promise<unknown> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new BlueprintError('unsupported_media_type', 'Send an application/json request body.', 415);
  }
  try {
    return await request.json();
  } catch {
    throw new BlueprintError('invalid_json', 'Invalid JSON body.');
  }
}

export function listBlueprints(request: Request) {
  return respond(async () => {
    await authorizeRequest(request);
    return { blueprints: BLUEPRINT_CATALOG };
  }, 200);
}

export function previewBlueprint(environmentId: string, request: Request, get: GetBlueprints = getManagedResources) {
  return respond(async () => {
    const actor = await authorizeRequest(request);
    const input = parseBlueprintPreviewRequest(await jsonInput(request));
    return (await get(actor)).previewBlueprint(environmentId, input);
  }, 200);
}

export function launchBlueprint(environmentId: string, request: Request, get: GetBlueprints = getManagedResources) {
  return respond(async () => {
    const actor = await authorizeRequest(request);
    const input = parseBlueprintLaunchRequest(await jsonInput(request));
    return (await get(actor)).launchBlueprint(environmentId, input);
  }, 202);
}

