import { CloudTargetNotFound } from '@soldeck/core';
import type { ActorContext } from '../../../packages/core/src/actor';
import {
  CloudAuditNotFound,
  TeardownInvalidStateError,
  TeardownNotFound,
  TeardownInvalidPlanConfirmationError,
  type TeardownRecoveryRequest,
} from '../../../packages/core/src/audit-teardown';
import {
  EnvironmentLockedError,
  InvalidConfirmationError,
  ManagedResourceNotFound,
} from '../../../packages/core/src/managed-resources';
import { cloudAuditsAndTeardown } from '../../../packages/db/src/audit-teardown';
import { splitConfirmOverrides } from '../../../packages/core/src/overrides';
import { authErrorResponse, authorizeRequest, jsonNoStore } from './auth';
import { getRuntime } from './runtime';

export type AuditTeardownService = ReturnType<typeof cloudAuditsAndTeardown>;
export type GetAuditTeardown = (actor: ActorContext) => Promise<AuditTeardownService>;

export async function getAuditTeardown(actor: ActorContext): Promise<AuditTeardownService> {
  const { pool, boss } = await getRuntime();
  return cloudAuditsAndTeardown(pool, boss, actor);
}

async function respond(run: () => Promise<unknown>, status = 200): Promise<Response> {
  try {
    return jsonNoStore(await run(), { status });
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) return authResponse;
    if (error instanceof UnsupportedTeardownBodyError) {
      return jsonNoStore({ error: 'Send an application/json request body.' }, { status: 415 });
    }
    if (error instanceof SyntaxError) {
      return jsonNoStore({ error: 'Invalid JSON body.' }, { status: 400 });
    }
    if (error instanceof TeardownInvalidPlanConfirmationError) {
      return jsonNoStore({ error: error.message }, { status: 409 });
    }
    if (error instanceof InvalidConfirmationError || error instanceof TeardownInvalidStateError) {
      return jsonNoStore({ error: error.message }, { status: 400 });
    }
    if (
      error instanceof CloudTargetNotFound ||
      error instanceof ManagedResourceNotFound ||
      error instanceof CloudAuditNotFound ||
      error instanceof TeardownNotFound
    ) {
      return jsonNoStore({ error: error.message }, { status: 404 });
    }
    if (error instanceof EnvironmentLockedError) {
      return jsonNoStore({ error: error.message }, { status: 409 });
    }
    return jsonNoStore({ error: 'Audit or teardown Operation failed. Try again.' }, { status: 500 });
  }
}

export function listCloudTargetAudits(
  cloudTargetId: string,
  get: GetAuditTeardown = getAuditTeardown,
  request?: Request,
): Promise<Response> {
  return respond(async () => {
    const actor = await authorizeRequest(request);
    return (await get(actor)).listCloudAudits(cloudTargetId);
  });
}

export function requestCloudTargetAudit(
  cloudTargetId: string,
  get: GetAuditTeardown = getAuditTeardown,
  request?: Request,
): Promise<Response> {
  return respond(async () => {
    const actor = await authorizeRequest(request);
    return (await get(actor)).requestCloudAudit(cloudTargetId);
  }, 202);
}

export function viewCloudTargetAudit(
  cloudTargetId: string,
  auditId: string,
  get: GetAuditTeardown = getAuditTeardown,
  request?: Request,
): Promise<Response> {
  return respond(async () => {
    const actor = await authorizeRequest(request);
    const report = await (await get(actor)).getCloudAudit(auditId);
    if (report.cloudTargetId !== cloudTargetId) {
      throw new CloudAuditNotFound('Project cost scan report not found.');
    }
    return report;
  });
}

export function listEnvironmentTeardowns(
  environmentId: string,
  get: GetAuditTeardown = getAuditTeardown,
  request?: Request,
): Promise<Response> {
  return respond(async () => {
    const actor = await authorizeRequest(request);
    return (await get(actor)).listTeardowns(environmentId);
  });
}

export function requestEnvironmentTeardown(
  environmentId: string,
  get: GetAuditTeardown = getAuditTeardown,
  request?: Request,
): Promise<Response> {
  return respond(async () => {
    const actor = await authorizeRequest(request);
    // An environment with databases needs `{ databaseBackup }`: what happens to their data.
    const raw: unknown = request && hasJsonBody(request) ? await request.json() : undefined;
    const { body: input, confirmed } = splitConfirmOverrides(raw);
    return (await get(actor)).requestTeardown(environmentId, input, confirmed);
  }, 202);
}

function hasJsonBody(request: Request) {
  return request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json';
}

export function confirmEnvironmentTeardown(
  teardownId: string,
  request: Request,
  get: GetAuditTeardown = getAuditTeardown,
): Promise<Response> {
  return respond(async () => {
    const actor = await authorizeRequest(request);
    if (!hasJsonBody(request)) throw new UnsupportedTeardownBodyError();
    const { body, confirmed } = splitConfirmOverrides((await request.json()) as { confirmationText?: unknown; planDigest?: unknown } | null);
    return (await get(actor)).confirmTeardown(teardownId, body?.confirmationText, body?.planDigest, confirmed);
  }, 202);
}

export function reconcileEnvironmentTeardown(
  teardownId: string,
  request: Request,
  get: GetAuditTeardown = getAuditTeardown,
): Promise<Response> {
  return respond(async () => {
    const actor = await authorizeRequest(request);
    if (!hasJsonBody(request)) throw new UnsupportedTeardownBodyError();
    const { body: input, confirmed } = splitConfirmOverrides((await request.json()) as TeardownRecoveryRequest);
    return (await get(actor)).reconcileEnvironmentTeardown(teardownId, { ...input, confirmOverrides: confirmed });
  }, 202);
}

class UnsupportedTeardownBodyError extends Error {}
