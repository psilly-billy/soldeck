import type { Pool } from 'pg';

/** Tables whose new rows start work on an environment's resources; each refuses an environment in conflict. */
export const INSTALL_CONFLICT_GUARDED_TABLES = [
  'structural_changes', 'environment_teardowns', 'deployments', 'operations',
  'database_admin_mutations', 'resource_ownership_changes',
] as const;

/** SQLSTATE the guard trigger raises (custom class "SD"). */
export const INSTALL_CONFLICT_SQLSTATE = 'SD409';

/**
 * The install id (round 14). Additive only: one new singleton table, one new conflict table, one
 * new nullable column on `environments` (filled with this install's id), two SQL functions and a
 * guard trigger on the tables that start work. No existing column, row or constraint changes.
 *
 * - `soldeck_install` holds this database's install id, a fingerprint of the physical database
 *   (filled at startup, see `ensureInstallIdentity`) and the ids it had before.
 * - `environments.install_id` records the install that created each environment. New rows get the
 *   current id from the column default.
 * - `environment_install_conflicts` records evidence found in GCP (a state marker or a resource
 *   label naming another install) so the web app can refuse without reading GCS.
 * - `soldeck_environment_install_conflict(org, env)` is the one definition of "in conflict"; the
 *   trigger uses it as a backstop behind the explicit checks in each request path.
 */
export const installIdMigrationSql = `
  CREATE TABLE soldeck_install (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    install_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    db_fingerprint text,
    previous_install_ids jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(previous_install_ids) = 'array'),
    own_previous_install_ids uuid[] NOT NULL DEFAULT '{}',
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  INSERT INTO soldeck_install (install_id) VALUES (gen_random_uuid()) ON CONFLICT DO NOTHING;

  CREATE FUNCTION soldeck_current_install_id() RETURNS uuid LANGUAGE sql STABLE AS $fn$
    SELECT install_id FROM soldeck_install WHERE singleton
  $fn$;

  ALTER TABLE environments ADD COLUMN install_id uuid DEFAULT soldeck_current_install_id();
  UPDATE environments SET install_id = soldeck_current_install_id() WHERE install_id IS NULL;

  CREATE TABLE environment_install_conflicts (
    organization_id uuid NOT NULL,
    environment_id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('state_marker', 'resource_label')),
    other_install_id text NOT NULL CHECK (other_install_id ~ '^[a-z0-9_-]{1,63}$'),
    evidence jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(evidence) = 'object'),
    first_detected_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    last_detected_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (organization_id, environment_id, kind, other_install_id),
    FOREIGN KEY (organization_id, environment_id) REFERENCES environments(organization_id, id) ON DELETE CASCADE
  );

  CREATE FUNCTION soldeck_environment_install_conflict(p_organization_id uuid, p_environment_id uuid)
  RETURNS TABLE (kind text, other_install_id text) LANGUAGE sql STABLE AS $fn$
    WITH me AS (
      SELECT install_id::text AS id, own_previous_install_ids::text[] AS own FROM soldeck_install WHERE singleton
    )
    SELECT found.kind, found.other_install_id FROM (
      SELECT 1 AS rank, 'copied_database'::text AS kind, e.install_id::text AS other_install_id
        FROM environments e CROSS JOIN me
        WHERE e.organization_id = p_organization_id AND e.id = p_environment_id AND e.install_id IS NOT NULL
          AND e.install_id::text <> me.id AND NOT (e.install_id::text = ANY (me.own))
      UNION ALL
      SELECT 2, c.kind, c.other_install_id
        FROM environment_install_conflicts c CROSS JOIN me
        WHERE c.organization_id = p_organization_id AND c.environment_id = p_environment_id
          AND c.other_install_id <> me.id AND NOT (c.other_install_id = ANY (me.own))
    ) found
    ORDER BY found.rank, found.kind, found.other_install_id
    LIMIT 1
  $fn$;

  CREATE FUNCTION soldeck_refuse_install_conflict() RETURNS trigger LANGUAGE plpgsql AS $fn$
  DECLARE
    found record;
  BEGIN
    IF NEW.environment_id IS NULL THEN
      RETURN NEW;
    END IF;
    SELECT * INTO found FROM soldeck_environment_install_conflict(NEW.organization_id, NEW.environment_id);
    IF found.kind IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = '${INSTALL_CONFLICT_SQLSTATE}', MESSAGE = 'install_conflict',
        DETAIL = found.kind || ':' || found.other_install_id;
    END IF;
    RETURN NEW;
  END
  $fn$;

  ${INSTALL_CONFLICT_GUARDED_TABLES.map(table => `CREATE TRIGGER ${table}_install_conflict
    BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION soldeck_refuse_install_conflict();`).join('\n  ')}
`;

export async function migrateInstallId(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532047)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 47');
    if (!applied.rowCount) {
      await client.query(installIdMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (47)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
