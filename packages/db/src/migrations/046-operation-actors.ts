import type { Pool } from 'pg';

const startedByColumns = `
    ADD COLUMN started_by_kind text CHECK (started_by_kind IN ('operator', 'scheduled_sync', 'github_push', 'system')),
    ADD COLUMN started_by_details jsonb CHECK (
      started_by_details IS NULL OR jsonb_typeof(started_by_details) = 'object'
    )`;

/**
 * Records who started each Operation and Deployment: the signed-in operator, a scheduled sync,
 * a GitHub push, or Soldeck itself. Additive only: two nullable columns per table.
 *
 * Existing rows are filled in only where the recorded data says who it was without guessing:
 * Operations kept the requesting operator in `requested_by` (or, for bucket deletions, in the
 * authorization they were checked with); Deployments kept a GitHub sender, the branch poller, or
 * the operator in `actor`, next to the webhook delivery or branch poll that queued them. Every
 * other row stays NULL and reads as unknown.
 */
export const operationActorsMigrationSql = `
  ALTER TABLE operations${startedByColumns};
  ALTER TABLE deployments${startedByColumns};

  UPDATE operations
    SET started_by_kind = 'operator', started_by_details = jsonb_build_object('name', requested_by)
    WHERE started_by_kind IS NULL AND requested_by IS NOT NULL AND btrim(requested_by) <> '';
  UPDATE operations
    SET started_by_kind = 'operator', started_by_details = jsonb_build_object('name', parameters->'authorization'->>'actor')
    WHERE started_by_kind IS NULL AND jsonb_typeof(parameters->'authorization'->'actor') = 'string'
      AND btrim(parameters->'authorization'->>'actor') <> '';

  UPDATE deployments
    SET started_by_kind = 'github_push', started_by_details = jsonb_strip_nulls(jsonb_build_object(
      'login', NULLIF(substr(actor, 8), ''), 'repository', source_config->>'repo', 'branch', source_config->>'branch'))
    WHERE started_by_kind IS NULL AND webhook_delivery IS NOT NULL AND branch_poll_id IS NULL
      AND (actor LIKE 'github:%' OR actor = 'github');
  UPDATE deployments
    SET started_by_kind = 'scheduled_sync', started_by_details = jsonb_strip_nulls(jsonb_build_object(
      'name', actor, 'repository', source_config->>'repo', 'branch', source_config->>'branch'))
    WHERE started_by_kind IS NULL AND branch_poll_id IS NOT NULL AND actor = 'github-branch-poller';
  UPDATE deployments
    SET started_by_kind = 'operator', started_by_details = jsonb_build_object('name', actor)
    WHERE started_by_kind IS NULL AND webhook_delivery IS NULL AND branch_poll_id IS NULL AND btrim(actor) <> ''
      AND actor NOT LIKE 'github:%' AND actor NOT IN ('github', 'github-webhook', 'github-branch-poller');
`;

export async function migrateOperationActors(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532046)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 46');
    if (!applied.rowCount) {
      await client.query(operationActorsMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (46)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
