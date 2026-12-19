import type { Pool, PoolClient } from 'pg';
import { isUuid } from '../../core/src/applications';

/**
 * Inert service proposals left by an AI agent (`agent_proposals`, migration 065).
 *
 * This module only stores and transitions proposal rows. It never writes to `managed_resources`,
 * never creates a structural change, operation or lease, and never validates the fields inside
 * `settings` (the MCP tool validates service settings before calling `createAgentProposal`).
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

export interface AgentProposal {
  id: string;
  organizationId: string;
  agentKeyId: string;
  agentName: string;
  cloudTargetId: string;
  environmentId: string;
  serviceName: string;
  settings: Record<string, unknown>;
  note: string;
  status: AgentProposalStatus;
  createdAt: string;
  decidedAt: string | null;
  changeId: string | null;
}

export interface CreateAgentProposalInput {
  organizationId?: string;
  agentKeyId: string;
  agentName: string;
  cloudTargetId: string;
  environmentId: string;
  serviceName: string;
  settings: Record<string, unknown>;
  note?: string | null;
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

export interface MarkAgentProposalUsedInput {
  organizationId?: string;
  id: string;
  changeId: string;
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
  environment_id: string;
  service_name: string;
  settings: Record<string, unknown>;
  note: string;
  status: AgentProposalStatus;
  created_at: Date;
  decided_at: Date | null;
  change_id: string | null;
}

const PROPOSAL_COLUMNS = `id::text, organization_id::text, agent_key_id, agent_name,
  cloud_target_id::text, environment_id::text, service_name, settings, note, status,
  created_at, decided_at, change_id::text`;

function toProposal(row: AgentProposalRow): AgentProposal {
  return {
    id: row.id,
    organizationId: row.organization_id,
    agentKeyId: row.agent_key_id,
    agentName: row.agent_name,
    cloudTargetId: row.cloud_target_id,
    environmentId: row.environment_id,
    serviceName: row.service_name,
    settings: row.settings,
    note: row.note,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    decidedAt: row.decided_at ? row.decided_at.toISOString() : null,
    changeId: row.change_id,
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
 * 2. Any older waiting proposal by the same key for the same environment and service becomes `replaced`.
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
  if (!isUuid(input.environmentId)) throw new InvalidAgentProposalError('A valid environment ID is required.');
  if (typeof input.serviceName !== 'string' || !input.serviceName.trim()) {
    throw new InvalidAgentProposalError('Service name is required.');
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

    const environment = await client.query(
      `SELECT 1 FROM environments
       WHERE organization_id = $1 AND id = $2 AND cloud_target_id = $3`,
      [organizationId, input.environmentId, input.cloudTargetId],
    );
    if (!environment.rowCount) {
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

    await client.query(
      `UPDATE agent_proposals
       SET status = 'replaced', decided_at = clock_timestamp()
       WHERE organization_id = $1 AND agent_key_id = $2
         AND environment_id = $3 AND service_name = $4
         AND status = 'waiting'`,
      [organizationId, input.agentKeyId, input.environmentId, input.serviceName],
    );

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
         environment_id, service_name, settings, note, status
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, 'waiting')
       RETURNING ${PROPOSAL_COLUMNS}`,
      [
        organizationId, input.agentKeyId, input.agentName, input.cloudTargetId,
        input.environmentId, input.serviceName, JSON.stringify(input.settings), note,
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

/** Marks a waiting proposal as `used` and records the structural change it became. Returns null if not waiting. */
export async function markAgentProposalUsed(
  db: Queryable,
  input: MarkAgentProposalUsedInput,
): Promise<AgentProposal | null> {
  const organizationId = resolveOrganizationId(input.organizationId);
  if (!isUuid(organizationId) || !isUuid(input.id)) return null;
  if (!isUuid(input.changeId)) throw new InvalidAgentProposalError('A valid change ID is required.');
  try {
    const { rows } = await db.query<AgentProposalRow>(
      `UPDATE agent_proposals
       SET status = 'used', decided_at = clock_timestamp(), change_id = $3
       WHERE organization_id = $1 AND id = $2 AND status = 'waiting'
       RETURNING ${PROPOSAL_COLUMNS}`,
      [organizationId, input.id, input.changeId],
    );
    return rows[0] ? toProposal(rows[0]) : null;
  } catch (error) {
    if ((error as { code?: string } | null)?.code === '23503') {
      throw new InvalidAgentProposalError('The change could not be linked to this proposal.');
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
