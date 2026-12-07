import type { Pool } from 'pg';

export async function migrateScheduledDriftReview(pool: Pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532034)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 34');
    if (!applied.rowCount) {
      await client.query(`
        CREATE TABLE target_discovery_schedules (
          organization_id uuid NOT NULL,
          cloud_target_id uuid NOT NULL,
          enabled boolean NOT NULL DEFAULT false,
          interval_minutes integer NOT NULL DEFAULT 1440 CHECK (interval_minutes BETWEEN 15 AND 10080),
          next_run_at timestamptz CHECK (NOT enabled OR next_run_at IS NOT NULL),
          last_enqueued_at timestamptz,
          last_discovery_id uuid,
          updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          updated_by text NOT NULL DEFAULT 'system',
          PRIMARY KEY (organization_id, cloud_target_id),
          FOREIGN KEY (organization_id, cloud_target_id) REFERENCES cloud_targets(organization_id, id),
          FOREIGN KEY (organization_id, cloud_target_id, last_discovery_id) REFERENCES discovery_runs
        );
        CREATE INDEX target_discovery_schedules_due ON target_discovery_schedules
          (next_run_at, organization_id, cloud_target_id) WHERE enabled;
        INSERT INTO target_discovery_schedules (organization_id, cloud_target_id)
          SELECT organization_id, id FROM cloud_targets WHERE disconnected_at IS NULL;

        CREATE OR REPLACE FUNCTION record_ownership_mutation_start() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.execution_metadata @> '{"mutationStarted":true}'
            AND NOT COALESCE(OLD.execution_metadata @> '{"mutationStarted":true}', false) THEN
            NEW.execution_metadata := NEW.execution_metadata ||
              jsonb_build_object('driftMutationStartedAt', clock_timestamp());
          END IF;
          RETURN NEW;
        END;
        $$;
        CREATE TRIGGER ownership_mutation_start BEFORE UPDATE OF execution_metadata ON resource_ownership_changes
          FOR EACH ROW EXECUTE FUNCTION record_ownership_mutation_start();

        ALTER TABLE structural_changes ADD COLUMN drift_apply_started_at timestamptz;
        ALTER TABLE deployments ADD COLUMN drift_rollout_started_at timestamptz;
        ALTER TABLE operations ADD COLUMN drift_execution_started_at timestamptz,
          ADD COLUMN drift_external_identity jsonb;
        ALTER TABLE environment_teardowns ADD COLUMN drift_resource_identities jsonb;

        CREATE OR REPLACE FUNCTION record_drift_structural_apply() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.status = 'applying' AND NEW.drift_apply_started_at IS NULL THEN
            NEW.drift_apply_started_at := clock_timestamp();
          END IF;
          RETURN NEW;
        END;
        $$;
        CREATE TRIGGER drift_structural_apply BEFORE INSERT OR UPDATE OF status ON structural_changes
          FOR EACH ROW EXECUTE FUNCTION record_drift_structural_apply();

        CREATE OR REPLACE FUNCTION record_drift_deployment_rollout() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.status = 'rolling_out' AND NEW.drift_rollout_started_at IS NULL THEN
            NEW.drift_rollout_started_at := clock_timestamp();
          END IF;
          RETURN NEW;
        END;
        $$;
        CREATE TRIGGER drift_deployment_rollout BEFORE INSERT OR UPDATE OF status ON deployments
          FOR EACH ROW EXECUTE FUNCTION record_drift_deployment_rollout();

        CREATE OR REPLACE FUNCTION record_drift_operation_execution() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.status = 'running' AND NEW.drift_execution_started_at IS NULL THEN
            NEW.drift_execution_started_at := clock_timestamp();
            IF NEW.ownership = 'external' THEN
              SELECT jsonb_build_object('projectId', t.project_id, 'resourceType', r.resource_type,
                'region', r.region, 'nativeName', r.native_name) INTO NEW.drift_external_identity
              FROM external_resources r JOIN cloud_targets t ON (t.organization_id, t.id) = (r.organization_id, r.cloud_target_id)
              WHERE (r.organization_id, r.cloud_target_id, r.id) = (NEW.organization_id, NEW.cloud_target_id, NEW.resource_id);
            END IF;
          END IF;
          RETURN NEW;
        END;
        $$;
        CREATE TRIGGER drift_operation_execution BEFORE INSERT OR UPDATE OF status ON operations
          FOR EACH ROW EXECUTE FUNCTION record_drift_operation_execution();

        CREATE OR REPLACE FUNCTION record_drift_teardown_resources() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.status = 'destroying' AND NEW.drift_resource_identities IS NULL THEN
            SELECT COALESCE(jsonb_agg(jsonb_build_object('projectId', t.project_id, 'resourceType', m.resource_type,
              'region', t.default_region, 'nativeName', m.name, 'consoleUrl', m.console_url)), '[]'::jsonb)
              INTO NEW.drift_resource_identities
            FROM managed_resources m JOIN environments e ON (e.organization_id, e.id) = (m.organization_id, m.environment_id)
            JOIN cloud_targets t ON (t.organization_id, t.id) = (e.organization_id, e.cloud_target_id)
            WHERE (m.organization_id, m.environment_id) = (NEW.organization_id, NEW.environment_id)
              AND m.adoption IS NULL AND (m.applied_spec IS NOT NULL OR m.console_url IS NOT NULL);
          END IF;
          RETURN NEW;
        END;
        $$;
        CREATE TRIGGER drift_teardown_resources BEFORE INSERT OR UPDATE OF status ON environment_teardowns
          FOR EACH ROW EXECUTE FUNCTION record_drift_teardown_resources();

        DROP INDEX discovery_runs_target_requested_at;
        CREATE INDEX discovery_runs_target_requested_at ON discovery_runs
          (organization_id, cloud_target_id, requested_at DESC, discovery_id DESC);
        CREATE INDEX discovery_runs_pending_phases ON discovery_runs (organization_id, cloud_target_id)
          WHERE inventory->>'status' IN ('queued', 'running') OR architecture->>'status' IN ('queued', 'running');

        CREATE TABLE discovery_snapshots (
          organization_id uuid NOT NULL,
          cloud_target_id uuid NOT NULL,
          discovery_id uuid NOT NULL,
          project_id text NOT NULL,
          requested_at timestamptz NOT NULL,
          started_at timestamptz,
          completed_at timestamptz NOT NULL,
          inventory_status text NOT NULL CHECK (inventory_status IN ('succeeded','partial','failed','skipped')),
          normalization_version integer NOT NULL DEFAULT 1,
          coverage jsonb NOT NULL CHECK (jsonb_typeof(coverage) = 'array'),
          resources jsonb NOT NULL CHECK (jsonb_typeof(resources) = 'array'),
          correlations jsonb NOT NULL CHECK (jsonb_typeof(correlations) = 'array'),
          PRIMARY KEY (organization_id, cloud_target_id, discovery_id),
          FOREIGN KEY (organization_id, cloud_target_id, discovery_id) REFERENCES discovery_runs
        );
        CREATE INDEX discovery_snapshots_requested ON discovery_snapshots
          (organization_id, cloud_target_id, requested_at, discovery_id);

        CREATE TABLE discovery_comparisons (
          organization_id uuid NOT NULL,
          cloud_target_id uuid NOT NULL,
          discovery_id uuid NOT NULL,
          previous_discovery_id uuid,
          created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          scope_results jsonb NOT NULL CHECK (jsonb_typeof(scope_results) = 'array'),
          changes jsonb NOT NULL CHECK (jsonb_typeof(changes) = 'array'),
          PRIMARY KEY (organization_id, cloud_target_id, discovery_id),
          FOREIGN KEY (organization_id, cloud_target_id, discovery_id) REFERENCES discovery_snapshots,
          FOREIGN KEY (organization_id, cloud_target_id, previous_discovery_id) REFERENCES discovery_snapshots
        );

        CREATE OR REPLACE FUNCTION prevent_discovery_history_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          RAISE EXCEPTION '% history is immutable', TG_TABLE_NAME;
        END;
        $$;
        CREATE TRIGGER discovery_snapshot_immutable BEFORE UPDATE OR DELETE ON discovery_snapshots
          FOR EACH ROW EXECUTE FUNCTION prevent_discovery_history_mutation();
        CREATE TRIGGER discovery_comparison_immutable BEFORE UPDATE OR DELETE ON discovery_comparisons
          FOR EACH ROW EXECUTE FUNCTION prevent_discovery_history_mutation();

        CREATE TABLE drift_review_items (
          organization_id uuid NOT NULL,
          id uuid NOT NULL DEFAULT gen_random_uuid(),
          cloud_target_id uuid NOT NULL,
          discovery_id uuid NOT NULL,
          change_key text NOT NULL,
          resource_type text NOT NULL CHECK (resource_type IN ('service','job','database','secret','bucket')),
          scope text NOT NULL,
          region text NOT NULL,
          native_name text NOT NULL,
          kind text NOT NULL CHECK (kind IN ('added','removed','changed')),
          classification text NOT NULL CHECK (classification IN ('out_of_band','soldeck_change_possible')),
          observed_at timestamptz NOT NULL,
          status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','acknowledged','investigating','resolved')),
          version integer NOT NULL DEFAULT 1 CHECK (version > 0),
          updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          updated_by text NOT NULL DEFAULT 'system',
          resolution_note text CHECK (status <> 'resolved' OR
            (resolution_note IS NOT NULL AND resolution_note ~ '[^[:space:]]')),
          PRIMARY KEY (organization_id, id),
          FOREIGN KEY (organization_id, cloud_target_id, discovery_id) REFERENCES discovery_comparisons,
          UNIQUE (organization_id, cloud_target_id, discovery_id, change_key)
        );
        CREATE INDEX drift_review_queue_status ON drift_review_items
          (organization_id, cloud_target_id, status, observed_at DESC, id DESC);
        CREATE INDEX drift_review_queue ON drift_review_items
          (organization_id, cloud_target_id, observed_at DESC, id DESC);
        INSERT INTO soldeck_migrations (version) VALUES (34);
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
