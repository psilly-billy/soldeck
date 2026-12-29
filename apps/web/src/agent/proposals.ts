/**
 * Proposals: what the agent leaves (`propose_service`, `propose_image`, `propose_service_deletion`,
 * `propose_api`), takes back (`withdraw_proposal`) and asks about (`get_proposal`), and the card the
 * person's own page shows for each (`proposalCards` on an environment page, `apiProposalCards` on
 * the project's APIs).
 *
 * A proposal is inert, whatever its kind. Leaving one writes the `agent_proposals` row and one
 * Activity entry, and nothing else: no resource settings, no change, no deployment, no lock, no
 * API turned on, no question to Google (an image and an API name are checked by their text only).
 * "Use this proposal" opens the form or dialog the person would have used anyway, filled in: the
 * service form, the image deploy form, the delete dialog or the "Enable API" dialog. The save, the
 * deploy, the delete and the enable are the person's own, with every check they always have;
 * `markProposalUsed` only records what the proposal became.
 */
import type { Pool, PoolClient } from 'pg';
import {
  AgentProposalError, createAgentProposal, dismissAgentProposal, getAgentProposalForKey, listWaitingAgentProposals,
  listWaitingProjectAgentProposals, markAgentProposalUsed, withdrawAgentProposal, type AgentProposal, type AgentProposalKind,
} from '@soldeck/db';
import {
  API_PROPOSAL_FIELDS, apiProposalRows, checkApiName, checkImage, checkNote, checkProposal, checkServiceName, DELETE_PROPOSAL_FIELDS,
  deleteProposalRows, IMAGE_PROPOSAL_FIELDS, imageProposalRows, mergedSpec, proposalRows, proposedInToolTerms, readStoredDeleteProposal,
  readStoredImageProposal, readStoredProposal, specDigest, unknownFieldRefusal,
  type ProposalRow, type StoredDeleteProposal, type StoredImageProposal, type StoredProposal,
} from './proposal-settings';
import { environmentOf, LIVE_RESOURCE, NO_ENVIRONMENT, projectOf, UUID_PATTERN, type ReadOutcome, type ReadScope } from './read-views';

type Spec = Record<string, unknown>;

/** What the person's page shows for one waiting proposal (`GET /api/environments/{id}/agent-proposals`). */
export interface ProposalCard {
  id: string;
  /** `service`: settings of a service. `image`: a new image for an existing service. `delete`: deleting a service. */
  kind: Exclude<AgentProposalKind, 'api'>;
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
 * `resourceId` is the service to edit, deploy to or delete (null: a new service). `image` is a new
 * service's first image or an `image` proposal's image (the Deploy flow's image field), else null.
 * `spec` is null only when the proposal is stale and the service it was for is gone; an `image` or
 * `delete` proposal changes no setting, so its `spec` is the service's own.
 */
export interface ProposalFormSettings {
  kind: 'service';
  isNewService: boolean;
  resourceId: string | null;
  serviceName: string;
  spec: Spec | null;
  image: string | null;
}

/**
 * What the project's APIs page shows for one waiting `api` proposal
 * (`GET /api/cloud-targets/{id}/agent-proposals`). Whether the API is on already is for the page to
 * say: it has Google's list, and a card never asks Google.
 */
export interface ApiProposalCard {
  id: string;
  kind: 'api';
  agentName: string;
  apiName: string;
  createdAt: string;
  rows: ProposalRow[];
  /** The agent's own words, plain text, not checked by Soldeck. */
  note: string;
}

interface ServiceRow { id: string; spec: Spec; provisioned: boolean; appliedSpec: Spec | null; adopted: boolean }

type Queryable = Pool | PoolClient;

/** The service of that name Soldeck manages in the environment, or null. */
async function currentService(db: Queryable, organizationId: string, environmentId: string, name: string): Promise<ServiceRow | null> {
  const { rows: [row] } = await db.query<ServiceRow>(
    `SELECT mr.id::text, mr.spec, mr.applied_spec IS NOT NULL AS provisioned, mr.applied_spec AS "appliedSpec",
        mr.adoption IS NOT NULL AS adopted FROM managed_resources mr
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
         OR mr.spec->'invokers' ? $3 OR mr.applied_spec->'invokers' ? $3
         OR mr.spec->'publishers' ? $3 OR mr.applied_spec->'publishers' ? $3
         OR mr.spec->'pullers' ? $3 OR mr.applied_spec->'pullers' ? $3
         OR mr.spec->'push' @> jsonb_build_array(jsonb_build_object('service', $3::text))
         OR mr.applied_spec->'push' @> jsonb_build_array(jsonb_build_object('service', $3::text)))`,
    [organizationId, environmentId, name],
  );
  return Boolean(rowCount);
}

/** Where a proposal belongs: its environment, or for an `api` proposal its project alone. */
type ProposalPlace = Pick<AgentProposal, 'environmentId' | 'cloudTargetId'>;

/** What Activity says a proposal is about: its kind, and the service or the API. */
function subjectOf(proposal: Pick<AgentProposal, 'kind' | 'serviceName'>): Record<string, unknown> {
  return proposal.kind === 'api' ? { kind: 'api', apiName: proposal.serviceName } : { kind: proposal.kind, serviceName: proposal.serviceName };
}

/** One Activity entry about a proposal, in its environment (an `api` proposal: in its project). */
export async function recordProposalActivity(db: Queryable, organizationId: string, place: ProposalPlace, actor: string,
  action: 'agent_proposal_left' | 'agent_proposal_withdrawn' | 'agent_proposal_dismissed' | 'agent_proposal_used',
  details: Record<string, unknown>): Promise<void> {
  if (place.environmentId === null) {
    await db.query(
      `INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
       SELECT ct.organization_id, ct.id, $3, $4, 'succeeded', $5::jsonb FROM cloud_targets ct WHERE ct.organization_id = $1 AND ct.id = $2`,
      [organizationId, place.cloudTargetId, actor, action, JSON.stringify(details)],
    );
    return;
  }
  await db.query(
    `INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id, actor, action, outcome, details)
     SELECT e.organization_id, e.application_id, e.id, e.cloud_target_id, $3, $4, 'succeeded', $5::jsonb
     FROM environments e WHERE e.organization_id = $1 AND e.id = $2`,
    [organizationId, place.environmentId, actor, action, JSON.stringify(details)],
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

const PROTECTED = 'This environment is Protected: agents may read it but not leave proposals. The person makes changes here themselves.';
const DISCONNECTED = 'The project is disconnected from Soldeck, so no proposal can be left for it.';
const LEFT = 'The proposal waits for the person in Soldeck. Nothing changed. Ask get_proposal later to see what became of it.';
const NO_SERVICE = 'There is no service with this name in that environment.';

interface ServicePlace { name: string; environment: { id: string; name: string }; googleProject: string }

/** The service name, environment and project of a tool call about a service, or a refusal. */
async function servicePlace(scope: ReadScope, args: Record<string, unknown>): Promise<{ ok: ServicePlace } | { refusal: string }> {
  const name = checkServiceName(args.serviceName);
  if ('refusal' in name) return name;
  const environment = await environmentOf(scope, args.environmentId);
  if (!environment) return { refusal: NO_ENVIRONMENT };
  if (environment.tier === 'protected') return { refusal: PROTECTED };
  const project = await projectOf(scope);
  if (!project) return { refusal: NO_ENVIRONMENT };
  if (project.disconnected || project.deletedInGoogle) return { refusal: DISCONNECTED };
  return { ok: { name: name.ok, environment, googleProject: project.googleProject } };
}

/** Stores the proposal and its Activity entry. A limit reached is a refusal, in the limit's own words. */
async function leave(scope: ReadScope, input: { kind: AgentProposalKind; environmentId: string | null; serviceName: string; settings: Spec; note: string },
  details: Record<string, unknown> = {}): Promise<{ ok: AgentProposal } | { refusal: string }> {
  const { organizationId, pool, key } = scope;
  let proposal: AgentProposal;
  try {
    proposal = await createAgentProposal(pool, { organizationId, agentKeyId: key.id, agentName: key.name, cloudTargetId: key.projectId, ...input });
  } catch (error) {
    if (error instanceof AgentProposalError) return { refusal: error.message };
    throw error;
  }
  await recordProposalActivity(pool, organizationId, proposal, agentActor(key.name), 'agent_proposal_left',
    { proposalId: proposal.id, ...subjectOf(proposal), ...details });
  return { ok: proposal };
}

/** `propose_service`. */
export async function proposeService(scope: ReadScope, args: Record<string, unknown>): Promise<ReadOutcome> {
  const place = await servicePlace(scope, args);
  if ('refusal' in place) return place;
  const { name, environment, googleProject } = place.ok;
  const { organizationId, pool } = scope;
  const service = await currentService(pool, organizationId, environment.id, name);
  if (service && !service.provisioned) {
    return { refusal: 'This service is not set up in Google Cloud yet. Wait until it is, then propose a change.' };
  }
  if (service && unfinished(service)) {
    return { refusal: 'An earlier change of this service did not finish, so its settings in Soldeck are not what runs. Wait until the person finishes or discards it, then propose a change.' };
  }
  // A name a database, bucket, secret, topic or another service still lists would get that access at once.
  if (!service && await nameListed(pool, organizationId, environment.id, name)) {
    return { refusal: 'Another resource in this environment still lists a service of this name. Choose another name.' };
  }
  const checked = checkProposal(args, service?.spec ?? null, googleProject);
  if ('refusal' in checked) return checked;
  const stored: StoredProposal = {
    version: 1, isNewService: !service, changes: checked.ok.changes, image: checked.ok.image,
    basis: { resourceId: service?.id ?? null, specDigest: service ? specDigest(service.spec) : null },
  };
  const left = await leave(scope, { kind: 'service', environmentId: environment.id, serviceName: name, settings: stored as unknown as Spec, note: checked.ok.note },
    { newService: !service });
  if ('refusal' in left) return left;
  return {
    view: {
      proposalId: left.ok.id, status: left.ok.status, kind: 'service', environment: environment.name, serviceName: name, isNewService: !service,
      message: LEFT,
    },
  };
}

/**
 * The service a `propose_image` or `propose_service_deletion` call names: one Soldeck created and
 * set up in Google Cloud. `cannot` ends the refusal for a service Soldeck adopted instead.
 */
async function serviceToActOn(scope: ReadScope, place: ServicePlace, cannot: string): Promise<{ ok: ServiceRow } | { refusal: string }> {
  const service = await currentService(scope.pool, scope.organizationId, place.environment.id, place.name);
  if (!service) return { refusal: NO_SERVICE };
  if (!service.provisioned) return { refusal: 'This service is not set up in Google Cloud yet. Wait until it is, then propose again.' };
  if (service.adopted) return { refusal: `This service was adopted into Soldeck, and Soldeck ${cannot} an adopted service. The person does that in Google Cloud.` };
  return { ok: service };
}

/** `propose_image`: a new image for an existing service. A deploy the person starts, in the usual deploy form. */
export async function proposeImage(scope: ReadScope, args: Record<string, unknown>): Promise<ReadOutcome> {
  const unknown = unknownFieldRefusal(args, IMAGE_PROPOSAL_FIELDS);
  if (unknown) return { refusal: unknown };
  const place = await servicePlace(scope, args);
  if ('refusal' in place) return place;
  const service = await serviceToActOn(scope, place.ok, 'does not deploy to');
  if ('refusal' in service) {
    return service.refusal === NO_SERVICE ? { refusal: `${NO_SERVICE} To propose a new service with an image, use propose_service.` } : service;
  }
  const image = checkImage(args.image, place.ok.googleProject);
  if ('refusal' in image) return image;
  const note = checkNote(args.note);
  if ('refusal' in note) return note;
  const stored: StoredImageProposal = { version: 1, image: image.ok, basis: { resourceId: service.ok.id } };
  const left = await leave(scope, { kind: 'image', environmentId: place.ok.environment.id, serviceName: place.ok.name, settings: stored as unknown as Spec, note: note.ok });
  if ('refusal' in left) return left;
  return {
    view: {
      proposalId: left.ok.id, status: left.ok.status, kind: 'image', environment: place.ok.environment.name, serviceName: place.ok.name,
      image: image.ok, message: LEFT,
    },
  };
}

/** `propose_service_deletion`: deleting an existing service. A delete the person confirms, in the usual dialog. */
export async function proposeServiceDeletion(scope: ReadScope, args: Record<string, unknown>): Promise<ReadOutcome> {
  const unknown = unknownFieldRefusal(args, DELETE_PROPOSAL_FIELDS);
  if (unknown) return { refusal: unknown };
  const place = await servicePlace(scope, args);
  if ('refusal' in place) return place;
  const service = await serviceToActOn(scope, place.ok, 'does not delete');
  if ('refusal' in service) return service;
  const note = checkNote(args.note);
  if ('refusal' in note) return note;
  // The person decides on a delete by the reason: a card without one is not worth their time.
  if (!note.ok.trim()) return { refusal: 'Say in note why this service should be deleted. The person reads it before deciding.' };
  const stored: StoredDeleteProposal = { version: 1, basis: { resourceId: service.ok.id } };
  const left = await leave(scope, { kind: 'delete', environmentId: place.ok.environment.id, serviceName: place.ok.name, settings: stored as unknown as Spec, note: note.ok });
  if ('refusal' in left) return left;
  return {
    view: {
      proposalId: left.ok.id, status: left.ok.status, kind: 'delete', environment: place.ok.environment.name, serviceName: place.ok.name,
      message: LEFT,
    },
  };
}

/**
 * `propose_api`: turning on one of the project's Google Cloud APIs. About the whole project, so it
 * names no environment. Whether the API is on already is not asked: the person's page says so.
 */
export async function proposeApi(scope: ReadScope, args: Record<string, unknown>): Promise<ReadOutcome> {
  const unknown = unknownFieldRefusal(args, API_PROPOSAL_FIELDS);
  if (unknown) return { refusal: unknown };
  const apiName = checkApiName(args.apiName);
  if ('refusal' in apiName) return apiName;
  const note = checkNote(args.note);
  if ('refusal' in note) return note;
  const project = await projectOf(scope);
  if (!project) return { refusal: 'The project this key is for is no longer in Soldeck. Ask the person for a new key.' };
  if (project.disconnected || project.deletedInGoogle) return { refusal: DISCONNECTED };
  const left = await leave(scope, { kind: 'api', environmentId: null, serviceName: apiName.ok, settings: { version: 1 }, note: note.ok });
  if ('refusal' in left) return left;
  return { view: { proposalId: left.ok.id, status: left.ok.status, kind: 'api', apiName: apiName.ok, message: LEFT } };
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
  await recordProposalActivity(scope.pool, scope.organizationId, withdrawn, agentActor(scope.key.name),
    'agent_proposal_withdrawn', { proposalId: id, ...subjectOf(withdrawn) });
  return { view: { proposalId: id, status: withdrawn.status } };
}

/** What became of the structural change a used `service` or `delete` proposal became. */
async function changeOf(scope: ReadScope, proposal: AgentProposal): Promise<Record<string, unknown>> {
  const { rows: [row] } = proposal.changeId ? await scope.pool.query<{ status: string }>(
    `SELECT status FROM structural_changes WHERE organization_id = $1 AND environment_id = $2 AND id = $3`,
    [scope.organizationId, proposal.environmentId, proposal.changeId],
  ) : { rows: [] };
  return row
    ? { status: row.status, ...(row.status === 'failed' ? { note: 'The change failed. The person can see why in Soldeck.' } : {}) }
    : { status: 'unknown', note: 'The change is no longer in Soldeck\'s records (for example, its environment was deleted).' };
}

/** What became of the deployment a used `image` proposal became. */
async function deploymentOf(scope: ReadScope, proposal: AgentProposal): Promise<Record<string, unknown>> {
  const { rows: [row] } = proposal.deploymentId ? await scope.pool.query<{ status: string }>(
    `SELECT status FROM deployments WHERE organization_id = $1 AND environment_id = $2 AND id = $3`,
    [scope.organizationId, proposal.environmentId, proposal.deploymentId],
  ) : { rows: [] };
  if (!row) return { status: 'unknown', note: 'The deployment is no longer in Soldeck\'s records (for example, its service was deleted).' };
  const failed = row.status === 'failed' || row.status === 'rolled_back';
  return { status: row.status, ...(failed ? { note: 'The deployment did not succeed. The person can see why in Soldeck.' } : {}) };
}

/** What became of the person's request to turn on the API of a used `api` proposal. */
async function apiRequestOf(scope: ReadScope, proposal: AgentProposal): Promise<Record<string, unknown>> {
  const { rows: [row] } = proposal.apiCorrelationId ? await scope.pool.query<{ outcome: string }>(
    `SELECT outcome FROM audit_log WHERE organization_id = $1 AND cloud_target_id = $2 AND action = 'gcp_api_enable'
       AND details->>'correlationId' = $3 ORDER BY id DESC LIMIT 1`,
    [scope.organizationId, proposal.cloudTargetId, proposal.apiCorrelationId],
  ) : { rows: [] };
  if (row?.outcome === 'succeeded') return { status: 'succeeded' };
  if (row?.outcome === 'queued') return { status: 'google_still_working', note: 'Google Cloud accepted the request and had not finished when Soldeck last looked.' };
  return { status: 'unknown', note: 'The person can see what became of the request in Soldeck.' };
}

/**
 * `get_proposal`: what this key proposed and what became of it. Never the service's current values,
 * never plan text, tokens, logs, or a change's or deployment's error text (it can name paths,
 * accounts and other projects).
 */
export async function getProposal(scope: ReadScope, args: Record<string, unknown>): Promise<ReadOutcome> {
  const id = proposalIdOf(args);
  if (!id) return { refusal: NO_PROPOSAL };
  const proposal = await getAgentProposalForKey(scope.pool, { organizationId: scope.organizationId, id, agentKeyId: scope.key.id });
  if (!proposal || proposal.cloudTargetId !== scope.key.projectId) return { refusal: NO_PROPOSAL };
  const used = proposal.status === 'used';
  const head = { proposalId: proposal.id, status: proposal.status, kind: proposal.kind };
  const dates = { createdAt: proposal.createdAt, decidedAt: proposal.decidedAt };
  if (proposal.kind === 'api') {
    return {
      view: {
        ...head, apiName: proposal.serviceName, ...dates, proposed: { apiName: proposal.serviceName },
        ...(used ? { request: await apiRequestOf(scope, proposal) } : {}),
      },
    };
  }
  const service = { ...head, environmentId: proposal.environmentId, serviceName: proposal.serviceName };
  if (proposal.kind === 'image') {
    const image = readStoredImageProposal(proposal.settings)?.image;
    return {
      view: {
        ...service, isNewService: false, ...dates, proposed: image ? { image } : {},
        ...(used ? { deployment: await deploymentOf(scope, proposal) } : {}),
      },
    };
  }
  if (proposal.kind === 'delete') {
    return { view: { ...service, isNewService: false, ...dates, proposed: { delete: true }, ...(used ? { change: await changeOf(scope, proposal) } : {}) } };
  }
  const stored = readStoredProposal(proposal.settings);
  return {
    view: {
      ...service, isNewService: stored?.isNewService ?? null, ...dates,
      proposed: stored ? proposedInToolTerms(stored) : {},
      ...(used ? { change: await changeOf(scope, proposal) } : {}),
    },
  };
}

/** The image the service runs now, as far as Soldeck's own deployments say, or null. Shown to the person only. */
async function currentImage(pool: Queryable, organizationId: string, environmentId: string, resourceId: string): Promise<string | null> {
  const { rows: [row] } = await pool.query<{ image: string | null }>(
    `SELECT COALESCE(d.source_config->>'imageReference', d.image) AS image FROM deployments d
     WHERE d.organization_id = $1 AND d.environment_id = $2 AND d.managed_resource_id = $3 AND d.active`,
    [organizationId, environmentId, resourceId],
  );
  return row?.image ?? null;
}

/**
 * A deletion of the service was asked for since `since` and was not given up. A service deleted and
 * made again under its name keeps its row, so its id alone does not tell the two apart.
 */
async function deletedSince(pool: Queryable, organizationId: string, resourceId: string, since: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM structural_changes c WHERE c.organization_id = $1 AND c.resource_id = $2 AND c.action = 'destroy'
       AND c.status NOT IN ('discarded', 'failed') AND c.created_at >= $3`,
    [organizationId, resourceId, since]);
  return Boolean(rowCount);
}

/** The card of one waiting proposal of an environment, against the service as it is now. */
export async function proposalCard(pool: Queryable, organizationId: string, proposal: AgentProposal): Promise<ProposalCard> {
  const environmentId = proposal.environmentId ?? '';
  const kind = proposal.kind === 'api' ? 'service' : proposal.kind;
  const service = await currentService(pool, organizationId, environmentId, proposal.serviceName);
  const base = {
    id: proposal.id, kind, agentName: proposal.agentName, serviceName: proposal.serviceName, createdAt: proposal.createdAt, note: proposal.note,
  };
  const unreadable: ProposalCard = { ...base, isNewService: false, stale: true, rows: [],
    formSettings: { kind: 'service', isNewService: false, resourceId: null, serviceName: proposal.serviceName, spec: null, image: null } };
  const { rows: [environment] } = await pool.query<{ tier: string }>(
    'SELECT protection_tier AS tier FROM environments WHERE organization_id = $1 AND id = $2', [organizationId, environmentId]);
  const protectedNow = environment?.tier === 'protected';

  if (proposal.kind === 'image' || proposal.kind === 'delete') {
    const stored = proposal.kind === 'image' ? readStoredImageProposal(proposal.settings) : readStoredDeleteProposal(proposal.settings);
    if (!stored) return unreadable;
    // The same service still, set up and Soldeck's own: an edit of its settings since does not matter to a deploy or a delete.
    const same = service !== null && service.id === stored.basis.resourceId
      && !(await deletedSince(pool, organizationId, service.id, proposal.createdAt)) ? service : null;
    const image = proposal.kind === 'image' ? (stored as StoredImageProposal).image : null;
    return {
      ...base, isNewService: false, stale: protectedNow || !same || !same.provisioned || same.adopted,
      rows: !same ? [] : image
        ? imageProposalRows(image, await currentImage(pool, organizationId, environmentId, same.id))
        : deleteProposalRows(proposal.serviceName),
      formSettings: { kind: 'service', isNewService: false, resourceId: same?.id ?? null, serviceName: proposal.serviceName,
        spec: same?.spec ?? null, image },
    };
  }

  const stored = readStoredProposal(proposal.settings);
  if (!stored) return unreadable;
  const stale = protectedNow || (stored.isNewService
    ? service !== null || await nameListed(pool, organizationId, environmentId, proposal.serviceName)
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

/** The waiting `api` proposals of a project left by keys that still exist, newest first. */
export async function apiProposalCards(pool: Pool, organizationId: string, cloudTargetId: string, liveKeyIds: ReadonlySet<string>): Promise<ApiProposalCard[]> {
  const proposals = await listWaitingProjectAgentProposals(pool, { organizationId, cloudTargetId });
  return proposals.filter(proposal => liveKeyIds.has(proposal.agentKeyId)).map(proposal => ({
    id: proposal.id, kind: 'api' as const, agentName: proposal.agentName, apiName: proposal.serviceName, createdAt: proposal.createdAt,
    rows: apiProposalRows(proposal.serviceName), note: proposal.note,
  }));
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
  await recordProposalActivity(pool, organizationId, dismissed, actor, 'agent_proposal_dismissed',
    { proposalId: id, ...subjectOf(dismissed), agentName: dismissed.agentName });
}

/** What the person's page sends when a proposal of each kind was used, and the sentence when it does not. */
const BECAME = {
  service: { field: 'changeId', send: 'Send the id of the change the proposal became.' },
  delete: { field: 'changeId', send: 'Send the id of the change the proposal became.' },
  image: { field: 'deploymentId', send: 'Send the id of the deployment the proposal became.' },
  api: { field: 'correlationId', send: 'Send the id of the request that turned the API on.' },
} as const;

/**
 * The person's own save, deploy, delete or "Enable API" of a proposal succeeded, and `became` names
 * it by the one field of the proposal's kind. It must be the person's action on the proposed
 * service (or API), in the proposal's environment (or project), asked for after the proposal was left.
 */
export async function markProposalUsed(pool: Pool, organizationId: string, id: string, became: Record<string, unknown>, actor: string): Promise<void> {
  const { rows: [proposal] } = await pool.query<{ kind: AgentProposalKind; environmentId: string | null; cloudTargetId: string; serviceName: string; createdAt: Date }>(
    `SELECT kind, environment_id::text AS "environmentId", cloud_target_id::text AS "cloudTargetId", service_name AS "serviceName",
        created_at AS "createdAt"
     FROM agent_proposals WHERE organization_id = $1 AND id = $2`, [organizationId, id]);
  if (!proposal) throw new ProposalRefusal('This proposal is no longer waiting.', 409);
  const { field, send } = BECAME[proposal.kind];
  if (Object.keys(became).some(name => name !== field)) throw new ProposalRefusal(`Send only ${field}.`, 400);
  const value = became[field];
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) throw new ProposalRefusal(send, 400);
  let found: number | null;
  if (proposal.kind === 'api') {
    // Turning on an API leaves no row of its own: the person's request is its Activity entry.
    ({ rowCount: found } = await pool.query(
      `SELECT 1 FROM audit_log a WHERE a.organization_id = $1 AND a.cloud_target_id = $2 AND a.action = 'gcp_api_enable'
         AND a.outcome IN ('succeeded', 'queued') AND a.details->>'correlationId' = $3 AND a.details->>'serviceName' = $4
         AND a.occurred_at >= $5`,
      [organizationId, proposal.cloudTargetId, value, proposal.serviceName, proposal.createdAt]));
    if (!found) throw new ProposalRefusal('That request did not turn on the proposed API after the proposal.', 400);
  } else if (proposal.kind === 'image') {
    ({ rowCount: found } = await pool.query(
      `SELECT 1 FROM deployments d JOIN managed_resources mr ON (mr.organization_id, mr.id) = (d.organization_id, d.managed_resource_id)
       WHERE d.organization_id = $1 AND d.id = $2 AND d.environment_id = $3
         AND mr.resource_type = 'service' AND mr.name = $4 AND d.created_at >= $5`,
      [organizationId, value, proposal.environmentId, proposal.serviceName, proposal.createdAt]));
    if (!found) throw new ProposalRefusal('That deployment is not a deployment to the proposed service made after the proposal.', 400);
  } else {
    ({ rowCount: found } = await pool.query(
      `SELECT 1 FROM structural_changes c JOIN managed_resources mr ON (mr.organization_id, mr.id) = (c.organization_id, c.resource_id)
       WHERE c.organization_id = $1 AND c.id = $2 AND c.environment_id = $3 AND c.action = $6
         AND mr.resource_type = 'service' AND mr.name = $4 AND c.created_at >= $5`,
      [organizationId, value, proposal.environmentId, proposal.serviceName, proposal.createdAt, proposal.kind === 'delete' ? 'destroy' : 'plan_apply']));
    if (!found) {
      throw new ProposalRefusal(proposal.kind === 'delete' ? 'That change is not a deletion of the proposed service made after the proposal.'
        : 'That change is not a change of the proposed service made after the proposal.', 400);
    }
  }
  const used = await markAgentProposalUsed(pool, {
    organizationId, id, ...(proposal.kind === 'api' ? { apiCorrelationId: value } : proposal.kind === 'image' ? { deploymentId: value } : { changeId: value }),
  });
  if (!used) throw new ProposalRefusal('This proposal is no longer waiting.', 409);
  await recordProposalActivity(pool, organizationId, used, actor, 'agent_proposal_used',
    { proposalId: id, [field]: value, ...subjectOf(used), agentName: used.agentName });
}
