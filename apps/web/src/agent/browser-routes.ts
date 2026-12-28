/**
 * The routes the person's own browser uses for agents: ordinary routes, behind the access-key
 * cookie and `apiRoute` like every other, never the agent address. An agent key gets nothing here.
 *
 *   GET    /api/agent-keys                              -> { keys: AgentKeySummary[], tools: AgentToolStatus[] }
 *   POST   /api/agent-keys                              { name, projectId, mayReadVariableValues?, mayReadLogs?, tool? }
 *                                                       -> 201 { key, record }   (no tool: the key is shown this once)
 *                                                       -> 201 { record, setUpIn } (a tool: Soldeck registered the key
 *                                                          in it itself, and the key never leaves the server)
 *   DELETE /api/agent-keys/{id}                         -> { ok: true, setUpIn?, toolConnectionRemoved? }
 *                                                          (its waiting proposals are dismissed, and a registration
 *                                                          Soldeck made in a tool is removed, best effort)
 *
 * Creating and revoking a key, and each proposal dismissed with it, write an Activity entry
 * (the key's name and project, and the tool Soldeck set it up in; never the key).
 *   GET    /api/environments/{id}/agent-proposals       -> { proposals: ProposalCard[] }
 *                                                          (about a service of the environment)
 *   GET    /api/cloud-targets/{id}/agent-proposals      -> { proposals: ApiProposalCard[] }
 *                                                          (about the project: turning on an API)
 *   POST   /api/agent-proposals/{id}/dismiss            -> { ok: true }
 *   POST   /api/agent-proposals/{id}/used               { changeId } | { deploymentId } | { correlationId } -> { ok: true }
 *                                                          (the one field of the proposal's kind: the change, the
 *                                                          deployment or the "Enable API" request it became)
 *
 * A key's project, an environment or a proposal in a project the signed-in account cannot reach is
 * answered like one that does not exist (project-scope.ts, and again here).
 *
 * Only this install's keys (agent-keys.ts: the keys of its web port) are listed, revoked or count as
 * live; each of these routes first claims the keys from before installs were told apart whose
 * project is in this database (`claimOwnAgentKeys`).
 */
import type { Pool } from 'pg';
import { AgentProposalError, dismissWaitingAgentProposalsForKey, getAgentProposal } from '@soldeck/db';
import { NotVisibleToAccountError, type ActorContext } from '../../../../packages/core/src/actor';
import {
  AgentKeyError, claimAgentKeys, createAgentKey, listAgentKeys, recordAgentKeySetUp, revokeAgentKey, unclaimedAgentKeyProjects,
} from '../../../../packages/core/src/agent-keys';
import { AGENT_TOOL_LABELS, isAgentToolId, type AgentToolId } from '../../../../packages/core/src/agent-tools';
import { respond } from '../api-route';
import { authorizeRequest, jsonNoStore } from '../auth';
import { requestJson } from '../json-body';
import { ownOrigin, ownPort } from '../local-access';
import { agentToolStatuses, AgentToolSetupError, removeAgentTool, setUpAgentTool } from './agent-tool-setup';
import { isHiddenTarget, visibleTo } from '../project-scope';
import { getRuntime } from '../runtime';
import {
  apiProposalCards, dismissProposal, markProposalUsed, proposalCards, ProposalRefusal, recordAgentKeyActivity, recordProposalActivity,
} from './proposals';
import { UUID_PATTERN } from './read-views';

const answer = (run: () => Promise<unknown>, status = 200) => respond(run, {
  failure: 'Soldeck could not answer this request about agents. Try again.',
  status,
  errors: error => {
    if (error instanceof ProposalRefusal || error instanceof AgentProposalError || error instanceof AgentToolSetupError) {
      return jsonNoStore({ error: error.message }, { status: error.status });
    }
    // A refusal of what was sent, or a key file Soldeck could not read or write (a plain sentence either way).
    if (error instanceof AgentKeyError) return jsonNoStore({ error: error.message }, { status: error.cause ? 500 : 400 });
    return null;
  },
});

class BadRequest extends ProposalRefusal {
  constructor(message: string) {
    super(message, 400);
  }
}

async function jsonBody(request: Request): Promise<Record<string, unknown>> {
  if (request.headers.get('content-type')?.split(';')[0]!.trim().toLowerCase() !== 'application/json') {
    throw new BadRequest('Send an application/json request body.');
  }
  const body = await requestJson(request);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequest('Send a JSON object.');
  return body as Record<string, unknown>;
}

const notFound = () => new NotVisibleToAccountError();

/** A project Soldeck stores and the account reaches: else "Not found.", like any hidden or missing address. */
async function assertProjectVisible(actor: ActorContext, projectId: string): Promise<void> {
  if (!UUID_PATTERN.test(projectId) || isHiddenTarget(actor, projectId)) throw notFound();
  const { rowCount } = await (await getRuntime()).pool.query(
    'SELECT 1 FROM cloud_targets WHERE organization_id = $1 AND id = $2 AND disconnected_at IS NULL', [actor.organizationId, projectId]);
  if (!rowCount) throw notFound();
}

/**
 * This install claims the agent keys from before installs were told apart whose project is in its
 * own database (agent-keys.ts). Asks the database only when there is such a key.
 */
export async function claimOwnAgentKeys(pool: () => Promise<Pool>, organizationId: string): Promise<void> {
  const port = ownPort();
  if (port === null) return;
  const projects = unclaimedAgentKeyProjects().filter(id => UUID_PATTERN.test(id));
  if (!projects.length) return;
  const { rows } = await (await pool()).query<{ id: string }>(
    'SELECT id::text FROM cloud_targets WHERE organization_id = $1 AND id = ANY($2::uuid[])', [organizationId, projects]);
  if (rows.length) claimAgentKeys(port, new Set(rows.map(row => row.id)));
}

/** This install's keys, once it has claimed its keys from before. */
async function ownKeys(organizationId: string) {
  await claimOwnAgentKeys(async () => (await getRuntime()).pool, organizationId);
  return listAgentKeys(ownPort());
}

export function listKeys(request: Request) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    return { keys: visibleTo(actor, await ownKeys(actor.organizationId), key => key.projectId), tools: agentToolStatuses() };
  });
}

const KEY_FIELDS = new Set(['name', 'projectId', 'mayReadVariableValues', 'mayReadLogs', 'tool']);

/** The address the tool should call: the server's own, never one a request named. */
function ownAgentOrigin(): string {
  const origin = ownOrigin();
  return origin ? origin.replace('http://[::1]:', 'http://localhost:') : '';
}

/**
 * Registers the new key in `tool`. If that does not work, the key is revoked again, so nothing is
 * left half done, and the person reads one plain sentence.
 */
async function setUpOrRevoke(tool: AgentToolId, origin: string, made: { record: { id: string }; key: string }): Promise<void> {
  const undo = () => {
    try {
      revokeAgentKey(made.record.id, ownPort());
    } catch (error) {
      console.error(`Soldeck could not revoke the agent key it made for ${AGENT_TOOL_LABELS[tool]}: ${(error as Error).message}`);
    }
  };
  try {
    await setUpAgentTool(tool, origin, made.key);
  } catch (error) {
    undo();
    if (error instanceof AgentToolSetupError) throw error;
    console.error(`Soldeck could not set up ${AGENT_TOOL_LABELS[tool]}: ${(error as Error).message}`);
    throw new AgentToolSetupError(`Soldeck could not add the connection to ${AGENT_TOOL_LABELS[tool]}, so it removed the new key again. `
      + 'You can choose "Another tool" to set it up by hand.', { cause: error });
  }
  try {
    if (!recordAgentKeySetUp(made.record.id, tool, ownPort())) throw new Error('The key was revoked meanwhile.');
  } catch (error) {
    await removeAgentTool(tool);
    undo();
    console.error(`Soldeck could not note which tool the key was set up in: ${(error as Error).message}`);
    throw new AgentToolSetupError(`Soldeck could not save its agent keys, so it removed the connection from ${AGENT_TOOL_LABELS[tool]} `
      + 'and the new key again. Try again.', { cause: error });
  }
}

export function createKey(request: Request) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    const body = await jsonBody(request);
    const unknown = Object.keys(body).filter(name => !KEY_FIELDS.has(name));
    if (unknown.length) throw new BadRequest(`Unknown fields: ${unknown.join(', ')}.`);
    const { name, projectId, mayReadVariableValues = false, mayReadLogs = false, tool } = body;
    if (typeof mayReadVariableValues !== 'boolean' || typeof mayReadLogs !== 'boolean') {
      throw new BadRequest('mayReadVariableValues and mayReadLogs must be true or false.');
    }
    if (tool !== undefined && !isAgentToolId(tool)) throw new BadRequest('Choose one of the listed agent tools.');
    if (typeof projectId !== 'string') throw new BadRequest('Choose one project for the agent.');
    await assertProjectVisible(actor, projectId);
    if (tool && !agentToolStatuses().find(status => status.id === tool)?.found) {
      throw new BadRequest(`${AGENT_TOOL_LABELS[tool]} was not found on this computer. Choose another tool.`);
    }
    const origin = tool ? ownAgentOrigin() : '';
    if (tool && !origin) throw new BadRequest('Soldeck does not know its own address on this computer yet. Reload the page and try again.');
    const made = createAgentKey({ name: name as string, projectId, mayReadVariableValues, mayReadLogs }, ownPort());
    if (!tool) {
      await recordAgentKeyActivity((await getRuntime()).pool, actor.organizationId, projectId, actor.actor, 'agent_key_created', made.record.name);
      return made;
    }
    await setUpOrRevoke(tool, origin, made);
    await recordAgentKeyActivity((await getRuntime()).pool, actor.organizationId, projectId, actor.actor, 'agent_key_created', made.record.name,
      AGENT_TOOL_LABELS[tool]);
    // The key stays in the tool's own settings: it never reaches the browser.
    return { record: { ...made.record, setUpIn: tool }, setUpIn: tool };
  }, 201);
}

export function revokeKey(id: string, request: Request) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    const key = (await ownKeys(actor.organizationId)).find(entry => entry.id === id);
    if (!key || isHiddenTarget(actor, key.projectId)) throw notFound();
    // The key stops first; a proposal it left in the meantime is not shown either (`proposalCards` lists live keys only).
    revokeAgentKey(id, ownPort());
    // The registration Soldeck made in a tool goes too, best effort: the key is useless there now anyway.
    const toolConnectionRemoved = key.setUpIn ? await removeAgentTool(key.setUpIn) : undefined;
    const { pool } = await getRuntime();
    await recordAgentKeyActivity(pool, actor.organizationId, key.projectId, actor.actor, 'agent_key_revoked', key.name);
    const dismissed = await dismissWaitingAgentProposalsForKey(pool, { organizationId: actor.organizationId, agentKeyId: id });
    for (const proposal of dismissed) {
      await recordProposalActivity(pool, actor.organizationId, proposal, actor.actor, 'agent_proposal_dismissed', {
        proposalId: proposal.id, kind: proposal.kind, ...(proposal.kind === 'api' ? { apiName: proposal.serviceName } : { serviceName: proposal.serviceName }),
        agentName: proposal.agentName, reason: 'The agent key was revoked.',
      });
    }
    return key.setUpIn ? { ok: true, setUpIn: key.setUpIn, toolConnectionRemoved } : { ok: true };
  });
}

/** The ids of this install's keys that still exist. None when the key file cannot be read: then no key works either. */
async function liveKeyIds(organizationId: string): Promise<Set<string>> {
  try {
    return new Set((await ownKeys(organizationId)).map(key => key.id));
  } catch {
    return new Set();
  }
}

export function listProposals(environmentId: string, request: Request) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    const { pool } = await getRuntime();
    const { rows: [environment] } = UUID_PATTERN.test(environmentId) ? await pool.query<{ cloudTargetId: string }>(
      'SELECT cloud_target_id::text AS "cloudTargetId" FROM environments WHERE organization_id = $1 AND id = $2',
      [actor.organizationId, environmentId]) : { rows: [] };
    if (!environment || isHiddenTarget(actor, environment.cloudTargetId)) throw notFound();
    return { proposals: await proposalCards(pool, actor.organizationId, environmentId, await liveKeyIds(actor.organizationId)) };
  });
}

/** The waiting proposals about a project itself: today, to turn on one of its Google Cloud APIs. */
export function listProjectProposals(cloudTargetId: string, request: Request) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    const { pool } = await getRuntime();
    const { rowCount } = UUID_PATTERN.test(cloudTargetId) && !isHiddenTarget(actor, cloudTargetId) ? await pool.query(
      'SELECT 1 FROM cloud_targets WHERE organization_id = $1 AND id = $2', [actor.organizationId, cloudTargetId]) : { rowCount: 0 };
    if (!rowCount) throw notFound();
    return { proposals: await apiProposalCards(pool, actor.organizationId, cloudTargetId, await liveKeyIds(actor.organizationId)) };
  });
}

/** The proposal, when it exists and the account reaches its project. */
async function visibleProposal(actor: ActorContext, id: string) {
  const proposal = await getAgentProposal((await getRuntime()).pool, { organizationId: actor.organizationId, id });
  if (!proposal || isHiddenTarget(actor, proposal.cloudTargetId)) throw notFound();
  return proposal;
}

export function dismiss(id: string, request: Request) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    await visibleProposal(actor, id);
    await dismissProposal((await getRuntime()).pool, actor.organizationId, id, actor.actor);
    return { ok: true };
  });
}

export function markUsed(id: string, request: Request) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    const body = await jsonBody(request);
    await visibleProposal(actor, id);
    // Which field names what the proposal became depends on its kind, so the body is checked against the proposal.
    await markProposalUsed((await getRuntime()).pool, actor.organizationId, id, body, actor.actor);
    return { ok: true };
  });
}
