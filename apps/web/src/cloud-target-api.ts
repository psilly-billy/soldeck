import { CloudTargetConflict, CloudTargetNotFound, InvalidCloudTarget, parseCloudTarget, parseProjectRename } from '@soldeck/core';
import type { cloudTargets } from '@soldeck/db';
import type { ActorContext } from '../../../packages/core/src/actor';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { requestJson } from './json-body';
import {
  DISCONNECT_CONFIRMATION_CODE, InvalidDisconnectRequest, isDisconnectConfirmationRequired, parseDisconnectRequest,
} from '../../../packages/core/src/project-disconnect';

type CloudTargets = ReturnType<typeof cloudTargets>;
type GetCloudTargets = (actor: ActorContext) => Promise<CloudTargets>;

const answer = (run: () => Promise<Response>) => respond(run, {
  failure: 'Project request failed. Check the Soldeck configuration and try again.',
  errors: error => {
    if (error instanceof InvalidCloudTarget || error instanceof InvalidDisconnectRequest) {
      return jsonNoStore({ error: error.message }, { status: 400 });
    }
    if (isDisconnectConfirmationRequired(error)) {
      // What stays running and billed in Google Cloud; the page asks for the project ID and sends it back.
      return jsonNoStore({ error: error.message, code: DISCONNECT_CONFIRMATION_CODE, disconnect: error.preview }, { status: 409 });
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

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

/** The body of a disconnect: none, or `{ "confirmProjectId": "<project ID>" }` as JSON. */
async function disconnectBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.trim().length === 0) return undefined;
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new InvalidDisconnectRequest('Send the project ID to confirm as JSON.');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new InvalidDisconnectRequest('Send the project ID to confirm as a JSON object.');
  }
}

/**
 * POST (check the connection again) or DELETE (disconnect). The check takes no body and is
 * read-only: it asks Google what the signed-in account can do in the project and changes nothing.
 *
 * A disconnect changes nothing in Google Cloud either. While Soldeck still manages resources in
 * the project, or changes are running or waiting there, it answers 409
 * `disconnect_confirmation_required` with what stays running (and billed) unless the body names the
 * project: `{ "confirmProjectId": "<project ID>" }`. A project with nothing managed in it
 * disconnects with no body.
 */
export function changeCloudTarget(id: string, action: 'verify' | 'disconnect', request: Request, get: GetCloudTargets) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    if (action === 'verify' && (await request.text()).trim().length > 0) {
      throw new InvalidCloudTarget('This action does not accept a request body.');
    }
    const confirm = action === 'disconnect' ? parseDisconnectRequest(await disconnectBody(request)) : null;
    if (!UUID.test(id)) throw new CloudTargetNotFound('Project not found.');
    const service = await get(actor);
    if (action === 'verify') await service.verify(id);
    else await service.disconnect(id, { confirmProjectId: confirm?.confirmProjectId ?? null });
    return new Response(null, { status: action === 'verify' ? 202 : 204 });
  });
}

/** `GET /api/cloud-targets/{id}/disconnection`: what a disconnect leaves running in Google Cloud. Read-only. */
export function previewDisconnect(id: string, request: Request, get: GetCloudTargets) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    if (!UUID.test(id)) throw new CloudTargetNotFound('Project not found.');
    return jsonNoStore(await (await get(actor)).disconnectPreview(id));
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
