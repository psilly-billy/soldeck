import type { ActorContext } from '../../../packages/core/src/actor';
import {
  AuditLogEntryNotFound,
  InvalidAuditLogFilter,
} from '../../../packages/core/src/audit-log';
import { auditLogExplorer } from '../../../packages/db/src/audit-log';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { activityLinkTargets, activityTargetKey, lookupMissingTargets } from './lib/activity';
import { getRuntime } from './runtime';

type AuditLogExplorer = ReturnType<typeof auditLogExplorer>;
type GetAuditLogExplorer = (actor: ActorContext) => Promise<AuditLogExplorer>;

export async function getAuditLogExplorer(actor: ActorContext): Promise<AuditLogExplorer> {
  const { pool } = await getRuntime();
  return auditLogExplorer(pool, actor.organizationId, actor.hiddenCloudTargetIds, actor.googleEmail ?? actor.actor);
}

const answer = (run: () => Promise<unknown>, status = 200): Promise<Response> => respond(run, {
  failure: 'Audit Log request failed. Try again.',
  status,
  errors: error => {
    if (error instanceof InvalidAuditLogFilter) return jsonNoStore({ error: error.message }, { status: 400 });
    if (error instanceof AuditLogEntryNotFound) return jsonNoStore({ error: error.message }, { status: 404 });
    return null;
  },
});

export function queryAuditLog(
  request: Request,
  get: GetAuditLogExplorer = getAuditLogExplorer,
): Promise<Response> {
  return answer(async () => {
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
  return answer(async () => {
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

export function rejectAuditLogMutation(request?: Request): Promise<Response> {
  return answer(async () => {
    await authorizeRequest(request);
    return jsonNoStore(
      { error: 'Audit Log is immutable and cannot be modified or deleted.' },
      {
        status: 405,
        headers: { Allow: 'GET' },
      },
    );
  });
}
