export const foundationMigration = `
  CREATE TABLE organizations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL
  );

  CREATE TABLE cloud_targets (
    organization_id uuid NOT NULL REFERENCES organizations(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    project_id text NOT NULL,
    display_name text NOT NULL,
    default_region text NOT NULL,
    status text NOT NULL DEFAULT 'unverified'
      CHECK (status IN ('unverified', 'verifying', 'healthy', 'failed')),
    diagnostics text[] NOT NULL DEFAULT '{}',
    verification_id uuid,
    disconnected_at timestamptz,
    PRIMARY KEY (organization_id, id)
  );

  CREATE UNIQUE INDEX connected_cloud_target_project
    ON cloud_targets(organization_id, project_id) WHERE disconnected_at IS NULL;

  CREATE TABLE audit_log (
    organization_id uuid NOT NULL,
    id bigint GENERATED ALWAYS AS IDENTITY,
    cloud_target_id uuid NOT NULL,
    actor text NOT NULL,
    action text NOT NULL,
    outcome text NOT NULL,
    details jsonb NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (organization_id, id),
    FOREIGN KEY (organization_id, cloud_target_id) REFERENCES cloud_targets(organization_id, id)
  );

  CREATE FUNCTION reject_audit_log_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    RAISE EXCEPTION 'Audit Log is append-only';
  END;
  $$;

  CREATE TRIGGER audit_log_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON audit_log
    FOR EACH STATEMENT EXECUTE FUNCTION reject_audit_log_mutation();
`;
