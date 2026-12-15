import {
  ApplicationConflict, ApplicationNotFound, EnvironmentConflict, EnvironmentNotFound,
  InvalidApplication, InvalidEnvironment,
} from '@soldeck/core';
import type { applications } from '@soldeck/db';
import type { applicationDeletions } from '../../../packages/db/src/application-deletion';
import { ApplicationDeletionError } from '../../../packages/core/src/application-deletion';
import { TeardownInvalidStateError } from '../../../packages/core/src/audit-teardown';
import { EnvironmentLockedError } from '../../../packages/core/src/managed-resources';
import type { ActorContext } from '../../../packages/core/src/actor';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { requestJson } from './json-body';
import { getApplicationDeletionsRuntime, getApplicationsRuntime } from './runtime';
import { splitConfirmOverrides } from '../../../packages/core/src/overrides';

type Applications = ReturnType<typeof applications>;
type GetApplications = (actor: ActorContext) => Promise<Applications>;
type ApplicationDeletions = ReturnType<typeof applicationDeletions>;
type GetApplicationDeletions = (actor: ActorContext) => Promise<ApplicationDeletions>;

export function getApplications(actor: ActorContext) {
  return getApplicationsRuntime(actor);
}

export function getApplicationDeletions(actor: ActorContext) {
  return getApplicationDeletionsRuntime(actor);
}

/** The refusals of an Application deletion that carry their own status and `code`. */
function deletionErrorResponse(error: unknown): Response | null {
  if (error instanceof ApplicationDeletionError) {
    return jsonNoStore({ error: error.message, code: error.code }, { status: error.status });
  }
  // One operation at a time, and Google's own deletion protection: the teardown's hard refusals.
  if (error instanceof EnvironmentLockedError || error instanceof TeardownInvalidStateError) {
    return jsonNoStore({ error: error.message, code: 'deletion_blocked' }, { status: 409 });
  }
  return null;
}

function applicationError(error: unknown): Response | null {
  const deletionResponse = deletionErrorResponse(error);
  if (deletionResponse) return deletionResponse;
  if (error instanceof InvalidApplication || error instanceof InvalidEnvironment) {
    return jsonNoStore({ error: error.message }, { status: 400 });
  }
  if (error instanceof ApplicationNotFound || error instanceof EnvironmentNotFound) {
    return jsonNoStore({ error: error.message }, { status: 404 });
  }
  if (error instanceof ApplicationConflict || error instanceof EnvironmentConflict) {
    return jsonNoStore({ error: error.message }, { status: 409 });
  }
  return null;
}

const answer = (run: () => Promise<unknown>, status = 200) => respond(run, {
  failure: 'Environment request failed. Try again.',
  status,
  errors: applicationError,
});

function respondWrite(
  request: Request,
  run: (actor: ActorContext, input: unknown, confirmed: ReadonlySet<string>) => Promise<unknown>,
  status = 200,
) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return jsonNoStore({ error: 'Send an application/json request body.' }, { status: 415 });
    }
    const { body, confirmed } = splitConfirmOverrides<unknown>(await requestJson(request));
    return run(actor, body, confirmed);
  }, status);
}

export function listApplications(get: GetApplications = getApplications, request?: Request) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    return (await get(actor)).listApplications();
  });
}

export function createApplication(request: Request, get: GetApplications = getApplications) {
  return respondWrite(request, async (actor, input) => (await get(actor)).createApplication(input), 201);
}

export function viewApplication(id: string, get: GetApplications = getApplications, request?: Request) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    return (await get(actor)).getApplication(id);
  });
}

export function renameApplication(id: string, request: Request, get: GetApplications = getApplications) {
  return respondWrite(request, async (actor, input) => (await get(actor)).renameApplication(id, input));
}

/**
 * `GET /api/applications/{id}/deletion`: exactly what deleting the Application removes, grouped by
 * Environment and type, with what is kept, what blocks it and the warnings to confirm. Read-only.
 */
export function previewApplicationDeletion(id: string, get: GetApplicationDeletions = getApplicationDeletions, request?: Request) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    // `?view=status`: only the deletion in progress, for the page that marks the Application.
    if (request && new URL(request.url).searchParams.get('view') === 'status') return (await get(actor)).status(id);
    return (await get(actor)).preview(id);
  });
}

/**
 * `POST /api/applications/{id}/deletion` (and `DELETE /api/applications/{id}`) with
 * `{ applicationName, previewDigest, databaseBackup?, deleteBucketObjects?, confirmOverrides }`.
 * Tears down everything the Application has in Google Cloud, then removes Soldeck's records. A
 * bare request deletes nothing: it is answered 409 `confirmation_required` with every warning.
 */
export function requestApplicationDeletion(id: string, request: Request, get: GetApplicationDeletions = getApplicationDeletions) {
  return respondWrite(request, async (actor, input, confirmed) => (await get(actor)).request(id, input, confirmed), 202);
}

/** `POST /api/applications/{id}/deletion/retry`: continues a deletion that stopped, with what remains. */
export function retryApplicationDeletion(id: string, request: Request, get: GetApplicationDeletions = getApplicationDeletions) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    return (await get(actor)).retry(id);
  }, 202);
}

/** `POST /api/applications/{id}/deletion/cancel`: stops the remaining work. Records stay for what remains. */
export function cancelApplicationDeletion(id: string, request: Request, get: GetApplicationDeletions = getApplicationDeletions) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    return (await get(actor)).cancel(id);
  });
}

/** `GET /api/application-deletions/{id}`: the run and its per-resource progress. */
export function viewApplicationDeletion(id: string, get: GetApplicationDeletions = getApplicationDeletions, request?: Request) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    return (await get(actor)).get(id);
  });
}

export function listEnvironments(id: string, get: GetApplications = getApplications, request?: Request) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    return (await get(actor)).listEnvironments(id);
  });
}

export function createEnvironment(id: string, request: Request, get: GetApplications = getApplications) {
  return respondWrite(request, async (actor, input, confirmed) => (await get(actor)).createEnvironment(id, input, confirmed), 201);
}

export function viewEnvironment(id: string, get: GetApplications = getApplications, request?: Request) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    return (await get(actor)).getEnvironmentOverview(id);
  });
}

/**
 * `PATCH /api/environments/{id}/protection` with `{ protectionTier }`, `{ reviewChanges }` or both:
 * the Environment's change protection. Soldeck's records only.
 */
export function setProtectionTier(id: string, request: Request, get: GetApplications = getApplications) {
  return respondWrite(request, async (actor, input, confirmed) => {
    const body = (input ?? {}) as { protectionTier?: unknown; reviewChanges?: unknown };
    // Both fields are checked, and every "Are you sure?" asked, before either is saved.
    return (await get(actor)).setChangeProtection(id, { protectionTier: body.protectionTier, reviewChanges: body.reviewChanges }, confirmed);
  });
}

/** `PATCH /api/environments/{id}` with `{ name }`. */
export function renameEnvironment(id: string, request: Request, get: GetApplications = getApplications) {
  return respondWrite(request, async (actor, input) => (await get(actor)).renameEnvironment(id, input));
}

/** `DELETE /api/environments/{id}` with `{ confirmationText }`. */
export function deleteEnvironment(id: string, request: Request, get: GetApplications = getApplications) {
  return respondWrite(request, async (actor, input, confirmed) => {
    await (await get(actor)).deleteEnvironment(id, input, confirmed);
    return { deleted: true };
  });
}

/**
 * `POST /api/environments/{id}/forget`: forgets an environment that came from another
 * install's database. Database only; its cloud resources are left exactly as they are.
 */
export function forgetCopiedEnvironment(id: string, request: Request, get: GetApplications = getApplications) {
  return respondWrite(request, async (actor, input) => (await get(actor)).forgetCopiedEnvironment(id, input));
}

/** `GET /api/cloud-targets/{id}/environments`: every environment of the project, default first. */
export function listProjectEnvironments(cloudTargetId: string, get: GetApplications = getApplications, request?: Request) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    return { environments: await (await get(actor)).listProjectEnvironments(cloudTargetId) };
  });
}

/** `POST /api/cloud-targets/{id}/environments` with `{ name, protectionTier }`. */
export function createProjectEnvironment(cloudTargetId: string, request: Request, get: GetApplications = getApplications) {
  return respondWrite(request, async (actor, input, confirmed) => (await get(actor)).createProjectEnvironment(cloudTargetId, input, confirmed), 201);
}
