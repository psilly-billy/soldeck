import {
  ApplicationConflict, ApplicationNotFound, EnvironmentConflict, EnvironmentNotFound,
  InvalidApplication, InvalidEnvironment, parseProtectionTier,
} from '@soldeck/core';
import type { applications } from '@soldeck/db';
import type { applicationDeletions } from '../../../packages/db/src/application-deletion';
import { ApplicationDeletionError } from '../../../packages/core/src/application-deletion';
import { TeardownInvalidStateError } from '../../../packages/core/src/audit-teardown';
import { EnvironmentLockedError } from '../../../packages/core/src/managed-resources';
import type { ActorContext } from '../../../packages/core/src/actor';
import { authErrorResponse, authorizeRequest } from './auth';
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
    return Response.json({ error: error.message, code: error.code }, { status: error.status });
  }
  // One operation at a time, and Google's own deletion protection: the teardown's hard refusals.
  if (error instanceof EnvironmentLockedError || error instanceof TeardownInvalidStateError) {
    return Response.json({ error: error.message, code: 'deletion_blocked' }, { status: 409 });
  }
  return null;
}

async function respond(run: () => Promise<unknown>, status = 200) {
  try {
    return Response.json(await run(), { status });
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) return authResponse;
    if (error instanceof SyntaxError) return Response.json({ error: 'Invalid JSON body.' }, { status: 400 });
    const deletionResponse = deletionErrorResponse(error);
    if (deletionResponse) return deletionResponse;
    if (error instanceof InvalidApplication || error instanceof InvalidEnvironment) {
      return Response.json({ error: error.message }, { status: 400 });
    }
    if (error instanceof ApplicationNotFound || error instanceof EnvironmentNotFound) {
      return Response.json({ error: error.message }, { status: 404 });
    }
    if (error instanceof ApplicationConflict || error instanceof EnvironmentConflict) {
      return Response.json({ error: error.message }, { status: 409 });
    }
    return Response.json({ error: 'Environment request failed. Try again.' }, { status: 500 });
  }
}

async function respondWrite(
  request: Request,
  run: (actor: ActorContext, input: unknown, confirmed: ReadonlySet<string>) => Promise<unknown>,
  status = 200,
) {
  try {
    const actor = await authorizeRequest(request);
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return Response.json({ error: 'Send an application/json request body.' }, { status: 415 });
    }
    const { body, confirmed } = splitConfirmOverrides<unknown>(await request.json());
    return Response.json(await run(actor, body, confirmed), { status });
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) return authResponse;
    if (error instanceof SyntaxError) return Response.json({ error: 'Invalid JSON body.' }, { status: 400 });
    const deletionResponse = deletionErrorResponse(error);
    if (deletionResponse) return deletionResponse;
    if (error instanceof InvalidApplication || error instanceof InvalidEnvironment) {
      return Response.json({ error: error.message }, { status: 400 });
    }
    if (error instanceof ApplicationNotFound || error instanceof EnvironmentNotFound) {
      return Response.json({ error: error.message }, { status: 404 });
    }
    if (error instanceof ApplicationConflict || error instanceof EnvironmentConflict) {
      return Response.json({ error: error.message }, { status: 409 });
    }
    return Response.json({ error: 'Environment request failed. Try again.' }, { status: 500 });
  }
}

export function listApplications(get: GetApplications = getApplications, request?: Request) {
  return respond(async () => {
    const actor = await authorizeRequest(request);
    return (await get(actor)).listApplications();
  });
}

export function createApplication(request: Request, get: GetApplications = getApplications) {
  return respondWrite(request, async (actor, input) => (await get(actor)).createApplication(input), 201);
}

export function viewApplication(id: string, get: GetApplications = getApplications, request?: Request) {
  return respond(async () => {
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
  return respond(async () => {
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
  return respond(async () => {
    const actor = await authorizeRequest(request);
    return (await get(actor)).retry(id);
  }, 202);
}

/** `POST /api/applications/{id}/deletion/cancel`: stops the remaining work. Records stay for what remains. */
export function cancelApplicationDeletion(id: string, request: Request, get: GetApplicationDeletions = getApplicationDeletions) {
  return respond(async () => {
    const actor = await authorizeRequest(request);
    return (await get(actor)).cancel(id);
  });
}

/** `GET /api/application-deletions/{id}`: the run and its per-resource progress. */
export function viewApplicationDeletion(id: string, get: GetApplicationDeletions = getApplicationDeletions, request?: Request) {
  return respond(async () => {
    const actor = await authorizeRequest(request);
    return (await get(actor)).get(id);
  });
}

export function listEnvironments(id: string, get: GetApplications = getApplications, request?: Request) {
  return respond(async () => {
    const actor = await authorizeRequest(request);
    return (await get(actor)).listEnvironments(id);
  });
}

export function createEnvironment(id: string, request: Request, get: GetApplications = getApplications) {
  return respondWrite(request, async (actor, input) => (await get(actor)).createEnvironment(id, input), 201);
}

export function viewEnvironment(id: string, get: GetApplications = getApplications, request?: Request) {
  return respond(async () => {
    const actor = await authorizeRequest(request);
    return (await get(actor)).getEnvironmentOverview(id);
  });
}

export function setProtectionTier(id: string, request: Request, get: GetApplications = getApplications) {
  return respondWrite(request, async (actor, input, confirmed) => {
    const protectionTier = parseProtectionTier((input as { protectionTier?: unknown } | null)?.protectionTier);
    return (await get(actor)).setProtectionTier(id, protectionTier, confirmed);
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
  return respond(async () => {
    const actor = await authorizeRequest(request);
    return { environments: await (await get(actor)).listProjectEnvironments(cloudTargetId) };
  });
}

/** `POST /api/cloud-targets/{id}/environments` with `{ name, protectionTier }`. */
export function createProjectEnvironment(cloudTargetId: string, request: Request, get: GetApplications = getApplications) {
  return respondWrite(request, async (actor, input) => (await get(actor)).createProjectEnvironment(cloudTargetId, input), 201);
}
