import type { Pool } from 'pg';

export const blueprintsMigrationSql = `
  ALTER TABLE managed_resources ADD CONSTRAINT managed_resources_organization_id_unique UNIQUE (organization_id, id);

  CREATE TABLE blueprint_launches (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL,
    environment_id uuid NOT NULL,
    blueprint_id text NOT NULL,
    blueprint_version integer NOT NULL,
    request_id uuid NOT NULL,
    params_hash text NOT NULL,
    structural_change_id uuid NOT NULL,
    actor text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (organization_id, id),
    UNIQUE (organization_id, environment_id, request_id),
    UNIQUE (organization_id, structural_change_id),
    FOREIGN KEY (organization_id, environment_id) REFERENCES environments (organization_id, id),
    FOREIGN KEY (organization_id, structural_change_id) REFERENCES structural_changes (organization_id, id) ON DELETE CASCADE
  );

  CREATE TABLE blueprint_launch_resources (
    organization_id uuid NOT NULL,
    launch_id uuid NOT NULL,
    managed_resource_id uuid NOT NULL,
    resource_key text NOT NULL,
    ordinal integer NOT NULL CHECK (ordinal >= 0),
    PRIMARY KEY (organization_id, launch_id, managed_resource_id),
    UNIQUE (organization_id, launch_id, ordinal),
    UNIQUE (organization_id, launch_id, resource_key),
    FOREIGN KEY (organization_id, launch_id) REFERENCES blueprint_launches (organization_id, id) ON DELETE CASCADE,
    FOREIGN KEY (organization_id, managed_resource_id) REFERENCES managed_resources (organization_id, id) ON DELETE CASCADE
  );

  CREATE INDEX blueprint_launch_resources_member_idx ON blueprint_launch_resources (organization_id, managed_resource_id);
`;

export async function migrateBlueprints(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532039)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 39');
    if (!applied.rowCount) {
      await client.query(blueprintsMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (39)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

