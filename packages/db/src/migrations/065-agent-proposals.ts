import type { Pool } from 'pg';

/**
 * Inert service proposals left by an AI agent (`packages/db/src/agent-proposals.ts`).
 *
 * A proposal is only a stored note ("service X with these settings"): it changes no managed
 * resource, creates no structural change, and takes no lock. The person reviews it on the
 * environment page and chooses to use or dismiss it; from "Use this proposal" on, it goes through
 * the normal browser route and approval flow, and `change_id` records the structural change it
 * became.
 *
 * Foreign keys:
 * - `cloud_target_id` and `environment_id` cascade on delete, so removing a project or environment
 *   leaves no proposals behind.
 * - `change_id` references `structural_changes(organization_id, environment_id, id)` with
 *   `ON DELETE SET NULL (change_id)`, so an environment teardown that clears finished structural
 *   changes is never blocked by a used proposal.
 *
 * Additive only: one new table and its indexes, empty after the upgrade. Safe to run again. An
 * older Soldeck refuses to start against this schema (schema-guard.ts).
 */
export const agentProposalsMigrationSql = `
  CREATE TABLE IF NOT EXISTS agent_proposals (
    organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    agent_key_id text NOT NULL CHECK (char_length(agent_key_id) > 0),
    agent_name text NOT NULL CHECK (char_length(agent_name) > 0),
    cloud_target_id uuid NOT NULL,
    environment_id uuid NOT NULL,
    service_name text NOT NULL CHECK (char_length(service_name) > 0),
    settings jsonb NOT NULL CHECK (jsonb_typeof(settings) = 'object'),
    note text NOT NULL DEFAULT '' CHECK (char_length(note) <= 500),
    status text NOT NULL CHECK (status IN ('waiting', 'dismissed', 'withdrawn', 'replaced', 'used')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    decided_at timestamptz,
    change_id uuid,
    PRIMARY KEY (organization_id, id),
    FOREIGN KEY (organization_id, cloud_target_id)
      REFERENCES cloud_targets(organization_id, id) ON DELETE CASCADE,
    FOREIGN KEY (organization_id, environment_id)
      REFERENCES environments(organization_id, id) ON DELETE CASCADE,
    FOREIGN KEY (organization_id, environment_id, change_id)
      REFERENCES structural_changes(organization_id, environment_id, id) ON DELETE SET NULL (change_id),
    CONSTRAINT agent_proposals_decided_at_check CHECK ((status = 'waiting') = (decided_at IS NULL)),
    CONSTRAINT agent_proposals_change_id_check CHECK (status = 'used' OR change_id IS NULL)
  );

  -- At most one waiting proposal per key, environment and service (a newer one replaces the older).
  CREATE UNIQUE INDEX IF NOT EXISTS agent_proposals_one_waiting_per_service
    ON agent_proposals (organization_id, agent_key_id, environment_id, service_name)
    WHERE status = 'waiting';

  CREATE INDEX IF NOT EXISTS agent_proposals_environment_waiting
    ON agent_proposals (organization_id, environment_id, created_at DESC, id DESC)
    WHERE status = 'waiting';

  CREATE INDEX IF NOT EXISTS agent_proposals_key_created
    ON agent_proposals (organization_id, agent_key_id, created_at DESC);

  CREATE INDEX IF NOT EXISTS agent_proposals_key_waiting
    ON agent_proposals (organization_id, agent_key_id)
    WHERE status = 'waiting';
`;

export async function migrateAgentProposals(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532065)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 65');
    if (!applied.rowCount) {
      await client.query(agentProposalsMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (65)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
