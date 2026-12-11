import type { Pool } from 'pg';

/**
 * The records copy of each environment (docs/adr/0016): where the worker last wrote
 * `soldeck/<org>/<env>/records.json` in the environment's state bucket, and why it could not.
 *
 * - `content_hash`: SHA-256 of the copy last written (without its time); the worker writes again
 *   only when the records give another hash.
 * - `bucket`, `generation`: where and which object generation; the next write is conditional on it.
 * - `written_at`: when it was last written. `problem`: `{code, message, at}` while it cannot be
 *   written (no records bucket yet, the environment is a copy, a storage error), else null.
 * - `failures`, `retry_after`: storage errors in a row and when to try again.
 * - `pending_hash`: the hash of a write that was sent but whose answer was not seen yet (a lost
 *   answer must not make this install's own copy look like someone else's).
 * - `accepted_generation`: a generation of the object that this database did not write but may
 *   replace: the rebuild made this database from it, or the user chose to replace it.
 * - `state_generation`: the generation of `default.tfstate` recorded in the copy last written.
 * - `marker_generation`, `heartbeat_at`: the install marker generation this database last wrote
 *   with its heartbeat (`lastSeenAt`), and when.
 *
 * `soldeck_install_instance` holds this database's instance id: random, made once per physical
 * database (made anew when the database fingerprint changes, as after a restore), and never moved
 * by a take-over. It is written into the marker and the copy next to the install id, so a second
 * database running under the same install id is noticed. `others_stopped_at`: the user said that
 * every other running copy is stopped at that time.
 *
 * Additive only: a new table, empty after the upgrade. The worker's first pass then writes the
 * copy of every environment this install holds (the upgrade backfill). Safe to run again. There is
 * no way back: an older Soldeck refuses to start against this schema (schema-guard.ts).
 */
export const environmentRecordsCopiesMigrationSql = `
  CREATE TABLE IF NOT EXISTS environment_records_copies (
    organization_id uuid NOT NULL,
    environment_id uuid NOT NULL,
    bucket text,
    generation text,
    content_hash text,
    written_at timestamptz,
    problem jsonb,
    failures integer NOT NULL DEFAULT 0,
    retry_after timestamptz,
    pending_hash text,
    accepted_generation text,
    state_generation text,
    marker_generation text,
    heartbeat_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (organization_id, environment_id),
    FOREIGN KEY (organization_id, environment_id) REFERENCES environments(organization_id, id) ON DELETE CASCADE,
    CONSTRAINT environment_records_copies_problem_shape CHECK (problem IS NULL OR jsonb_typeof(problem) = 'object'),
    CONSTRAINT environment_records_copies_hash CHECK (content_hash IS NULL OR content_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT environment_records_copies_failures CHECK (failures >= 0),
    CONSTRAINT environment_records_copies_pending_hash CHECK (pending_hash IS NULL OR pending_hash ~ '^[0-9a-f]{64}$')
  );

  CREATE TABLE IF NOT EXISTS soldeck_install_instance (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    instance_id uuid NOT NULL DEFAULT gen_random_uuid(),
    db_fingerprint text,
    others_stopped_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  INSERT INTO soldeck_install_instance (singleton) VALUES (true) ON CONFLICT DO NOTHING;
`;

export async function migrateEnvironmentRecordsCopies(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532060)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 60');
    if (!applied.rowCount) {
      await client.query(environmentRecordsCopiesMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (60)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
