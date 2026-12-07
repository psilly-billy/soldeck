import type { ActorContext } from '../../../packages/core/src/actor';
import {
  AuditLogEntryNotFound,
  InvalidAuditLogFilter,
} from '../../../packages/core/src/audit-log';
import { auditLogExplorer } from '../../../packages/db/src/audit-log';
import { authErrorResponse, authorizeRequest } from './auth';
import { activityLinkTargets, activityTargetKey, lookupMissingTargets } from './lib/activity';
import { getRuntime } from './runtime';

type AuditLogExplorer = ReturnType<typeof auditLogExplorer>;
type GetAuditLogExplorer = (actor: ActorContext) => Promise<AuditLogExplorer>;

export async function getAuditLogExplorer(actor: ActorContext): Promise<AuditLogExplorer> {
  const { pool } = await getRuntime();
  return auditLogExplorer(pool, actor.organizationId, actor.hiddenCloudTargetIds);
}

async function respond(run: () => Promise<unknown>, status = 200): Promise<Response> {
  try {
    return Response.json(await run(), { status });
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) return authResponse;
    if (error instanceof InvalidAuditLogFilter) {
      return Response.json({ error: error.message }, { status: 400 });
    }
    if (error instanceof AuditLogEntryNotFound) {
      return Response.json({ error: error.message }, { status: 404 });
    }
    return Response.json({ error: 'Audit Log request failed. Try again.' }, { status: 500 });
  }
}

export function queryAuditLog(
  request: Request,
  get: GetAuditLogExplorer = getAuditLogExplorer,
): Promise<Response> {
  return respond(async () => {
    const actor = await authorizeRequest(request);
    const url = new URL(request.url);
    return (await get(actor)).query(url.searchParams);
  });
}

export function getAuditLogEntry(
  id: string,
  get: GetAuditLogExplorer = getAuditLogExplorer,
  request?: Request,
): Promise<Response> {
  return respond(async () => {
    const actor = await authorizeRequest(request);
    const explorer = await get(actor);
    const entry = await explorer.getAuditEntry(id);
    // Keys of the link targets that are gone, so the inspector shows them as plain text.
    const targets = activityLinkTargets([entry]);
    const missing = await lookupMissingTargets(explorer.findMissingLinkTargets, targets);
    const removedTargets = targets.map(activityTargetKey).filter(key => missing.has(key));
    return removedTargets.length ? { ...entry, removedTargets } : entry;
  });
}

export async function rejectAuditLogMutation(request?: Request): Promise<Response> {
  try {
    await authorizeRequest(request);
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) return authResponse;
  }
  return Response.json(
    { error: 'Audit Log is immutable and cannot be modified or deleted.' },
    {
      status: 405,
      headers: { Allow: 'GET' },
    },
  );
}
