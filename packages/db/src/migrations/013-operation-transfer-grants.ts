import type { Pool } from 'pg';

export async function migrateOperationTransferGrants(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532013)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 13');
    if (!applied.rowCount) {
      await client.query(`
        CREATE TABLE operation_transfer_grants (
          organization_id uuid NOT NULL,
          operation_id uuid NOT NULL,
          id uuid NOT NULL,
          project_id text NOT NULL,
          bucket text NOT NULL,
          member text NOT NULL,
          role text NOT NULL,
          added_by_soldeck boolean NOT NULL,
          condition_title text,
          condition_expression text,
          state text NOT NULL CHECK (state IN ('planned','applying','active','cleanup_pending','cleaned','recovery_required')),
          lease_token uuid,
          lease_expires_at timestamptz,
          attempt_count integer NOT NULL DEFAULT 0,
          next_attempt_at timestamptz,
          last_error_code text,
          created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          cleaned_at timestamptz,
          PRIMARY KEY (organization_id,operation_id,id),
          FOREIGN KEY (organization_id,operation_id) REFERENCES operations(organization_id,id),
          UNIQUE (organization_id,operation_id,bucket,member,role)
        );
        CREATE INDEX operation_transfer_grants_cleanup ON operation_transfer_grants(next_attempt_at)
          WHERE added_by_soldeck AND state <> 'cleaned';
        INSERT INTO soldeck_migrations (version) VALUES (13);
      `);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
