import type { Pool } from 'pg';

/**
 * More kinds of inert agent proposal (`packages/db/src/agent-proposals.ts`).
 *
 * Besides the settings of a service (`service`), an agent can propose a new image for an existing
 * service (`image`), deleting a service (`delete`) and turning on one of the project's Google Cloud
 * APIs (`api`). Every kind stays a stored note: the person does the work in Soldeck's usual forms.
 *
 * - `kind` says which. Existing rows are `service`.
 * - An `api` proposal is about the whole project, so it has no environment: `environment_id` may be
 *   NULL, and is NULL exactly for that kind. Its `service_name` holds the API's name
 *   (`sqladmin.googleapis.com`).
 * - What a used proposal became: `change_id` (a `service` or `delete` proposal), `deployment_id`
 *   (an `image` proposal) or `api_correlation_id` (an `api` proposal: the id of the person's own
 *   request in Activity, which has no row of its own).
 * - `deployment_id` references `deployments` with `ON DELETE SET NULL (deployment_id)`, so deleting
 *   a service and its deployments is never blocked by a used proposal.
 *
 * Additive only. Safe to run again. An older Soldeck refuses to start against this schema
 * (schema-guard.ts).
 */
export const agentProposalKindsMigrationSql = `
  ALTER TABLE agent_proposals
    ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'service',
    ADD COLUMN IF NOT EXISTS deployment_id uuid,
    ADD COLUMN IF NOT EXISTS api_correlation_id uuid,
    ALTER COLUMN environment_id DROP NOT NULL;

  ALTER TABLE agent_proposals
    DROP CONSTRAINT IF EXISTS agent_proposals_kind_check,
    DROP CONSTRAINT IF EXISTS agent_proposals_environment_kind_check,
    DROP CONSTRAINT IF EXISTS agent_proposals_became_check,
    DROP CONSTRAINT IF EXISTS agent_proposals_deployment_fkey;

  ALTER TABLE agent_proposals
    ADD CONSTRAINT agent_proposals_kind_check CHECK (kind IN ('service', 'image', 'delete', 'api')),
    ADD CONSTRAINT agent_proposals_environment_kind_check CHECK ((kind = 'api') = (environment_id IS NULL)),
    ADD CONSTRAINT agent_proposals_became_check
      CHECK (status = 'used' OR (deployment_id IS NULL AND api_correlation_id IS NULL)),
    ADD CONSTRAINT agent_proposals_deployment_fkey FOREIGN KEY (organization_id, deployment_id)
      REFERENCES deployments(organization_id, id) ON DELETE SET NULL (deployment_id);

  -- At most one waiting proposal per key, project and API (a newer one replaces the older). The
  -- index of 065 does not cover these rows: their environment is NULL, and NULLs never collide.
  CREATE UNIQUE INDEX IF NOT EXISTS agent_proposals_one_waiting_per_api
    ON agent_proposals (organization_id, agent_key_id, cloud_target_id, service_name)
    WHERE status = 'waiting' AND kind = 'api';

  CREATE INDEX IF NOT EXISTS agent_proposals_project_waiting
    ON agent_proposals (organization_id, cloud_target_id, created_at DESC, id DESC)
    WHERE status = 'waiting' AND kind = 'api';
`;

export async function migrateAgentProposalKinds(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532066)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 66');
    if (!applied.rowCount) {
      await client.query(agentProposalKindsMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (66)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
