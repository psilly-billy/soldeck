import { CloudTargetConflict, CloudTargetNotFound, InvalidCloudTarget, parseCloudTarget, parseProjectRename } from '@soldeck/core';
import { CloudTargetUnreachable, UnreachableProjectNotFound, UnreachableProjectReachableAgain, type cloudTargets } from '@soldeck/db';
import type { ActorContext } from '../../../packages/core/src/actor';
import type { ProjectReachProbe } from '../../../packages/db/src/project-reach';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { currentRequestContext, requestJson, runInRequestContext } from './json-body';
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
    if (error instanceof CloudTargetUnreachable) return jsonNoStore({ error: error.message, code: error.code }, { status: error.status });
    if (error instanceof UnreachableProjectReachableAgain) return jsonNoStore({ error: error.message, code: error.code }, { status: 409 });
    if (error instanceof UnreachableProjectNotFound) return jsonNoStore({ error: error.message, code: error.code }, { status: 404 });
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
 * The account check for the requests whose body names, on purpose, a project the signed-in account
 * may not reach: adding a project (Google is asked about it before anything is stored) and
 * disconnecting a project the account can no longer reach (named by the project ID the user typed).
 *
 * It is `authorizeRequest` with the body left out of the check of names (project-scope.ts): this
 * computer, not started by another page, the signed-in account, its hidden projects, and every id
 * in the path and the query are checked as for any request; the access key was checked by
 * `apiRoute`. The body is left out because the project ID in it is the subject of the request, and
 * the wide net would answer "Not found." for a stored project the account cannot reach while a
 * project ID Soldeck never stored gets the handler's own answer. The two handlers answer both
 * alike instead, and act on nothing they were not asked to: registering stores a project only once
 * Google showed it to this account, and the disconnect acts only on a project this account was
 * told it can no longer reach (docs/adr/0006).
 */
async function authorizeNamingUnreachableProject(request: Request, env: NodeJS.ProcessEnv) {
  const bodyless = new Request(request.url, { method: request.method, headers: request.headers });
  const kept = currentRequestContext();
  if (!kept) return authorizeRequest(bodyless, env);
  return runInRequestContext({ ...kept, body: new Uint8Array(), contentType: null }, () => authorizeRequest(bodyless, env));
}

/**
 * POST /api/cloud-targets: Soldeck starts managing a GCP project. Nothing changes in Google Cloud.
 * Google is asked first, as the signed-in account, whether it shows the project: a project it does
 * not show is refused with what to check (400 `project_not_reachable`; 503 when Google could not be
 * asked). The project is then stored with its read-only connection check queued and its default
 * environment created (packages/db `register`). `defaultRegion` is required: Soldeck never picks a
 * region for you.
 */
export function registerCloudTarget(
  request: Request,
  get: GetCloudTargets,
  probe: ProjectReachProbe,
  env: NodeJS.ProcessEnv = process.env,
) {
  return answer(async () => {
    const actor = await authorizeNamingUnreachableProject(request, env);
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return jsonNoStore({ error: 'Send JSON fields only. Service Account JSON key uploads are prohibited.' }, { status: 415 });
    }
    const input = parseCloudTarget(await requestJson(request));
    const target = await (await get(actor)).register(input, { reach: { probe, account: actor.googleEmail ?? actor.actor } });
    return jsonNoStore(target, { status: 201 });
  });
}

/**
 * `GET /api/cloud-targets/unreachable`: the stored projects the signed-in account can no longer
 * reach: `{ "count": n, "projectIds": [...], "neverReached": m }`. `projectIds` are the projects
 * this account could reach before (it saw them, so their IDs tell it nothing new); records no
 * account ever reached are only counted (`neverReached`).
 */
export function countUnreachableCloudTargets(request: Request, get: GetCloudTargets) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    return jsonNoStore(await (await get(actor)).unreachable());
  });
}

const UNREACHABLE_OUTCOME_MESSAGES = {
  disconnected: 'Disconnected. Soldeck no longer manages that project. Nothing changed in Google Cloud.',
  removed_from_your_list: 'Removed from your list. Another Google account that uses this Soldeck can still reach the project, so Soldeck keeps managing it for that account. Nothing changed in Google Cloud.',
} as const;

/**
 * `POST /api/cloud-targets/unreachable/disconnect` with `{ "projectId": "<project ID>" }`: ends a
 * project the signed-in account can no longer reach, named by the project ID the user typed.
 * Google is asked about that project again in this request, as this account, and only a "no"
 * given now goes on (503 `project_not_reachable` when Google could not be asked, 409
 * `project_reachable_again` when it shows the project again). 200 `{ outcome, message }`:
 * `disconnected` (no other account reaches it), or `removed_from_your_list` (another account's
 * last answer was "reachable": Soldeck keeps managing it for that account). 404
 * `unreachable_project_not_found` for a project ID that names none of them, whatever else it may
 * name. Nothing changes in Google Cloud.
 */
export function disconnectUnreachableCloudTarget(
  request: Request,
  get: GetCloudTargets,
  probe: ProjectReachProbe,
  env: NodeJS.ProcessEnv = process.env,
) {
  return answer(async () => {
    const actor = await authorizeNamingUnreachableProject(request, env);
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      throw new InvalidDisconnectRequest('Send the project ID to disconnect as JSON.');
    }
    const body = await requestJson(request);
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => key !== 'projectId')) {
      throw new InvalidDisconnectRequest('Send only the project ID to disconnect: { "projectId": "<project ID>" }.');
    }
    const outcome = await (await get(actor)).disconnectUnreachable((body as { projectId?: unknown }).projectId, { probe });
    return jsonNoStore({ outcome, message: UNREACHABLE_OUTCOME_MESSAGES[outcome] });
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
