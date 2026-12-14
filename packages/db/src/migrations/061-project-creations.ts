import type { Pool } from 'pg';

/**
 * "Create project": the record of each creation, so the worker carries it to the end and the page
 * shows its true state after a reload, a closed browser or a restart (packages/db/src/project-creation.ts).
 *
 * One row per creation. The web request only writes the row and queues the worker; the worker
 * moves it on step by step and saves what it learned after each step, so a worker that stops
 * resumes where it was and asks Google nothing twice that matters.
 *
 * - `account`: the Google account that asked (lower case). Only that account sees the row, and the
 *   worker carries it only while that account is signed in.
 * - `step`: `queued` (the worker has not started), `creating`, `linking_billing`, `adding`.
 * - `google_requested_at`: set just before the first create request is sent to Google, and kept
 *   (Soldeck's waits for Google count from it; until it is set the creation can be cancelled).
 *   When it is set and `operation_name` is not, Google may or may not have the project: the
 *   worker first looks for it (by its project ID and the `soldeck-creation` label carrying this
 *   row's id).
 * - `project_created_at`: when Soldeck learned that the project exists in Google Cloud.
 * - `billing`: `none` (no billing account chosen), `pending`, `linked`, `not_linked`.
 * - `error`: `{message, kind, field}` of a creation that failed. `waiting`: a plain sentence while
 *   the creation waits (for a sign-in, or for Google).
 * - `worker_lease_*`: the worker step that holds the row; an expired lease means the step stopped.
 *
 * The Cloud Target the creation added is not stored here: it is the connected project with this
 * project ID, looked up when the row is read.
 *
 * Additive only: one new table and its indexes, empty after the upgrade. Safe to run again. An
 * older Soldeck refuses to start against this schema (schema-guard.ts).
 */
export const projectCreationsMigrationSql = `
  CREATE TABLE IF NOT EXISTS project_creations (
    organization_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    account text NOT NULL,
    project_id text NOT NULL,
    display_name text NOT NULL,
    parent text,
    parent_name text NOT NULL,
    billing_account text,
    billing_account_name text,
    default_region text NOT NULL,
    status text NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
    step text NOT NULL CHECK (step IN ('queued', 'creating', 'linking_billing', 'adding')),
    google_requested_at timestamptz,
    operation_name text,
    project_created_at timestamptz,
    billing text NOT NULL CHECK (billing IN ('none', 'pending', 'linked', 'not_linked')),
    billing_reason text,
    error jsonb CHECK (error IS NULL OR jsonb_typeof(error) = 'object'),
    note text,
    waiting text,
    worker_lease_token uuid,
    worker_lease_expires_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    finished_at timestamptz,
    PRIMARY KEY (organization_id, id),
    CONSTRAINT project_creations_finished CHECK ((status = 'running') = (finished_at IS NULL))
  );

  -- One running creation per account and project ID: a double click or a second tab finds it.
  CREATE UNIQUE INDEX IF NOT EXISTS project_creations_running
    ON project_creations (organization_id, account, project_id) WHERE status = 'running';
  CREATE INDEX IF NOT EXISTS project_creations_account
    ON project_creations (organization_id, account, created_at DESC);
`;

export async function migrateProjectCreations(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532061)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 61');
    if (!applied.rowCount) {
      await client.query(projectCreationsMigrationSql);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (61)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
