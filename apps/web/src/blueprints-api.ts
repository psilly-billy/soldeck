import type { ActorContext } from '../../../packages/core/src/actor';
import {
  BLUEPRINT_CATALOG, BlueprintError, parseBlueprintLaunchRequest, parseBlueprintPreviewRequest,
} from '../../../packages/core/src/blueprints';
import {
  EnvironmentLockedError, InvalidConfirmationError, InvalidManagedResource, ManagedResourceNotFound,
} from '../../../packages/core/src/managed-resources';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { requestJson } from './json-body';
import { getManagedResources } from './managed-resources-api';

type GetBlueprints = (actor: ActorContext) => Promise<
  Pick<Awaited<ReturnType<typeof getManagedResources>>, 'previewBlueprint' | 'launchBlueprint'>
>;
type GetBlueprintSetups = (actor: ActorContext) => Promise<
  Pick<Awaited<ReturnType<typeof getManagedResources>>, 'blueprintSetups' | 'retryBlueprintSetup'>
>;

async function withAuthCode(response: Response): Promise<Response> {
  if (response.status !== 401 && response.status !== 403 && response.status !== 503) return response;
  const body = await response.clone().json() as { error: string; code?: string };
  if (body.code) return response;
  const code = response.status === 401 ? 'unauthenticated' : response.status === 403 ? 'forbidden' : 'auth_unavailable';
  return jsonNoStore({ ...body, code }, { status: response.status, headers: response.headers });
}

const answer = async (run: () => unknown, status: number) => withAuthCode(await respond(run, {
  failure: 'Blueprint request failed. Try again.',
  code: 'internal_error',
  status,
  errors: error => {
    if (error instanceof BlueprintError) return jsonNoStore({ error: error.message, code: error.code }, { status: error.status });
    if (error instanceof ManagedResourceNotFound) return jsonNoStore({ error: error.message, code: 'environment_not_found' }, { status: 404 });
    if (error instanceof EnvironmentLockedError) return jsonNoStore({ error: error.message, code: 'environment_locked' }, { status: 409 });
    if (error instanceof InvalidManagedResource) return jsonNoStore({ error: error.message, code: 'invalid_resource' }, { status: 400 });
    if (error instanceof InvalidConfirmationError) {
      return jsonNoStore({ error: error.message, code: 'public_access_confirmation_required' }, { status: 400 });
    }
    return null;
  },
}));

async function jsonInput(request: Request): Promise<unknown> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new BlueprintError('unsupported_media_type', 'Send an application/json request body.', 415);
  }
  try {
    return await requestJson(request);
  } catch {
    throw new BlueprintError('invalid_json', 'Invalid JSON body.');
  }
}

export function listBlueprints(request: Request) {
  return answer(async () => {
    await authorizeRequest(request);
    return { blueprints: BLUEPRINT_CATALOG };
  }, 200);
}

export function previewBlueprint(environmentId: string, request: Request, get: GetBlueprints = getManagedResources) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    const input = parseBlueprintPreviewRequest(await jsonInput(request));
    return (await get(actor)).previewBlueprint(environmentId, input);
  }, 200);
}

export function launchBlueprint(environmentId: string, request: Request, get: GetBlueprints = getManagedResources) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    const input = parseBlueprintLaunchRequest(await jsonInput(request));
    return (await get(actor)).launchBlueprint(environmentId, input);
  }, 202);
}

/** `GET /api/environments/{id}/blueprints/setup`: where the database setup of each Blueprint launch stands. Reads only. */
export function getBlueprintSetups(environmentId: string, request: Request, get: GetBlueprintSetups = getManagedResources) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    return (await get(actor)).blueprintSetups(environmentId);
  }, 200);
}

/** `POST /api/environments/{id}/blueprints/setup` with `{ launchId }`: "Try setup again". */
export function retryBlueprintSetup(environmentId: string, request: Request, get: GetBlueprintSetups = getManagedResources) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    const input = await jsonInput(request);
    return (await get(actor)).retryBlueprintSetup(environmentId, input);
  }, 202);
}
