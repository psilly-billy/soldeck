/**
 * Proposals: what the agent leaves (`propose_service`), takes back (`withdraw_proposal`) and asks
 * about (`get_proposal`), and the card the person's own page shows for each (`proposalCards`).
 *
 * A proposal is inert. Leaving one writes the `agent_proposals` row and one Activity entry, and
 * nothing else: no resource settings, no change, no lock, no API, no question to Google (an image
 * is checked by its text only). "Use this proposal" is the person's own save through the service
 * form; `markProposalUsed` only records which change it became.
 */
import type { Pool, PoolClient } from 'pg';
import {
  AgentProposalError, createAgentProposal, dismissAgentProposal, getAgentProposalForKey, listWaitingAgentProposals,
  markAgentProposalUsed, withdrawAgentProposal, type AgentProposal,
} from '@soldeck/db';
import {
  checkProposal, checkServiceName, mergedSpec, proposalRows, proposedInToolTerms, readStoredProposal, specDigest,
  type ProposalRow, type StoredProposal,
} from './proposal-settings';
import { environmentOf, LIVE_RESOURCE, NO_ENVIRONMENT, projectOf, UUID_PATTERN, type ReadOutcome, type ReadScope } from './read-views';

type Spec = Record<string, unknown>;

/** What the person's page shows for one waiting proposal (`GET /api/environments/{id}/agent-proposals`). */
export interface ProposalCard {
  id: string;
  agentName: string;
  serviceName: string;
  createdAt: string;
  isNewService: boolean;
  /** The service changed, appeared or went since the proposal was left: it must not be used as it is. */
  stale: boolean;
  rows: ProposalRow[];
  /** The agent's own words, plain text, not checked by Soldeck. */
  note: string;
  /** What the service form needs to open filled in with this proposal. */
  formSettings: ProposalFormSettings;
}

/**
 * The service form, filled in: `spec` is the request body of `POST /api/environments/{id}/services`
 * as the form would send it (every stored setting of the service, with the proposal applied), and
 * the form reads it as `WorkspaceResource.managed.spec` (`initialValues`, resource-form-model.ts).
 * `resourceId` is the service to edit (null: a new service). `image` is a new service's first image
 * (the Deploy flow's image field), else null. `spec` is null only when the proposal is stale and the
 * service it was for is gone.
 */
export interface ProposalFormSettings {
  kind: 'service';
  isNewService: boolean;
  resourceId: string | null;
  serviceName: string;
  spec: Spec | null;
  image: string | null;
}

interface ServiceRow { id: string; spec: Spec; provisioned: boolean; appliedSpec: Spec | null }

type Queryable = Pool | PoolClient;

/** The service of that name Soldeck manages in the environment, or null. */
async function currentService(db: Queryable, organizationId: string, environmentId: string, name: string): Promise<ServiceRow | null> {
  const { rows: [row] } = await db.query<ServiceRow>(
    `SELECT mr.id::text, mr.spec, mr.applied_spec IS NOT NULL AS provisioned, mr.applied_spec AS "appliedSpec" FROM managed_resources mr
     WHERE mr.organization_id = $1 AND mr.environment_id = $2 AND mr.resource_type = 'service' AND mr.name = $3 AND ${LIVE_RESOURCE}`,
    [organizationId, environmentId, name],
  );
  return row ?? null;
}

/** An earlier change of the service did not finish: its stored settings are not what runs. */
function unfinished(service: ServiceRow): boolean {
  return service.provisioned && specDigest(service.spec) !== specDigest(service.appliedSpec);
}

/** Another resource of the environment lists this service name (its bindings or another service's callers). */
async function nameListed(db: Queryable, organizationId: string, environmentId: string, name: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `SELECT 1 FROM managed_resources mr WHERE mr.organization_id = $1 AND mr.environment_id = $2 AND mr.released_at IS NULL
       AND (mr.spec->'boundWorkloads' ? $3 OR mr.applied_spec->'boundWorkloads' ? $3
         OR mr.spec->'invokers' ? $3 OR mr.applied_spec->'invokers' ? $3)`,
    [organizationId, environmentId, name],
  );
  return Boolean(rowCount);
}

/** One Activity entry about a proposal, in its environment. */
export async function recordProposalActivity(db: Queryable, organizationId: string, environmentId: string, actor: string,
  action: 'agent_proposal_left' | 'agent_proposal_withdrawn' | 'agent_proposal_dismissed' | 'agent_proposal_used',
  details: Record<string, unknown>): Promise<void> {
  await db.query(
    `INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id, actor, action, outcome, details)
     SELECT e.organization_id, e.application_id, e.id, e.cloud_target_id, $3, $4, 'succeeded', $5::jsonb
     FROM environments e WHERE e.organization_id = $1 AND e.id = $2`,
    [organizationId, environmentId, actor, action, JSON.stringify(details)],
  );
}

/** One Activity entry about an agent key, in its project: its name only, never the key. Nothing when the project is gone. */
export async function recordAgentKeyActivity(db: Queryable, organizationId: string, projectId: string, actor: string,
  action: 'agent_key_created' | 'agent_key_revoked', agentName: string, setUpIn?: string): Promise<void> {
  await db.query(
    `INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
     SELECT ct.organization_id, ct.id, $3, $4, 'succeeded', $5::jsonb FROM cloud_targets ct WHERE ct.organization_id = $1 AND ct.id = $2`,
    [organizationId, projectId, actor, action, JSON.stringify(setUpIn ? { agentName, setUpIn } : { agentName })],
  );
}

export const agentActor = (name: string) => `agent ${name}`;

/** `propose_service`. */
export async function proposeService(scope: ReadScope, args: Record<string, unknown>): Promise<ReadOutcome> {
  const name = checkServiceName(args.serviceName);
  if ('refusal' in name) return name;
  const environment = await environmentOf(scope, args.environmentId);
  if (!environment) return { refusal: NO_ENVIRONMENT };
  if (environment.tier === 'protected') {
    return { refusal: 'This environment is Protected: agents may read it but not leave proposals. The person makes changes here themselves.' };
  }
  const project = await projectOf(scope);
  if (!project) return { refusal: NO_ENVIRONMENT };
  if (project.disconnected || project.deletedInGoogle) {
    return { refusal: 'The project is disconnected from Soldeck, so no proposal can be left for it.' };
  }
  const { organizationId, pool, key } = scope;
  const service = await currentService(pool, organizationId, environment.id, name.ok);
  if (service && !service.provisioned) {
    return { refusal: 'This service is not set up in Google Cloud yet. Wait until it is, then propose a change.' };
  }
  if (service && unfinished(service)) {
    return { refusal: 'An earlier change of this service did not finish, so its settings in Soldeck are not what runs. Wait until the person finishes or discards it, then propose a change.' };
  }
  // A name a database, bucket, secret or another service still lists would get that access at once.
  if (!service && await nameListed(pool, organizationId, environment.id, name.ok)) {
    return { refusal: 'Another resource in this environment still lists a service of this name. Choose another name.' };
  }
  const checked = checkProposal(args, service?.spec ?? null, project.googleProject);
  if ('refusal' in checked) return checked;
  const stored: StoredProposal = {
    version: 1, isNewService: !service, changes: checked.ok.changes, image: checked.ok.image,
    basis: { resourceId: service?.id ?? null, specDigest: service ? specDigest(service.spec) : null },
  };
  let proposal: AgentProposal;
  try {
    proposal = await createAgentProposal(pool, {
      organizationId, agentKeyId: key.id, agentName: key.name, cloudTargetId: key.projectId, environmentId: environment.id,
      serviceName: name.ok, settings: stored as unknown as Spec, note: checked.ok.note,
    });
  } catch (error) {
    if (error instanceof AgentProposalError) return { refusal: error.message };
    throw error;
  }
  await recordProposalActivity(pool, organizationId, environment.id, agentActor(key.name), 'agent_proposal_left',
    { proposalId: proposal.id, serviceName: name.ok, newService: !service });
  return {
    view: {
      proposalId: proposal.id, status: proposal.status, environment: environment.name, serviceName: name.ok, isNewService: !service,
      message: 'The proposal waits for the person in Soldeck. Nothing changed. Ask get_proposal later to see what became of it.',
    },
  };
}

function proposalIdOf(args: Record<string, unknown>): string | null {
  return typeof args.proposalId === 'string' && UUID_PATTERN.test(args.proposalId) ? args.proposalId : null;
}

const NO_PROPOSAL = 'There is no proposal with this id left by this key.';

/** `withdraw_proposal`. */
export async function withdrawProposal(scope: ReadScope, args: Record<string, unknown>): Promise<ReadOutcome> {
  const id = proposalIdOf(args);
  if (!id) return { refusal: NO_PROPOSAL };
  const withdrawn = await withdrawAgentProposal(scope.pool, { organizationId: scope.organizationId, id, agentKeyId: scope.key.id });
  if (!withdrawn) {
    const existing = await getAgentProposalForKey(scope.pool, { organizationId: scope.organizationId, id, agentKeyId: scope.key.id });
    return { refusal: existing ? `This proposal is no longer waiting: it was ${existing.status}.` : NO_PROPOSAL };
  }
  await recordProposalActivity(scope.pool, scope.organizationId, withdrawn.environmentId, agentActor(scope.key.name),
    'agent_proposal_withdrawn', { proposalId: id, serviceName: withdrawn.serviceName });
  return { view: { proposalId: id, status: withdrawn.status } };
}

/**
 * `get_proposal`: what this key proposed and what became of it. Never the service's current values,
 * never plan text, tokens or a change's error text (it can name paths, accounts and other projects).
 */
export async function getProposal(scope: ReadScope, args: Record<string, unknown>): Promise<ReadOutcome> {
  const id = proposalIdOf(args);
  if (!id) return { refusal: NO_PROPOSAL };
  const proposal = await getAgentProposalForKey(scope.pool, { organizationId: scope.organizationId, id, agentKeyId: scope.key.id });
  if (!proposal || proposal.cloudTargetId !== scope.key.projectId) return { refusal: NO_PROPOSAL };
  const stored = readStoredProposal(proposal.settings);
  let change: Record<string, unknown> | null = null;
  if (proposal.status === 'used') {
    const { rows: [row] } = proposal.changeId ? await scope.pool.query<{ status: string }>(
      `SELECT status FROM structural_changes WHERE organization_id = $1 AND environment_id = $2 AND id = $3`,
      [scope.organizationId, proposal.environmentId, proposal.changeId],
    ) : { rows: [] };
    change = row
      ? { status: row.status, ...(row.status === 'failed' ? { note: 'The change failed. The person can see why in Soldeck.' } : {}) }
      : { status: 'unknown', note: 'The change is no longer in Soldeck\'s records (for example, its environment was deleted).' };
  }
  return {
    view: {
      proposalId: proposal.id, status: proposal.status, environmentId: proposal.environmentId, serviceName: proposal.serviceName,
      isNewService: stored?.isNewService ?? null, createdAt: proposal.createdAt, decidedAt: proposal.decidedAt,
      proposed: stored ? proposedInToolTerms(stored) : {},
      ...(proposal.status === 'used' ? { change } : {}),
    },
  };
}

/** The card of one waiting proposal, against the service as it is now. */
export async function proposalCard(pool: Queryable, organizationId: string, proposal: AgentProposal): Promise<ProposalCard> {
  const stored = readStoredProposal(proposal.settings);
  const service = await currentService(pool, organizationId, proposal.environmentId, proposal.serviceName);
  const base = {
    id: proposal.id, agentName: proposal.agentName, serviceName: proposal.serviceName, createdAt: proposal.createdAt, note: proposal.note,
  };
  if (!stored) {
    return { ...base, isNewService: false, stale: true, rows: [],
      formSettings: { kind: 'service', isNewService: false, resourceId: null, serviceName: proposal.serviceName, spec: null, image: null } };
  }
  const { rows: [environment] } = await pool.query<{ tier: string }>(
    'SELECT protection_tier AS tier FROM environments WHERE organization_id = $1 AND id = $2', [organizationId, proposal.environmentId]);
  const stale = environment?.tier === 'protected' || (stored.isNewService
    ? service !== null || await nameListed(pool, organizationId, proposal.environmentId, proposal.serviceName)
    : !service || service.id !== stored.basis.resourceId || unfinished(service) || specDigest(service.spec) !== stored.basis.specDigest);
  const current = stored.isNewService ? null : service?.spec ?? null;
  const usable = stored.isNewService || current !== null;
  return {
    ...base, isNewService: stored.isNewService, stale,
    rows: usable ? proposalRows(stored, proposal.serviceName, current) : [],
    formSettings: {
      kind: 'service', isNewService: stored.isNewService, resourceId: stored.isNewService ? null : service?.id ?? null,
      serviceName: proposal.serviceName, spec: usable ? mergedSpec(proposal.serviceName, current, stored.changes) : null, image: stored.image,
    },
  };
}

/** The waiting proposals of an environment left by keys that still exist, newest first. */
export async function proposalCards(pool: Pool, organizationId: string, environmentId: string, liveKeyIds: ReadonlySet<string>): Promise<ProposalCard[]> {
  const proposals = (await listWaitingAgentProposals(pool, { organizationId, environmentId })).filter(proposal => liveKeyIds.has(proposal.agentKeyId));
  return Promise.all(proposals.map(proposal => proposalCard(pool, organizationId, proposal)));
}

export class ProposalRefusal extends Error {
  constructor(message: string, readonly status: 400 | 409) {
    super(message);
    this.name = 'ProposalRefusal';
  }
}

/** The person dismissed a waiting proposal. */
export async function dismissProposal(pool: Pool, organizationId: string, id: string, actor: string): Promise<void> {
  const dismissed = await dismissAgentProposal(pool, { organizationId, id });
  if (!dismissed) throw new ProposalRefusal('This proposal is no longer waiting.', 409);
  await recordProposalActivity(pool, organizationId, dismissed.environmentId, actor, 'agent_proposal_dismissed',
    { proposalId: id, serviceName: dismissed.serviceName, agentName: dismissed.agentName });
}

/**
 * The person's own save of a proposal succeeded and became `changeId`. The change must be a change
 * of the proposed service, in the proposal's environment, asked for after the proposal was left.
 */
export async function markProposalUsed(pool: Pool, organizationId: string, id: string, changeId: unknown, actor: string): Promise<void> {
  if (typeof changeId !== 'string' || !UUID_PATTERN.test(changeId)) throw new ProposalRefusal('Send the id of the change the proposal became.', 400);
  const { rows: [proposal] } = await pool.query<{ environmentId: string; serviceName: string; agentName: string; createdAt: Date }>(
    `SELECT environment_id::text AS "environmentId", service_name AS "serviceName", agent_name AS "agentName", created_at AS "createdAt"
     FROM agent_proposals WHERE organization_id = $1 AND id = $2`, [organizationId, id]);
  if (!proposal) throw new ProposalRefusal('This proposal is no longer waiting.', 409);
  const { rowCount } = await pool.query(
    `SELECT 1 FROM structural_changes c JOIN managed_resources mr ON (mr.organization_id, mr.id) = (c.organization_id, c.resource_id)
     WHERE c.organization_id = $1 AND c.id = $2 AND c.environment_id = $3 AND c.action = 'plan_apply'
       AND mr.resource_type = 'service' AND mr.name = $4 AND c.created_at >= $5`,
    [organizationId, changeId, proposal.environmentId, proposal.serviceName, proposal.createdAt]);
  if (!rowCount) throw new ProposalRefusal('That change is not a change of the proposed service made after the proposal.', 400);
  const used = await markAgentProposalUsed(pool, { organizationId, id, changeId });
  if (!used) throw new ProposalRefusal('This proposal is no longer waiting.', 409);
  await recordProposalActivity(pool, organizationId, used.environmentId, actor, 'agent_proposal_used',
    { proposalId: id, changeId, serviceName: used.serviceName, agentName: used.agentName });
}
