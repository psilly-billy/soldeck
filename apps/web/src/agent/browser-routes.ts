/**
 * The routes the person's own browser uses for agents: ordinary routes, behind the access-key
 * cookie and `apiRoute` like every other, never the agent address. An agent key gets nothing here.
 *
 *   GET    /api/agent-keys                              -> { keys: AgentKeySummary[] }
 *   POST   /api/agent-keys                              { name, projectId, mayReadVariableValues?, mayReadLogs? }
 *                                                       -> 201 { key, record }   (the key is shown this once)
 *   DELETE /api/agent-keys/{id}                         -> { ok: true }   (its waiting proposals are dismissed)
 *
 * Creating and revoking a key, and each proposal dismissed with it, write an Activity entry
 * (the key's name and project only, never the key).
 *   GET    /api/environments/{id}/agent-proposals       -> { proposals: ProposalCard[] }
 *   POST   /api/agent-proposals/{id}/dismiss            -> { ok: true }
 *   POST   /api/agent-proposals/{id}/used               { changeId } -> { ok: true }
 *
 * A key's project, an environment or a proposal in a project the signed-in account cannot reach is
 * answered like one that does not exist (project-scope.ts, and again here).
 */
import { AgentProposalError, dismissWaitingAgentProposalsForKey, getAgentProposal } from '@soldeck/db';
import { NotVisibleToAccountError, type ActorContext } from '../../../../packages/core/src/actor';
import { AgentKeyError, createAgentKey, listAgentKeys, revokeAgentKey } from '../../../../packages/core/src/agent-keys';
import { respond } from '../api-route';
import { authorizeRequest, jsonNoStore } from '../auth';
import { requestJson } from '../json-body';
import { isHiddenTarget, visibleTo } from '../project-scope';
import { getRuntime } from '../runtime';
import {
  dismissProposal, markProposalUsed, proposalCards, ProposalRefusal, recordAgentKeyActivity, recordProposalActivity,
} from './proposals';
import { UUID_PATTERN } from './read-views';

const answer = (run: () => Promise<unknown>, status = 200) => respond(run, {
  failure: 'Soldeck could not answer this request about agents. Try again.',
  status,
  errors: error => {
    if (error instanceof ProposalRefusal || error instanceof AgentProposalError) {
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

export function listKeys(request: Request) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    return { keys: visibleTo(actor, listAgentKeys(), key => key.projectId) };
  });
}

const KEY_FIELDS = new Set(['name', 'projectId', 'mayReadVariableValues', 'mayReadLogs']);

export function createKey(request: Request) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    const body = await jsonBody(request);
    const unknown = Object.keys(body).filter(name => !KEY_FIELDS.has(name));
    if (unknown.length) throw new BadRequest(`Unknown fields: ${unknown.join(', ')}.`);
    const { name, projectId, mayReadVariableValues = false, mayReadLogs = false } = body;
    if (typeof mayReadVariableValues !== 'boolean' || typeof mayReadLogs !== 'boolean') {
      throw new BadRequest('mayReadVariableValues and mayReadLogs must be true or false.');
    }
    if (typeof projectId !== 'string') throw new BadRequest('Choose one project for the agent.');
    await assertProjectVisible(actor, projectId);
    const made = createAgentKey({ name: name as string, projectId, mayReadVariableValues, mayReadLogs });
    await recordAgentKeyActivity((await getRuntime()).pool, actor.organizationId, projectId, actor.actor, 'agent_key_created', made.record.name);
    return made;
  }, 201);
}

export function revokeKey(id: string, request: Request) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    const key = listAgentKeys().find(entry => entry.id === id);
    if (!key || isHiddenTarget(actor, key.projectId)) throw notFound();
    // The key stops first; a proposal it left in the meantime is not shown either (`proposalCards` lists live keys only).
    revokeAgentKey(id);
    const { pool } = await getRuntime();
    await recordAgentKeyActivity(pool, actor.organizationId, key.projectId, actor.actor, 'agent_key_revoked', key.name);
    const dismissed = await dismissWaitingAgentProposalsForKey(pool, { organizationId: actor.organizationId, agentKeyId: id });
    for (const proposal of dismissed) {
      await recordProposalActivity(pool, actor.organizationId, proposal.environmentId, actor.actor, 'agent_proposal_dismissed',
        { proposalId: proposal.id, serviceName: proposal.serviceName, agentName: proposal.agentName, reason: 'The agent key was revoked.' });
    }
    return { ok: true };
  });
}

/** The ids of the keys that still exist. None when the key file cannot be read: then no key works either. */
function liveKeyIds(): Set<string> {
  try {
    return new Set(listAgentKeys().map(key => key.id));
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
    return { proposals: await proposalCards(pool, actor.organizationId, environmentId, liveKeyIds()) };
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
    if (Object.keys(body).some(name => name !== 'changeId')) throw new BadRequest('Send only changeId.');
    await visibleProposal(actor, id);
    await markProposalUsed((await getRuntime()).pool, actor.organizationId, id, body.changeId, actor.actor);
    return { ok: true };
  });
}
