import type { Pool, PoolClient } from 'pg';
import { isUuid } from '../../core/src/applications';

/**
 * Inert proposals left by an AI agent (`agent_proposals`, migrations 065 and 066).
 *
 * A proposal is one of four kinds: the settings of a service (`service`), a new image for an
 * existing service (`image`), deleting a service (`delete`), or turning on one of the project's
 * Google Cloud APIs (`api`). The first three belong to an environment; an `api` proposal belongs
 * to the project alone (`environmentId` is null) and its `serviceName` is the API's name.
 *
 * This module only stores and transitions proposal rows. It never writes to `managed_resources`,
 * never creates a structural change, operation, deployment or lease, never asks Google anything,
 * and never validates the fields inside `settings` (the MCP tool validates what it stores before
 * calling `createAgentProposal`).
 */

type Queryable = Pool | PoolClient;

const DEFAULT_ORG_ID = '00000000-0000-4000-8000-000000000001';

/** Maximum number of proposals one agent key may create in a rolling one-hour window. */
export const AGENT_PROPOSAL_HOURLY_LIMIT = 20;

/** Maximum number of waiting proposals one agent key may hold at one time. */
export const AGENT_PROPOSAL_WAITING_LIMIT = 5;

/** Maximum length of a proposal note in Unicode characters. */
export const AGENT_PROPOSAL_MAX_NOTE_LENGTH = 500;

export type AgentProposalStatus = 'waiting' | 'dismissed' | 'withdrawn' | 'replaced' | 'used';

export const AGENT_PROPOSAL_KINDS = ['service', 'image', 'delete', 'api'] as const;
export type AgentProposalKind = typeof AGENT_PROPOSAL_KINDS[number];

export interface AgentProposal {
  id: string;
  organizationId: string;
  agentKeyId: string;
  agentName: string;
  cloudTargetId: string;
  kind: AgentProposalKind;
  /** The environment of the proposed service. Null for an `api` proposal, which is about the project. */
  environmentId: string | null;
  /** The service's name, or for an `api` proposal the API's name. */
  serviceName: string;
  settings: Record<string, unknown>;
  note: string;
  status: AgentProposalStatus;
  createdAt: string;
  decidedAt: string | null;
  /** The structural change a used `service` or `delete` proposal became. */
  changeId: string | null;
  /** The deployment a used `image` proposal became. */
  deploymentId: string | null;
  /** The person's own request that turned on the API of a used `api` proposal, as Activity names it. */
  apiCorrelationId: string | null;
}

export interface CreateAgentProposalInput {
  organizationId?: string;
  agentKeyId: string;
  agentName: string;
  cloudTargetId: string;
  /** Defaults to `service`. */
  kind?: AgentProposalKind;
  /** Required unless `kind` is `api`, which takes none. */
  environmentId?: string | null;
  serviceName: string;
  settings: Record<string, unknown>;
  note?: string | null;
}

export interface ListWaitingProjectAgentProposalsInput {
  organizationId?: string;
  cloudTargetId: string;
}

export interface ListWaitingAgentProposalsInput {
  organizationId?: string;
  environmentId: string;
}

export interface GetAgentProposalInput {
  organizationId?: string;
  id: string;
}

export interface GetAgentProposalForKeyInput {
  organizationId?: string;
  id: string;
  agentKeyId: string;
}

export interface WithdrawAgentProposalInput {
  organizationId?: string;
  id: string;
  agentKeyId: string;
}

export interface DismissAgentProposalInput {
  organizationId?: string;
  id: string;
}

/** Exactly one of `changeId`, `deploymentId` and `apiCorrelationId`: what the proposal became. */
export interface MarkAgentProposalUsedInput {
  organizationId?: string;
  id: string;
  changeId?: string;
  deploymentId?: string;
  apiCorrelationId?: string;
}

export interface DismissWaitingAgentProposalsForKeyInput {
  organizationId?: string;
  agentKeyId: string;
}

export class AgentProposalError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class AgentProposalRateLimitError extends AgentProposalError {
  readonly limit = AGENT_PROPOSAL_HOURLY_LIMIT;

  constructor() {
    super(
      `This agent has reached the limit of ${AGENT_PROPOSAL_HOURLY_LIMIT} proposals per hour. Wait before leaving another proposal.`,
      'agent_proposal_rate_limit',
      429,
    );
  }
}

export class AgentProposalWaitingLimitError extends AgentProposalError {
  readonly limit = AGENT_PROPOSAL_WAITING_LIMIT;

  constructor() {
    super(
      `This agent already has ${AGENT_PROPOSAL_WAITING_LIMIT} waiting proposals. Withdraw one or update an existing proposal before adding another.`,
      'agent_proposal_waiting_limit',
      409,
    );
  }
}

export class InvalidAgentProposalError extends AgentProposalError {
  constructor(message: string) {
    super(message, 'invalid_agent_proposal', 400);
  }
}

export class AgentProposalEnvironmentNotFoundError extends AgentProposalError {
  constructor() {
    super('Environment not found in this project.', 'agent_proposal_environment_not_found', 404);
  }
}

interface AgentProposalRow {
  id: string;
  organization_id: string;
  agent_key_id: string;
  agent_name: string;
  cloud_target_id: string;
  kind: AgentProposalKind;
  environment_id: string | null;
  service_name: string;
  settings: Record<string, unknown>;
  note: string;
  status: AgentProposalStatus;
  created_at: Date;
  decided_at: Date | null;
  change_id: string | null;
  deployment_id: string | null;
  api_correlation_id: string | null;
}

const PROPOSAL_COLUMNS = `id::text, organization_id::text, agent_key_id, agent_name,
  cloud_target_id::text, kind, environment_id::text, service_name, settings, note, status,
  created_at, decided_at, change_id::text, deployment_id::text, api_correlation_id::text`;

function toProposal(row: AgentProposalRow): AgentProposal {
  return {
    id: row.id,
    organizationId: row.organization_id,
    agentKeyId: row.agent_key_id,
    agentName: row.agent_name,
    cloudTargetId: row.cloud_target_id,
    kind: row.kind,
    environmentId: row.environment_id,
    serviceName: row.service_name,
    settings: row.settings,
    note: row.note,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    decidedAt: row.decided_at ? row.decided_at.toISOString() : null,
    changeId: row.change_id,
    deploymentId: row.deployment_id,
    apiCorrelationId: row.api_correlation_id,
  };
}

function keyLockName(organizationId: string, agentKeyId: string): string {
  return `agent-proposals/${organizationId}/${agentKeyId}`;
}

function resolveOrganizationId(organizationId?: string): string {
  return organizationId ?? DEFAULT_ORG_ID;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Stores a new waiting proposal in one transaction, serialized per agent key with a transaction
 * advisory lock so concurrent calls cannot bypass any limit:
 *
 * 1. At most 20 proposals created in the last hour per `agentKeyId` (any status).
 * 2. Any older waiting proposal by the same key for the same environment and service becomes `replaced`,
 *    whatever its kind (so a service never has two contradicting cards from one agent); for an `api`
 *    proposal, the older waiting one for the same project and API.
 * 3. At most 5 waiting proposals per `agentKeyId`.
 *
 * `settings` is stored verbatim as JSONB without validating its fields.
 */
export async function createAgentProposal(pool: Pool, input: CreateAgentProposalInput): Promise<AgentProposal> {
  const organizationId = resolveOrganizationId(input.organizationId);
  if (!isUuid(organizationId)) throw new InvalidAgentProposalError('A valid organization ID is required.');
  if (typeof input.agentKeyId !== 'string' || !input.agentKeyId.trim()) {
    throw new InvalidAgentProposalError('Agent key ID is required.');
  }
  if (typeof input.agentName !== 'string' || !input.agentName.trim()) {
    throw new InvalidAgentProposalError('Agent name is required.');
  }
  if (!isUuid(input.cloudTargetId)) throw new InvalidAgentProposalError('A valid project ID is required.');
  const kind = input.kind ?? 'service';
  if (!(AGENT_PROPOSAL_KINDS as readonly unknown[]).includes(kind)) throw new InvalidAgentProposalError('A valid proposal kind is required.');
  const environmentId = input.environmentId ?? null;
  if (kind === 'api' ? environmentId !== null : !isUuid(environmentId)) {
    throw new InvalidAgentProposalError(kind === 'api' ? 'An API proposal takes no environment ID.' : 'A valid environment ID is required.');
  }
  if (typeof input.serviceName !== 'string' || !input.serviceName.trim()) {
    throw new InvalidAgentProposalError(kind === 'api' ? 'API name is required.' : 'Service name is required.');
  }
  if (!isPlainObject(input.settings)) {
    throw new InvalidAgentProposalError('Proposed settings must be a JSON object.');
  }
  const note = input.note ?? '';
  if (typeof note !== 'string') throw new InvalidAgentProposalError('Proposal note must be text.');
  if ([...note].length > AGENT_PROPOSAL_MAX_NOTE_LENGTH) {
    throw new InvalidAgentProposalError(`Proposal note must be at most ${AGENT_PROPOSAL_MAX_NOTE_LENGTH} characters.`);
  }

  const client = await pool.connect();
  let rollbackFailed = false;
  try {
    await client.query('BEGIN');
    await client.query(
      'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      [keyLockName(organizationId, input.agentKeyId)],
    );

    const home = environmentId === null
      ? await client.query('SELECT 1 FROM cloud_targets WHERE organization_id = $1 AND id = $2', [organizationId, input.cloudTargetId])
      : await client.query(
        `SELECT 1 FROM environments
         WHERE organization_id = $1 AND id = $2 AND cloud_target_id = $3`,
        [organizationId, environmentId, input.cloudTargetId],
      );
    if (!home.rowCount) {
      throw new AgentProposalEnvironmentNotFoundError();
    }

    const { rows: [hourly] } = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM agent_proposals
       WHERE organization_id = $1 AND agent_key_id = $2
         AND created_at >= clock_timestamp() - interval '1 hour'`,
      [organizationId, input.agentKeyId],
    );
    if ((hourly?.count ?? 0) >= AGENT_PROPOSAL_HOURLY_LIMIT) {
      throw new AgentProposalRateLimitError();
    }

    if (environmentId === null) {
      await client.query(
        `UPDATE agent_proposals
         SET status = 'replaced', decided_at = clock_timestamp()
         WHERE organization_id = $1 AND agent_key_id = $2
           AND cloud_target_id = $3 AND service_name = $4
           AND kind = 'api' AND status = 'waiting'`,
        [organizationId, input.agentKeyId, input.cloudTargetId, input.serviceName],
      );
    } else {
      await client.query(
        `UPDATE agent_proposals
         SET status = 'replaced', decided_at = clock_timestamp()
         WHERE organization_id = $1 AND agent_key_id = $2
           AND environment_id = $3 AND service_name = $4
           AND status = 'waiting'`,
        [organizationId, input.agentKeyId, environmentId, input.serviceName],
      );
    }

    const { rows: [waiting] } = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM agent_proposals
       WHERE organization_id = $1 AND agent_key_id = $2 AND status = 'waiting'`,
      [organizationId, input.agentKeyId],
    );
    if ((waiting?.count ?? 0) >= AGENT_PROPOSAL_WAITING_LIMIT) {
      throw new AgentProposalWaitingLimitError();
    }

    const { rows: [created] } = await client.query<AgentProposalRow>(
      `INSERT INTO agent_proposals (
         organization_id, agent_key_id, agent_name, cloud_target_id,
         environment_id, service_name, settings, note, status, kind
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, 'waiting', $9)
       RETURNING ${PROPOSAL_COLUMNS}`,
      [
        organizationId, input.agentKeyId, input.agentName, input.cloudTargetId,
        environmentId, input.serviceName, JSON.stringify(input.settings), note, kind,
      ],
    );
    await client.query('COMMIT');
    return toProposal(created!);
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      rollbackFailed = true;
    }
    throw error;
  } finally {
    client.release(rollbackFailed);
  }
}

/** Waiting proposals for one environment, newest first. */
export async function listWaitingAgentProposals(
  db: Queryable,
  input: ListWaitingAgentProposalsInput,
): Promise<AgentProposal[]> {
  const organizationId = resolveOrganizationId(input.organizationId);
  if (!isUuid(organizationId) || !isUuid(input.environmentId)) return [];
  const { rows } = await db.query<AgentProposalRow>(
    `SELECT ${PROPOSAL_COLUMNS} FROM agent_proposals
     WHERE organization_id = $1 AND environment_id = $2 AND status = 'waiting'
     ORDER BY created_at DESC, id DESC`,
    [organizationId, input.environmentId],
  );
  return rows.map(toProposal);
}

/** Waiting `api` proposals of one project, newest first. */
export async function listWaitingProjectAgentProposals(
  db: Queryable,
  input: ListWaitingProjectAgentProposalsInput,
): Promise<AgentProposal[]> {
  const organizationId = resolveOrganizationId(input.organizationId);
  if (!isUuid(organizationId) || !isUuid(input.cloudTargetId)) return [];
  const { rows } = await db.query<AgentProposalRow>(
    `SELECT ${PROPOSAL_COLUMNS} FROM agent_proposals
     WHERE organization_id = $1 AND cloud_target_id = $2 AND kind = 'api' AND status = 'waiting'
     ORDER BY created_at DESC, id DESC`,
    [organizationId, input.cloudTargetId],
  );
  return rows.map(toProposal);
}

/** Reads one proposal in any status, or null when not found. */
export async function getAgentProposal(
  db: Queryable,
  input: GetAgentProposalInput,
): Promise<AgentProposal | null> {
  const organizationId = resolveOrganizationId(input.organizationId);
  if (!isUuid(organizationId) || !isUuid(input.id)) return null;
  const { rows } = await db.query<AgentProposalRow>(
    `SELECT ${PROPOSAL_COLUMNS} FROM agent_proposals
     WHERE organization_id = $1 AND id = $2`,
    [organizationId, input.id],
  );
  return rows[0] ? toProposal(rows[0]) : null;
}

/** Reads one proposal in any status only if it belongs to `agentKeyId`, else null. */
export async function getAgentProposalForKey(
  db: Queryable,
  input: GetAgentProposalForKeyInput,
): Promise<AgentProposal | null> {
  const organizationId = resolveOrganizationId(input.organizationId);
  if (!isUuid(organizationId) || !isUuid(input.id) || !input.agentKeyId) return null;
  const { rows } = await db.query<AgentProposalRow>(
    `SELECT ${PROPOSAL_COLUMNS} FROM agent_proposals
     WHERE organization_id = $1 AND id = $2 AND agent_key_id = $3`,
    [organizationId, input.id, input.agentKeyId],
  );
  return rows[0] ? toProposal(rows[0]) : null;
}

/** Marks a waiting proposal owned by `agentKeyId` as `withdrawn`. Returns null if not waiting or not own. */
export async function withdrawAgentProposal(
  db: Queryable,
  input: WithdrawAgentProposalInput,
): Promise<AgentProposal | null> {
  const organizationId = resolveOrganizationId(input.organizationId);
  if (!isUuid(organizationId) || !isUuid(input.id) || !input.agentKeyId) return null;
  const { rows } = await db.query<AgentProposalRow>(
    `UPDATE agent_proposals
     SET status = 'withdrawn', decided_at = clock_timestamp()
     WHERE organization_id = $1 AND id = $2 AND agent_key_id = $3 AND status = 'waiting'
     RETURNING ${PROPOSAL_COLUMNS}`,
    [organizationId, input.id, input.agentKeyId],
  );
  return rows[0] ? toProposal(rows[0]) : null;
}

/** Marks a waiting proposal as `dismissed`. Returns null if not found or not waiting. */
export async function dismissAgentProposal(
  db: Queryable,
  input: DismissAgentProposalInput,
): Promise<AgentProposal | null> {
  const organizationId = resolveOrganizationId(input.organizationId);
  if (!isUuid(organizationId) || !isUuid(input.id)) return null;
  const { rows } = await db.query<AgentProposalRow>(
    `UPDATE agent_proposals
     SET status = 'dismissed', decided_at = clock_timestamp()
     WHERE organization_id = $1 AND id = $2 AND status = 'waiting'
     RETURNING ${PROPOSAL_COLUMNS}`,
    [organizationId, input.id],
  );
  return rows[0] ? toProposal(rows[0]) : null;
}

/**
 * Marks a waiting proposal as `used` and records what it became: a structural change, a deployment
 * or the person's own API request. Returns null if not waiting.
 */
export async function markAgentProposalUsed(
  db: Queryable,
  input: MarkAgentProposalUsedInput,
): Promise<AgentProposal | null> {
  const organizationId = resolveOrganizationId(input.organizationId);
  if (!isUuid(organizationId) || !isUuid(input.id)) return null;
  const became = [input.changeId, input.deploymentId, input.apiCorrelationId].filter(value => value !== undefined);
  if (became.length !== 1 || !isUuid(became[0]!)) {
    throw new InvalidAgentProposalError(input.deploymentId !== undefined ? 'A valid deployment ID is required.'
      : input.apiCorrelationId !== undefined ? 'A valid API request ID is required.' : 'A valid change ID is required.');
  }
  try {
    const { rows } = await db.query<AgentProposalRow>(
      `UPDATE agent_proposals
       SET status = 'used', decided_at = clock_timestamp(), change_id = $3, deployment_id = $4, api_correlation_id = $5
       WHERE organization_id = $1 AND id = $2 AND status = 'waiting'
       RETURNING ${PROPOSAL_COLUMNS}`,
      [organizationId, input.id, input.changeId ?? null, input.deploymentId ?? null, input.apiCorrelationId ?? null],
    );
    return rows[0] ? toProposal(rows[0]) : null;
  } catch (error) {
    if ((error as { code?: string } | null)?.code === '23503') {
      throw new InvalidAgentProposalError(input.deploymentId !== undefined
        ? 'The deployment could not be linked to this proposal.' : 'The change could not be linked to this proposal.');
    }
    throw error;
  }
}

function isPool(db: Queryable): db is Pool {
  return !('release' in db);
}

/**
 * Dismisses every waiting proposal left by `agentKeyId` (called when a key is revoked).
 * Returns the proposals dismissed.
 */
export async function dismissWaitingAgentProposalsForKey(
  db: Queryable,
  input: DismissWaitingAgentProposalsForKeyInput,
): Promise<AgentProposal[]> {
  const organizationId = resolveOrganizationId(input.organizationId);
  if (!isUuid(organizationId) || !input.agentKeyId) return [];

  const run = async (client: Queryable): Promise<AgentProposal[]> => {
    await client.query(
      'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      [keyLockName(organizationId, input.agentKeyId)],
    );
    const { rows } = await client.query<AgentProposalRow>(
      `UPDATE agent_proposals
       SET status = 'dismissed', decided_at = clock_timestamp()
       WHERE organization_id = $1 AND agent_key_id = $2 AND status = 'waiting'
       RETURNING ${PROPOSAL_COLUMNS}`,
      [organizationId, input.agentKeyId],
    );
    return rows.map(toProposal);
  };

  if (isPool(db)) {
    const client = await db.connect();
    let rollbackFailed = false;
    try {
      await client.query('BEGIN');
      const dismissed = await run(client);
      await client.query('COMMIT');
      return dismissed;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        rollbackFailed = true;
      }
      throw error;
    } finally {
      client.release(rollbackFailed);
    }
  }
  return run(db);
}
