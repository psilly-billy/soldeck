import { CloudTargetConflict, CloudTargetNotFound, InvalidCloudTarget, parseCloudTarget, parseProjectRename } from '@soldeck/core';
import type { cloudTargets } from '@soldeck/db';
import type { ActorContext } from '../../../packages/core/src/actor';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { requestJson } from './json-body';

type CloudTargets = ReturnType<typeof cloudTargets>;
type GetCloudTargets = (actor: ActorContext) => Promise<CloudTargets>;

const answer = (run: () => Promise<Response>) => respond(run, {
  failure: 'Project request failed. Check the Soldeck configuration and try again.',
  errors: error => {
    if (error instanceof InvalidCloudTarget) {
      return jsonNoStore({ error: error.message }, { status: 400 });
    }
    if (error instanceof CloudTargetConflict) return jsonNoStore({ error: error.message }, { status: 409 });
    if (error instanceof CloudTargetNotFound) return jsonNoStore({ error: error.message }, { status: 404 });
    return null;
  },
});

export function listCloudTargets(get: GetCloudTargets, request?: Request) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    return jsonNoStore(await (await get(actor)).list());
  });
}

/**
 * POST /api/cloud-targets: Soldeck starts managing a GCP project. Nothing changes in Google Cloud:
 * the project is recorded in Soldeck, then a read-only check runs as the signed-in Google account.
 */
export function registerCloudTarget(
  request: Request,
  get: GetCloudTargets,
  env: NodeJS.ProcessEnv = process.env,
) {
  return answer(async () => {
    const actor = await authorizeRequest(request, env);
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return jsonNoStore({ error: 'Send JSON fields only. Service Account JSON key uploads are prohibited.' }, { status: 415 });
    }
    const input = parseCloudTarget(await requestJson(request));
    return jsonNoStore(await (await get(actor)).register(input), { status: 201 });
  });
}

/**
 * POST (check the connection again) or DELETE (disconnect). Neither takes a body. The check is
 * read-only: it asks Google what the signed-in account can do in the project and changes nothing.
 */
export function changeCloudTarget(id: string, action: 'verify' | 'disconnect', request: Request, get: GetCloudTargets) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    if ((await request.text()).trim().length > 0) {
      throw new InvalidCloudTarget('This action does not accept a request body.');
    }
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)) {
      throw new CloudTargetNotFound('Project not found.');
    }
    const service = await get(actor);
    if (action === 'verify') await service.verify(id);
    else await service.disconnect(id);
    return new Response(null, { status: action === 'verify' ? 202 : 204 });
  });
}

/**
 * PATCH /api/cloud-targets/{id} with `{"displayName": "..."}`: renames the project in Soldeck.
 * The name is stored by Soldeck and never sent to GCP.
 */
export function renameCloudTarget(id: string, request: Request, get: GetCloudTargets, env: NodeJS.ProcessEnv = process.env) {
  return answer(async () => {
    const actor = await authorizeRequest(request, env);
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)) {
      throw new CloudTargetNotFound('Project not found.');
    }
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return jsonNoStore({ error: 'Send the new name as JSON.' }, { status: 415 });
    }
    const { displayName } = parseProjectRename(await requestJson(request));
    return jsonNoStore(await (await get(actor)).rename(id, displayName));
  });
}

export function reconnectCloudTarget(
  id: string,
  request: Request,
  get: GetCloudTargets,
  env: NodeJS.ProcessEnv = process.env,
) {
  return answer(async () => {
    const actor = await authorizeRequest(request, env);
    if ((await request.text()).trim().length > 0) {
      throw new InvalidCloudTarget('This action does not accept a request body.');
    }
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)) {
      throw new CloudTargetNotFound('Project not found.');
    }
    const service = await get(actor);
    return jsonNoStore(await service.reconnect(id), { status: 200 });
  });
}
