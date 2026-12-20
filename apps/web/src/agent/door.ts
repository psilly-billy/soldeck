/**
 * The agent address, `POST /api/agent/mcp` (app/api/agent/mcp/route.ts): where an AI agent on this
 * computer, holding an agent key (packages/core/src/agent-keys.ts), reads a reduced view of one
 * project over MCP.
 *
 * Three checks stand before this one, each asking the same function (`agentDoorRefusal`,
 * local-access.ts): the check in front of the server, for the literal address only; the proxy; and
 * `apiRoute`, because this route alone says `agentDoor: true`. This route asks once more and
 * takes the key's record from that answer, so nothing here runs without a valid key.
 */
import { DEFAULT_ORGANIZATION_ID } from '@soldeck/db';
import { agentDoorRefusal, agentKeyOfRequest, localRefusalResponse } from '../local-access';
import { claimOwnAgentKeys } from './browser-routes';
import { answerMcp } from './mcp';
import { agentServer, type AgentDeps } from './tools';

/** The rest of Soldeck as a call needs it: the database, the Google account, its reach, and Google's logs. */
export function soldeckAgentDeps(): AgentDeps {
  return {
    organizationId: DEFAULT_ORGANIZATION_ID,
    pool: async () => (await (await import('../runtime')).getRuntime()).pool,
    googleAccount: async () => (await import('../google-session')).requireGoogleAccount(),
    hiddenProjectIds: async account => {
      const reach = await (await import('../project-scope')).resolveHiddenProjects(DEFAULT_ORGANIZATION_ID, account);
      return reach?.hiddenCloudTargetIds ?? [];
    },
    readLogs: async (target, query, signal) => {
      // The fake cloud has no logs, as on the service page.
      if (process.env.SOLDECK_USE_FAKE_CLOUD === 'true') return { entries: [] };
      const { GcpServiceObservability } = await import('@soldeck/gcp/gcp-service-observability');
      return new GcpServiceObservability().readLogs(target, query, AbortSignal.any([signal, AbortSignal.timeout(20_000)]));
    },
  };
}

export async function answerAgentRequest(request: Request, deps: AgentDeps = soldeckAgentDeps()): Promise<Response> {
  const refusal = agentDoorRefusal(request);
  if (refusal) return localRefusalResponse(request, refusal);
  // A key from before installs were told apart is taken only once this install claimed it: one whose
  // project is in another install's database stays that install's (agent-keys.ts).
  // Not claimed (database or key file not readable): the key is not taken, as with no key.
  await claimOwnAgentKeys(deps.pool, deps.organizationId).catch(() => undefined);
  const key = agentKeyOfRequest(request);
  // agentDoorRefusal has just found it; read again to have the record, this install's own only.
  if (!key) return localRefusalResponse(request, { reason: 'agent_door', status: 401, code: 'agent_key_invalid', message: 'This agent key is not valid.' });
  return answerMcp(request, agentServer(key, deps));
}
